// Add products server part 4: files a shop accepts and "Save and go live",
// proven over HTTP on PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore, riderExpressOwners } from "../src/postgres-store.js";
import { catalogItemBlockers } from "../src/supplier-catalog.js";
import { listingSnapshot, startListingReview } from "../src/catalog-review-state.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, AT } from "./fixtures/reschedule.js";
import { apiForTest } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
const LINES = {
  marketing_collateral: "service_supplier",
  document_publication: "service_documents",
  specialized_prototyping: "service_plans",
  corporate_event_merch: "service_merch",
};

async function seeded(t, { enabled = true, autoApprove = false, mutate } = {}) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.settings.addProducts = { enabled, autoApprove };
  const base = s.supplierServices.find((x) => x.id === "service_supplier");
  for (const [categoryCode, serviceId] of Object.entries(LINES)) {
    if (serviceId === base.id) continue;
    s.supplierServices.push({ ...structuredClone(base), id: serviceId, categoryCode });
    s.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: "pdf" });
  }
  mutate?.(s);
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t);
  const check = (response, status) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
  };
  const load = () => db.transaction(() => loadStore(db));
  return { db, api, check, load };
}

const flyers = {
  addProductsServiceId: "ap_flyers",
  readyTime: "2_3_days",
  unit: { code: "pack", packQty: 100 },
  minimumOrder: { pieces: 100 },
  prices: [{ optionKey: "a6.one_side", priceMinor: 30000 }, { optionKey: "a4.two_sides", priceMinor: 90000 }],
};
const documents = { addProductsServiceId: "ap_document_printing", readyTime: 15, prices: [{ optionKey: "bw.a4", priceMinor: 300 }, { optionKey: "full.a4", priceMinor: 1500 }] };
const shirts = { addProductsServiceId: "ap_shirts", readyTime: "4_7_days", prices: [{ optionKey: "plain_shirt.front_only", priceMinor: 25000 }] };

// Everything a refused save could have written.
async function written(db) {
  const rows = async (sql) => JSON.stringify((await db.query(sql)).rows);
  return [
    await rows("SELECT id, version, review_status, file_format_mode FROM supplier_catalog_items ORDER BY id"),
    await rows("SELECT * FROM supplier_catalog_options ORDER BY id"),
    await rows("SELECT * FROM supplier_catalog_express_prices ORDER BY 1,2,3,4"),
    await rows("SELECT * FROM supplier_service_file_formats ORDER BY 1,2"),
    await rows("SELECT id, version FROM supplier_services ORDER BY id"),
    // Background sweeps write their own rows; only these could come from a save.
    await rows("SELECT action, entity_id FROM audit_log WHERE action LIKE 'catalog_item.%' OR action LIKE 'supplier_service.%' OR action LIKE 'template_product.%' ORDER BY position"),
    await rows("SELECT user_id, type FROM notifications WHERE type LIKE 'catalog_%' OR type LIKE 'template_product_%' ORDER BY id"),
  ].join("\n");
}

const lineVersions = async (api, check) =>
  Object.fromEntries(check(await api("supplier", "GET", "/me/supplier-services"), 200).services.map((s) => [s.id, s.version]));

test("migration adds only a nullable ready_by_close column", { skip }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  const column = (await db.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_name = 'supplier_catalog_items' AND column_name = 'ready_by_close'`)).rows;
  assert.deepEqual(column, [{ data_type: "boolean", is_nullable: "YES", column_default: null }]);
});

test("switch off: both new routes are 409 add_products_disabled and nothing is written", { skip }, async (t) => {
  const { db, api, check } = await seeded(t, { enabled: false });
  const before = await written(db);
  const versions = await lineVersions(api, check);
  for (const [method, path, body] of [
    ["PUT", "/me/accepted-formats", { formatCodes: ["pdf"], expectedVersions: versions }],
    ["POST", "/me/add-products/save", { services: [flyers] }],
  ]) {
    const refused = await api("supplier", method, path, body);
    assert.deepEqual([refused.status, refused.body.error], [409, "add_products_disabled"], path);
  }
  assert.equal(await written(db), before);
  // Other roles never reach the switch.
  assert.equal((await api("client", "POST", "/me/add-products/save", { services: [flyers] })).status, 403);
});

test("all or nothing: a second service the shop cannot save fails the whole save and names it", { skip }, async (t) => {
  // No service line in Corporate & Event Merchandise: Shirts cannot be saved.
  const { db, api, check } = await seeded(t, { mutate: (s) => {
    s.supplierServices = s.supplierServices.filter((x) => x.id !== "service_merch");
    s.supplierServiceFileFormats = s.supplierServiceFileFormats.filter((x) => x.supplierServiceId !== "service_merch");
  } });
  const catalogue = check(await api("supplier", "GET", "/me/add-products"), 200);
  const card = (id) => catalogue.services.find((s) => s.id === id).serviceLine;
  assert.deepEqual(card("ap_flyers"), { status: "ready", supplierServiceIds: ["service_supplier"] });
  assert.deepEqual(card("ap_shirts"), { status: "missing", supplierServiceIds: [] }, "the app can avoid offering Shirts");
  assert.equal(catalogue.categories.find((c) => c.code === "corporate_event_merch").serviceLine.status, "missing");

  const versions = await lineVersions(api, check);
  const before = await written(db);
  const refused = await api("supplier", "POST", "/me/add-products/save", {
    acceptedFormats: { formatCodes: ["pdf", "png", "canva_link"], expectedVersions: versions },
    services: [flyers, shirts],
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.deepEqual([refused.body.error, refused.body.serviceIndex, refused.body.addProductsServiceId, refused.body.step, refused.body.field],
    ["template_service_required", 1, "ap_shirts", "services", "services[1].supplierServiceId"]);
  assert.equal(await written(db), before, "no listing, file choice, audit row or notice from the first service");

  // A refused box names its own field and step.
  const box = await api("supplier", "POST", "/me/add-products/save", { services: [flyers, { ...documents, prices: [{ optionKey: "bw.a4", priceMinor: 350 }] }] });
  assert.deepEqual([box.status, box.body.error, box.body.field, box.body.step], [400, "template_price_whole_pesos", "services[1].prices[0].priceMinor", "prices"]);
  const ready = await api("supplier", "POST", "/me/add-products/save", { services: [{ ...flyers, readyTime: "same_day" }] });
  assert.deepEqual([ready.body.error, ready.body.step, ready.body.serviceIndex], ["invalid_ready_time", "ready_time", 0]);
  const files = await api("supplier", "POST", "/me/add-products/save", { services: [{ ...flyers, files: { mode: "just_this", formatCodes: ["exe"] } }] });
  assert.deepEqual([files.body.error, files.body.step], ["invalid_file_format", "files"]);
  assert.equal(await written(db), before);

  const saved = check(await api("supplier", "POST", "/me/add-products/save", {
    acceptedFormats: { formatCodes: ["pdf", "png", "canva_link"], expectedVersions: versions },
    services: [flyers, documents],
  }), 200);
  assert.deepEqual(saved.items.map((i) => [i.addProductsServiceId, i.status, i.holds]), [["ap_flyers", "in_review", []], ["ap_document_printing", "in_review", []]]);
  assert.deepEqual(saved.acceptedFormats.formatCodes, ["pdf", "png", "canva_link"]);
  const lines = (await db.query(`SELECT f.supplier_service_id, array_agg(f.format_code ORDER BY f.format_code) AS codes FROM supplier_service_file_formats f
    JOIN supplier_services s ON s.id = f.supplier_service_id WHERE s.supplier_id = 'supplier' GROUP BY 1 ORDER BY 1`)).rows;
  assert.ok(lines.length >= 3 && lines.every((l) => JSON.stringify(l.codes) === JSON.stringify(["canva_link", "pdf", "png"])), JSON.stringify(lines));
});

test("an existing table is updated with its version, never duplicated; a stale version refuses the whole save", { skip }, async (t) => {
  const { db, api, check } = await seeded(t);
  const first = check(await api("supplier", "POST", "/me/add-products/save", { services: [flyers] }), 200).items[0].item;
  const count = async () => Number((await db.query("SELECT count(*) FROM supplier_catalog_items WHERE template_data->>'addProductsServiceId' = 'ap_flyers'")).rows[0].count);
  const before = await written(db);
  const stale = await api("supplier", "POST", "/me/add-products/save", { services: [documents, { ...flyers, expectedVersion: first.version + 5 }] });
  assert.deepEqual([stale.status, stale.body.error, stale.body.serviceIndex, stale.body.addProductsServiceId, stale.body.currentVersion],
    [409, "catalog_item_stale", 1, "ap_flyers", first.version]);
  const missing = await api("supplier", "POST", "/me/add-products/save", { services: [flyers] });
  assert.deepEqual([missing.status, missing.body.error], [400, "expected_version_required"]);
  const ghost = await api("supplier", "POST", "/me/add-products/save", { services: [{ ...documents, expectedVersion: 1 }] });
  assert.deepEqual([ghost.status, ghost.body.error], [409, "catalog_item_stale"], "a version for a table that is not there");
  assert.equal(await written(db), before, "the documents table of the stale save was not created");

  const updated = check(await api("supplier", "POST", "/me/add-products/save",
    { services: [{ ...flyers, prices: [{ optionKey: "a5.one_side", priceMinor: 50000 }], expectedVersion: first.version }] }), 200).items[0];
  assert.equal(updated.item.id, first.id);
  assert.equal(updated.item.basePriceMinor, 50000);
  assert.equal(await count(), 1);
  // The same service twice in one save is refused.
  const twice = await api("supplier", "POST", "/me/add-products/save", { services: [documents, documents] });
  assert.deepEqual([twice.status, twice.body.error, twice.body.serviceIndex], [400, "invalid_template_request", 1]);
});

for (const autoApprove of [true, false]) {
  test(`go live (autoApprove ${autoApprove}): auto services go live at once only with autoApprove on, with an audit row and an Operations notice`, { skip }, async (t) => {
    const { db, api, check } = await seeded(t, { autoApprove });
    const saved = check(await api("supplier", "POST", "/me/add-products/save", { services: [documents, flyers] }), 200).items;
    const [docs, flyer] = saved;
    // Documents (goLive auto) follow the switch; Flyers (review) always wait.
    assert.deepEqual([docs.status, docs.item.reviewStatus], autoApprove ? ["live", "approved"] : ["in_review", "pending"], `autoApprove ${autoApprove}`);
    assert.deepEqual([flyer.status, flyer.item.reviewStatus], ["in_review", "pending"]);
    const audits = (await db.query("SELECT action, entity_id, actor_id FROM audit_log WHERE action = 'catalog_item.add_products_auto_live'")).rows;
    assert.deepEqual(audits, autoApprove ? [{ action: "catalog_item.add_products_auto_live", entity_id: docs.item.id, actor_id: "supplier" }] : []);
    const notices = (await db.query("SELECT user_id, type FROM notifications WHERE type IN ('catalog_review_decided','template_product_live','template_product_price_check') ORDER BY user_id, type")).rows;
    const decided = notices.filter((n) => n.type === "catalog_review_decided").map((n) => n.user_id).sort();
    assert.deepEqual(decided, autoApprove ? ["admin", "ops"] : [], "Operations and Super Admin are told");
    assert.equal(notices.some((n) => n.user_id === "supplier" && n.type === "template_product_live"), autoApprove);
    if (autoApprove) {
      // Clients can order at once: the approved table quotes on Express.
      const pub = (await db.query("SELECT review_status, approved_snapshot FROM supplier_catalog_items WHERE id = $1", [docs.item.id])).rows[0];
      assert.deepEqual(pub, { review_status: "approved", approved_snapshot: null });
      // A later save goes live again; an approved version is never left behind.
      const again = check(await api("supplier", "POST", "/me/add-products/save",
        { services: [{ ...documents, prices: [{ optionKey: "bw.a4", priceMinor: 200 }], expectedVersion: docs.item.version }] }), 200).items[0];
      assert.deepEqual([again.status, again.item.reviewStatus, again.item.basePriceMinor], ["live", "approved", 200]);
    }
    // The single-service save follows the same rule.
    const single = check(await api("supplier", "POST", "/me/template-products",
      { addProductsServiceId: "ap_plans", readyTime: 60, prices: [{ optionKey: "blue_paper.a1_24x36", priceMinor: 6000 }] }), 201).item;
    assert.equal(single.reviewStatus, autoApprove ? "approved" : "pending");
  });
}

// Report 3.10 and firstmate's decision of 6 December: with autoApprove on a
// table is approved at once; a hold keeps it off sale, the shop and
// Operations are told why, and it sells the moment the hold clears.
const HOLDS = {
  service_suspended: {
    hold: (s) => Object.assign(s.supplierServices.find((x) => x.id === "service_documents"), { state: "suspended", suspendReason: "Check", suspendedAt: AT }),
    clear: (s) => Object.assign(s.supplierServices.find((x) => x.id === "service_documents"), { state: "live", suspendReason: null, suspendedAt: null }),
  },
  shop_suspended: {
    hold: (s) => Object.assign(s.approvalCases.find((c) => c.userId === "supplier" && c.kind === "supplier"), { status: "suspended", suspensionReason: "Check" }),
    clear: (s) => Object.assign(s.approvalCases.find((c) => c.userId === "supplier" && c.kind === "supplier"), { status: "approved", suspensionReason: null }),
  },
  // A pending shop whose verification deadline passed.
  verification_deadline: {
    hold: (s) => Object.assign(s.approvalCases.find((c) => c.userId === "supplier" && c.kind === "supplier"), { status: "pending" }),
    clear: (s) => Object.assign(s.approvalCases.find((c) => c.userId === "supplier" && c.kind === "supplier"), { status: "approved" }),
  },
};

async function liveForClients(load, id) {
  const store = await load();
  const item = store.catalogItems.find((i) => i.id === id);
  return catalogItemBlockers(store, item, { publicOnly: true, at: AT, express: true }).filter((c) => !["shop_closed"].includes(c));
}

for (const [kind, { hold, clear }] of Object.entries(HOLDS)) {
  for (const autoApprove of [true, false]) {
    test(`hold ${kind}, autoApprove ${autoApprove}: held with its reason, told to the shop and Operations, sells when it clears`, { skip }, async (t) => {
      const { db, api, check, load } = await seeded(t, { autoApprove, mutate: hold });
      const [saved] = check(await api("supplier", "POST", "/me/add-products/save", { services: [documents] }), 200).items;
      assert.equal(saved.status, "held");
      const reason = saved.holds.find((h) => h.code === kind);
      assert.ok(reason && reason.message.length > 10, JSON.stringify(saved.holds));
      assert.equal(saved.item.reviewStatus, autoApprove ? "approved" : "pending", "no option B: a hold never stops the approval");
      assert.equal(Number((await db.query("SELECT count(*) FROM audit_log WHERE action = 'catalog_item.add_products_auto_live'")).rows[0].count), autoApprove ? 1 : 0);
      // GET /me/add-products says the same.
      const card = check(await api("supplier", "GET", "/me/add-products"), 200).services.find((x) => x.id === "ap_document_printing");
      assert.deepEqual(card.added, [{ id: saved.item.id, version: saved.item.version, status: "held", holds: saved.holds }]);
      assert.ok((await liveForClients(load, saved.item.id)).length > 0, "not on sale while held");
      const notices = (await load()).notifications.filter((n) => ["catalog_review_decided", "template_product_live"].includes(n.type))
        .map((n) => ({ user_id: n.userId, type: n.type, title: n.title, body: n.body })).sort((a, b) => a.user_id.localeCompare(b.user_id));
      if (autoApprove) {
        const staff = notices.filter((n) => n.type === "catalog_review_decided");
        assert.deepEqual(staff.map((n) => n.user_id), ["admin", "ops"]);
        for (const n of staff) {
          assert.match(n.title, /held/);
          assert.match(n.body, new RegExp(kind.replaceAll("_", " ")));
        }
        const shopNotice = notices.find((n) => n.user_id === "supplier");
        assert.equal(shopNotice.title, "Your prices are approved, on hold");
        assert.equal(shopNotice.body, saved.holds[0].message);
      } else assert.deepEqual(notices, []);
      // The hold clears: no further step for an approved table.
      await db.transaction(async () => {
        const s = await loadStore(db);
        clear(s);
        await saveStore(db, s);
      });
      const after = check(await api("supplier", "GET", "/me/add-products"), 200).services.find((x) => x.id === "ap_document_printing").added[0];
      assert.deepEqual([after.status, after.holds], [autoApprove ? "live" : "in_review", []]);
      assert.deepEqual(await liveForClients(load, saved.item.id), autoApprove ? [] : ["listing_not_approved"]);
    });
  }
}

test("hold: a take-down shows on the Review result with the staff reason, until restored and turned on", { skip }, async (t) => {
  const { api, check, load } = await seeded(t, { autoApprove: true });
  const first = check(await api("supplier", "POST", "/me/add-products/save", { services: [documents] }), 200).items[0];
  assert.equal(first.status, "live");
  check(await api("admin", "POST", `/catalog-items/${first.item.id}/suspend`, { reason: "Correct the sample" }), 200);
  const card = async () => check(await api("supplier", "GET", "/me/add-products"), 200).services.find((x) => x.id === "ap_document_printing").added[0];
  const held = await card();
  assert.equal(held.status, "held");
  assert.deepEqual(held.holds.map((h) => [h.code, h.reason]), [["listing_taken_down", "Correct the sample"]]);
  // The existing take-down rule still refuses a save of the listing.
  const resave = await api("supplier", "POST", "/me/add-products/save", { services: [{ ...documents, expectedVersion: held.version }] });
  assert.deepEqual([resave.status, resave.body.error, resave.body.addProductsServiceId], [409, "listing_suspended", "ap_document_printing"]);
  assert.ok((await liveForClients(load, first.item.id)).includes("item_inactive"));
  check(await api("admin", "POST", `/catalog-items/${first.item.id}/restore`, {}), 200);
  const restored = await card();
  assert.deepEqual(restored.holds.map((h) => h.code), ["item_inactive"], "restored but off until the shop turns it on");
  check(await api("supplier", "PATCH", `/me/catalog-items/${first.item.id}`, { expectedVersion: restored.version, active: true }), 200);
  const on = await card();
  assert.deepEqual([on.status, on.holds], ["live", []]);
  assert.deepEqual(await liveForClients(load, first.item.id), []);
});

test("hold: an account hold refuses the shop's every call, so nothing is saved", { skip }, async (t) => {
  const { db, api } = await seeded(t, { autoApprove: true, mutate: (s) =>
    Object.assign(s.users.find((u) => u.id === "supplier"), { accountStatus: "suspended", accountStatusReason: "Check", accountStatusAt: AT, accountStatusBy: "ops" }) });
  const response = await api("supplier", "POST", "/me/add-products/save", { services: [documents] });
  assert.deepEqual([response.status, response.body.error], [403, "account_suspended"]);
  assert.equal(Number((await db.query("SELECT count(*) FROM supplier_catalog_items WHERE template_data ? 'addProductsServiceId'")).rows[0].count), 0);
});

test("same for all my services writes every line; a listing's own files stay unless the shop names it", { skip }, async (t) => {
  const { db, api, check, load } = await seeded(t, { mutate: (s) => {
    // An older listing with its own files: never touched by this step.
    s.catalogItems.find((i) => i.id === "item_supplier").fileFormatMode = "override";
    s.catalogItemFileFormats.push({ catalogItemId: "item_supplier", formatCode: "pdf" });
  } });
  const saved = check(await api("supplier", "POST", "/me/add-products/save", { services: [
    { ...flyers, files: { mode: "just_this", formatCodes: ["pdf", "jpeg"] } },
    { ...documents, files: { mode: "same_for_all" } },
  ] }), 200).items;
  const [flyerItem, docsItem] = saved.map((i) => i.item);
  assert.deepEqual([flyerItem.fileFormatMode, flyerItem.template.filesMode], ["override", "just_this"]);
  assert.deepEqual([docsItem.fileFormatMode, docsItem.template.filesMode], ["inherit", "same_for_all"]);
  const formats = async (id) => (await db.query("SELECT format_code FROM supplier_catalog_item_file_formats WHERE catalog_item_id = $1 ORDER BY 1", [id])).rows.map((r) => r.format_code);

  const versions = await lineVersions(api, check);
  // Every line's version is required.
  const partial = await api("supplier", "PUT", "/me/accepted-formats", { formatCodes: ["pdf"], expectedVersions: { service_supplier: versions.service_supplier } });
  assert.deepEqual([partial.status, partial.body.error], [409, "supplier_services_stale"]);
  const older = await api("supplier", "PUT", "/me/accepted-formats", { formatCodes: ["pdf"], expectedVersions: versions, items: [{ id: "item_supplier", expectedVersion: 1 }] });
  assert.deepEqual([older.status, older.body.error], [404, "catalog_item_not_found"], "only Add products listings follow this step");

  const all = check(await api("supplier", "PUT", "/me/accepted-formats", { formatCodes: ["pdf", "docx", "google_drive"], expectedVersions: versions }), 200);
  assert.equal(all.services.length, Object.keys(versions).length);
  assert.ok(all.services.every((s) => JSON.stringify(s.acceptedFormats) === JSON.stringify(["docx", "google_drive", "pdf"])));
  assert.deepEqual(await formats(flyerItem.id), ["jpeg", "pdf"], "the Flyers override is kept");
  assert.deepEqual(await formats("item_supplier"), ["pdf"], "the older override is kept");
  const store = await load();
  assert.equal(store.catalogItems.find((i) => i.id === flyerItem.id).fileFormatMode, "override");
  assert.equal(store.catalogItems.find((i) => i.id === "item_supplier").fileFormatMode, "override");

  // Naming the Flyers listing moves it to the lines' files.
  const named = check(await api("supplier", "PUT", "/me/accepted-formats", { formatCodes: ["pdf", "png"], expectedVersions: await lineVersions(api, check),
    items: [{ id: flyerItem.id, expectedVersion: flyerItem.version }] }), 200);
  assert.deepEqual([named.items[0].fileFormatMode, named.items[0].template.filesMode], ["inherit", "same_for_all"]);
  assert.deepEqual(await formats(flyerItem.id), []);
  assert.deepEqual(await formats("item_supplier"), ["pdf"]);
  const audit = (await db.query("SELECT action, entity_id FROM audit_log WHERE action IN ('supplier_service.formats_update','catalog_item.formats_update') ORDER BY position")).rows;
  assert.ok(audit.some((a) => a.action === "catalog_item.formats_update" && a.entity_id === flyerItem.id));
  assert.equal(audit.filter((a) => a.action === "supplier_service.formats_update").length, Object.keys(versions).length * 2);

  // A later table save without files keeps the shop's choice.
  const current = (await load()).catalogItems.find((i) => i.id === flyerItem.id);
  const resaved = check(await api("supplier", "POST", "/me/add-products/save", { services: [{ ...flyers, expectedVersion: current.version }] }), 200).items[0].item;
  assert.deepEqual([resaved.fileFormatMode, resaved.template.filesMode], ["inherit", "same_for_all"]);
  // The rider map reads the stored template marker as PostgreSQL returns it.
  const rows = (await db.query("SELECT supplier_id, express, template_data FROM supplier_catalog_items")).rows;
  assert.deepEqual([...riderExpressOwners(rows, { addProducts: { enabled: true } })], ["supplier"]);
  assert.deepEqual([...riderExpressOwners(rows, { addProducts: { enabled: false } })], []);
});

// Review of PR 584, B3: auto-approve covers the saved table only, proven
// through PostgreSQL (approved snapshots come back from jsonb with their keys
// in another order).
const plansTable = { addProductsServiceId: "ap_plans", readyTime: 60, prices: [{ optionKey: "blue_paper.a1_24x36", priceMinor: 6000 }] };

/** An ordinary-editor change persisted the way the editor leaves it: pending against the approved version. */
async function editorEdit(db, id, change) {
  await db.transaction(async () => {
    const s = await loadStore(db);
    const item = s.catalogItems.find((i) => i.id === id);
    const before = listingSnapshot(s, item);
    change(s, item);
    startListingReview(s, item, before);
    item.version += 1;
    await saveStore(db, s);
  });
}
function addPhoto(s, item, fileId) {
  const photo = s.files.find((f) => f.fileId === s.catalogItemPhotos[0].fileId);
  s.files.push({ ...structuredClone(photo), fileId, objectKey: `${photo.objectKey}_${fileId}`, references: [{ type: "supplier_catalog_item", id: item.id, field: "photos" }] });
  s.catalogItemPhotos.push({ catalogItemId: item.id, fileId, sortOrder: 0, altText: null, createdAt: AT });
}

test("a pending photo keeps the table in review; removing it lets the next save go live (files never counted when unchanged)", { skip }, async (t) => {
  const { db, api, check, load } = await seeded(t, { autoApprove: true });
  const first = check(await api("supplier", "POST", "/me/add-products/save",
    { services: [{ ...plansTable, files: { mode: "just_this", formatCodes: ["pdf"] } }] }), 200).items[0];
  assert.equal(first.status, "live");
  await editorEdit(db, first.item.id, (s, item) => addPhoto(s, item, "photo_pending"));
  const current = () => load().then((s) => s.catalogItems.find((i) => i.id === first.item.id));
  const waiting = check(await api("supplier", "POST", "/me/add-products/save", { services: [{ ...plansTable, expectedVersion: (await current()).version }] }), 200).items[0];
  assert.deepEqual([waiting.status, waiting.review.code, waiting.review.changes], ["in_review", "other_changes_pending", ["photos"]]);
  const reverted = check(await api("supplier", "POST", `/me/catalog-items/${first.item.id}/photos/reorder`, { expectedVersion: (await current()).version, fileIds: [] }), 200);
  assert.ok(reverted);
  const live = check(await api("supplier", "POST", "/me/add-products/save", { services: [{ ...plansTable, expectedVersion: (await current()).version }] }), 200).items[0];
  assert.deepEqual([live.status, live.item.reviewStatus, live.review], ["live", "approved", undefined]);
});

test("an Operations-approved photo never blocks: a files change then a save that sets files goes live", { skip }, async (t) => {
  const { db, api, check, load } = await seeded(t, { autoApprove: true });
  const first = check(await api("supplier", "POST", "/me/add-products/save", { services: [plansTable] }), 200).items[0];
  // The photo is on the approved version.
  await db.transaction(async () => {
    const s = await loadStore(db);
    addPhoto(s, s.catalogItems.find((i) => i.id === first.item.id), "photo_approved");
    await saveStore(db, s);
  });
  const current = () => load().then((s) => s.catalogItems.find((i) => i.id === first.item.id));
  check(await api("supplier", "PUT", `/me/catalog-items/${first.item.id}/file-formats`, { expectedVersion: (await current()).version, mode: "override", formatCodes: ["pdf"] }), 200);
  assert.equal((await current()).reviewStatus, "pending");
  const saved = check(await api("supplier", "POST", "/me/add-products/save",
    { services: [{ ...plansTable, expectedVersion: (await current()).version, files: { mode: "same_for_all" } }] }), 200).items[0];
  assert.deepEqual([saved.status, saved.item.reviewStatus], ["live", "approved"]);
});

test("a pending rush tier or own files keep the table in review, named for the shop and Operations; a decision clears the reason", { skip }, async (t) => {
  const { api, check, load } = await seeded(t, { autoApprove: true });
  const first = check(await api("supplier", "POST", "/me/add-products/save", { services: [plansTable] }), 200).items[0];
  const current = () => load().then((s) => s.catalogItems.find((i) => i.id === first.item.id));
  check(await api("supplier", "PATCH", `/me/catalog-items/${first.item.id}`, { expectedVersion: (await current()).version,
    speedTiers: [{ label: "Rush", turnaroundMinutes: 30, surchargeMinor: 5000 }] }), 200);
  check(await api("supplier", "PUT", `/me/catalog-items/${first.item.id}/file-formats`, { expectedVersion: (await current()).version, mode: "override", formatCodes: ["pdf"] }), 200);
  const waiting = check(await api("supplier", "POST", "/me/add-products/save", { services: [{ ...plansTable, expectedVersion: (await current()).version }] }), 200).items[0];
  assert.deepEqual([waiting.status, waiting.review.changes], ["in_review", ["rush", "files"]]);
  const store = await load();
  const staff = store.notifications.filter((n) => n.type === "template_product_price_check" && n.userId === "ops").at(-1);
  assert.match(staff.body, /together with other changes on this product: rush prices, its own files/);
  const card = check(await api("supplier", "GET", "/me/add-products"), 200).services.find((x) => x.id === "ap_plans").added[0];
  assert.deepEqual([card.status, card.review.code], ["in_review", "other_changes_pending"]);
  // F1: Operations decide; a later editor change reopens review for its own reason only.
  check(await api("ops", "POST", `/ops/catalog-reviews/${first.item.id}/decision`, { expectedVersion: (await current()).version, status: "approved", photosUnbranded: true }), 200);
  assert.equal((await current()).templateData.waitingWith, null);
  check(await api("supplier", "PUT", `/me/catalog-items/${first.item.id}/file-formats`, { expectedVersion: (await current()).version, mode: "override", formatCodes: ["pdf", "png"] }), 200);
  const after = check(await api("supplier", "GET", "/me/add-products"), 200).services.find((x) => x.id === "ap_plans").added[0];
  assert.deepEqual([after.status, after.review.code], ["in_review", "price_check"]);
});

test("F1: a save that does not go live at once records no other changes", { skip }, async (t) => {
  const { api, check } = await seeded(t, { autoApprove: true });
  const first = check(await api("supplier", "POST", "/me/add-products/save",
    { services: [{ ...flyers, files: { mode: "just_this", formatCodes: ["pdf"] } }] }), 200).items[0];
  const again = check(await api("supplier", "POST", "/me/add-products/save", { services: [{ ...flyers, expectedVersion: first.item.version }] }), 200).items[0];
  assert.deepEqual([again.status, again.review], ["in_review", { code: "price_check", message: "Your prices go live after GRIDGO's price check." }]);
  assert.equal(again.item.template.waitingWith ?? null, null);
});

test("F4: a service without its ID is 404 at step services and never matches another listing", { skip }, async (t) => {
  const { db, api } = await seeded(t);
  const before = await written(db);
  const refused = await api("supplier", "POST", "/me/add-products/save", { services: [{}] });
  assert.deepEqual([refused.status, refused.body.error, refused.body.step, refused.body.serviceIndex], [404, "add_products_service_not_found", "services", 0]);
  assert.equal(await written(db), before);
});

test("F5: the ordinary editor choosing 2 hours on a Same day listing ends Same day; a rename keeps it", { skip }, async (t) => {
  const { db, api, check, load } = await seeded(t, { autoApprove: true });
  const first = check(await api("supplier", "POST", "/me/add-products/save", { services: [{ ...plansTable, readyTime: "same_day" }] }), 200).items[0];
  const flag = async () => (await db.query("SELECT ready_by_close FROM supplier_catalog_items WHERE id = $1", [first.item.id])).rows[0].ready_by_close;
  const current = () => load().then((s) => s.catalogItems.find((i) => i.id === first.item.id));
  assert.equal(await flag(), true);
  check(await api("supplier", "PATCH", `/me/catalog-items/${first.item.id}`, { expectedVersion: (await current()).version, name: "Blueprints" }), 200);
  assert.equal(await flag(), true, "a rename sends no ready time");
  check(await api("supplier", "PATCH", `/me/catalog-items/${first.item.id}`, { expectedVersion: (await current()).version,
    turnaroundMode: "override", turnaroundMinutes: 120, minimumTurnaroundMinutes: 120 }), 200);
  assert.equal(await flag(), null);
});
