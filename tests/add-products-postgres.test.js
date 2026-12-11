import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { seedReferenceData } from "../src/seed.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, AT } from "./fixtures/reschedule.js";
import { apiForTest, domainClockEnv } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { readFileSync } from "node:fs";

const DATABASE_URL = process.env.DATABASE_URL;
const REFERENCE_TABLES = `TRUNCATE
  administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
  issues, claims, credit_ledger, credit_accounts, file_references, files,
  payout_milestones, order_payments, order_line_item_options, order_line_items, orders,
  supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media, supplier_catalog_item_file_formats,
  supplier_catalog_options, supplier_catalog_option_groups, supplier_catalog_items,
  supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
  listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
  zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
  taxonomy_category_aliases, taxonomy_categories, catalog_products, add_products_services, product_templates, users,
  platform_settings RESTART IDENTITY CASCADE`;
// Signed photo reads carry a fresh signature and expiry on every request.
const stable = (body) => JSON.parse(JSON.stringify(body, (k, v) => (["downloadUrl", "downloadUrlExpiresAt"].includes(k) ? undefined : v)));
const v2Ids = defaultAddProductsServices().map((t) => t.id);

test("seed adds the Add products catalogue in its own table, keeps team edits and leaves product_templates byte-identical", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, REFERENCE_TABLES);
  const templateRows = async () => (await db.query("SELECT id, subcategory_code, active, version, data FROM product_templates ORDER BY id")).rows;

  // A database seeded before this release, with what an older binary could
  // have written: a v1 template carrying an extra addProducts field, a v1
  // template whose ID starts with ap_, and a subcategory moved by Super Admin.
  await seedReferenceData(db);
  await db.transaction(async () => {
    const old = await loadStore(db);
    old.addProductsServices = [];
    const flyers = old.productTemplates.find((x) => x.id === "tpl_flyers");
    flyers.addProducts = null;
    old.productTemplates.push({ ...structuredClone(flyers), id: "ap_shirts", name: "AP shirts" });
    old.taxonomy.subcategories.find((x) => x.code === "brochures").categoryCode = "specialized_prototyping";
    for (const c of old.taxonomy.categories) { delete c.shortName; delete c.addProducts; }
    delete old.settings.addProducts;
    await saveStore(db, old);
  });
  const before = await db.transaction(() => loadStore(db));
  const beforeRows = await templateRows();

  await seedReferenceData(db);
  const first = await db.transaction(() => loadStore(db));
  // Every query a released binary can make for templates reads only this
  // table, so a rollback after this seed sees exactly what it saw before.
  assert.deepEqual(await templateRows(), beforeRows, "product_templates untouched");
  assert.deepEqual(first.productTemplates, before.productTemplates);
  assert.deepEqual(first.addProductsServices.map((x) => x.id).sort(), [...v2Ids].sort());
  assert.deepEqual(first.addProductsServices.find((x) => x.id === "ap_plans"), { ...defaultAddProductsServices().find((x) => x.id === "ap_plans"), seededVersion: 1 });
  assert.equal(first.addProductsServices.some((x) => "categoryCode" in x), false, "no stored parent");
  assert.equal(first.taxonomy.subcategories.find((x) => x.code === "brochures").categoryCode, "specialized_prototyping");
  for (const c of first.taxonomy.categories) {
    const { shortName, addProducts } = defaultCategoryAddProducts()[c.code];
    assert.deepEqual([c.shortName, c.addProducts], [shortName, addProducts], c.code);
  }
  assert.deepEqual(first.settings.addProducts, { enabled: false, autoApprove: false });

  await seedReferenceData(db);
  assert.deepEqual(await db.transaction(() => loadStore(db)), first, "idempotent");

  // Team edits to a service, a category and the switch survive the next seed;
  // a service the team removed is restored, like every other reference row.
  await db.transaction(async () => {
    const edited = await loadStore(db);
    const flyers = edited.addProductsServices.find((x) => x.id === "ap_flyers");
    flyers.subtitle = "A6 to A3";
    flyers.active = false;
    edited.addProductsServices = edited.addProductsServices.filter((x) => x.id !== "ap_shirts");
    const docs = edited.taxonomy.categories.find((c) => c.code === "document_publication");
    docs.shortName = "Documents";
    docs.addProducts = null;
    edited.settings.addProducts = { enabled: true, autoApprove: false };
    await saveStore(db, edited);
  });
  await seedReferenceData(db);
  const after = await db.transaction(() => loadStore(db));
  const flyers = after.addProductsServices.find((x) => x.id === "ap_flyers");
  assert.equal(flyers.subtitle, "A6 to A3");
  assert.equal(flyers.active, false);
  assert.ok(after.addProductsServices.some((x) => x.id === "ap_shirts"));
  const docs = after.taxonomy.categories.find((c) => c.code === "document_publication");
  assert.equal(docs.shortName, "Documents");
  assert.equal(docs.addProducts, null);
  assert.deepEqual(after.settings.addProducts, { enabled: true, autoApprove: false });
  assert.deepEqual(await templateRows(), beforeRows);
});

test("switch off: existing template and catalogue routes answer as before; new read, settings and category fields work", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  s.productTemplates = defaultProductTemplates();
  s.taxonomy = defaultTaxonomy();
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  delete s.settings.addProducts;
  // One listing already added from the v1 template.
  s.catalogItems[0].templateData = { templateId: "tpl_flyers", shopConfirmed: true };
  await db.transaction(() => saveStore(db, s));
  // Shop hours in /catalog/shops are read at the current instant, and an open
  // shop's nextOpeningAt is that instant: freeze it so two reads compare equal.
  const api = await apiForTest(t, domainClockEnv(AT));
  const reads = [
    ["supplier", "/me/product-templates"],
    ["supplier", "/me/product-templates?group=marketing"],
    ["admin", "/ops/product-templates"],
    ["supplier", "/me/catalog-items"],
    ["supplier", `/me/template-products/${s.catalogItems[0].id}`],
    ["client", "/catalog/shops"],
    ["client", `/catalog/items/${s.catalogItems[0].id}`],
    ["client", "/taxonomy"],
  ];
  const baseline = [];
  for (const [actor, path] of reads) {
    baseline.push(await api(actor, "GET", path));
    assert.equal(baseline.at(-1).status, 200, `${path} ${JSON.stringify(baseline.at(-1).body)}`);
  }

  await db.transaction(async () => {
    const store = await loadStore(db);
    store.addProductsServices = defaultAddProductsServices();
    await saveStore(db, store);
  });
  for (const [i, [actor, path]] of reads.entries()) {
    const now = await api(actor, "GET", path);
    assert.equal(now.status, baseline[i].status, path);
    assert.deepEqual(stable(now.body), stable(baseline[i].body), path);
  }

  // Category card fields are Super Admin edits on the taxonomy category.
  assert.equal((await api("admin", "PATCH", "/taxonomy/categories/marketing_collateral", { shortName: "" })).body.error, "invalid_category");
  const patched = await api("admin", "PATCH", "/taxonomy/categories/marketing_collateral", {
    shortName: "Marketing & Promotional",
    addProducts: { subtitle: "Flyers, Brochures, Stickers, Business cards", symbol: "megaphone", sortOrder: 20 },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.category.shortName, "Marketing & Promotional");

  const read = await api("supplier", "GET", "/me/add-products");
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const marketing = read.body.categories.find((c) => c.code === "marketing_collateral");
  assert.deepEqual([marketing.shortName, marketing.subtitle, marketing.openCount, marketing.soonCount], ["Marketing & Promotional", "Flyers, Brochures, Stickers, Business cards", 4, 2]);
  assert.equal(read.body.categories.find((c) => c.code === "recognition_awards_signage").status, "soon");
  assert.deepEqual(read.body.services.find((x) => x.id === "ap_flyers").addedItemIds, []);

  // Staff read and edit services through their own routes.
  const staff = await api("ops", "GET", "/ops/add-products/services");
  assert.equal(staff.status, 200);
  const plans = staff.body.services.find((x) => x.id === "ap_plans");
  assert.equal(plans.categoryCode, "specialized_prototyping");
  const { id: _id, version: serviceVersion, categoryCode: _c, options: _o, ...definition } = plans;
  const saved = await api("ops", "PUT", "/ops/add-products/services/ap_plans", { expectedVersion: serviceVersion, service: { ...definition, subtitle: "Whiteprint, Blueprint, Blue ink" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await api("ops", "PUT", "/ops/add-products/services/ap_plans", { expectedVersion: serviceVersion, service: definition })).status, 409);
  assert.equal((await api("supplier", "GET", "/ops/add-products/services")).status, 403);
  const stored = await db.transaction(() => loadStore(db));
  assert.equal(stored.addProductsServices.find((x) => x.id === "ap_plans").subtitle, "Whiteprint, Blueprint, Blue ink");
  assert.ok(stored.auditLog.some((a) => a.action === "add_products_service.save" && a.entityId === "ap_plans"));
  assert.equal((await api("client", "GET", "/me/add-products")).status, 403);

  // The switch: visible to shops, default off, Super Admin writes with audit.
  const settings = await api("supplier", "GET", "/settings");
  const off = { enabled: false, autoApprove: false, shopFlowEnabled: false };
  assert.deepEqual(settings.body.settings.addProducts, off, "never written: off for everyone");
  assert.deepEqual((await api("admin", "GET", "/settings")).body.settings.addProducts, off);
  let version = settings.body.version;
  const patch = (actor, body) => api(actor, "PATCH", "/settings", { expectedVersion: version, reason: "Add products rollout", ...body });
  assert.equal((await patch("ops", { addProducts: { enabled: true } })).status, 403);
  for (const addProducts of [{ enabled: "yes" }, { enabled: true, extra: true }, null]) {
    assert.equal((await patch("admin", { addProducts })).body.error, "invalid_add_products_settings", JSON.stringify(addProducts));
  }
  const unrelated = await patch("admin", { approvalProofRequired: false });
  assert.equal(unrelated.status, 200);
  assert.deepEqual(unrelated.body.settings.addProducts, off);
  version = unrelated.body.version;
  let audit = (await db.transaction(() => loadStore(db))).auditLog.filter((a) => a.action === "settings.add_products_update");
  assert.equal(audit.length, 0, "writing the defaults is not a change");
  const on = await patch("admin", { addProducts: { enabled: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  // Super Admin and Operations read the real switch; every other caller, including every
  // released shop build, still reads `enabled: false` and only `shopFlowEnabled` is real.
  assert.deepEqual(on.body.settings.addProducts, { enabled: true, autoApprove: false, shopFlowEnabled: true });
  assert.deepEqual((await api("ops", "GET", "/settings")).body.settings.addProducts, { enabled: true, autoApprove: false, shopFlowEnabled: true });
  for (const actor of ["supplier", "client", "rider"]) {
    assert.deepEqual((await api(actor, "GET", "/settings")).body.settings.addProducts, { enabled: false, autoApprove: false, shopFlowEnabled: true }, actor);
  }
  assert.equal((await db.transaction(() => loadStore(db))).settings.addProducts.enabled, true, "the stored switch is real");
  audit = (await db.transaction(() => loadStore(db))).auditLog.filter((a) => a.action === "settings.add_products_update");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId ?? audit[0].actor?.id ?? audit[0].userId, "admin");
  assert.deepEqual(audit[0].detail, { previous: { enabled: false, autoApprove: false }, current: { enabled: true, autoApprove: false } });
  assert.equal(audit[0].reason, "Add products rollout");

  // An editor that sends back what it read (with the read-only shopFlowEnabled) saves only the switch.
  version = on.body.version;
  const roundTrip = await patch("admin", { addProducts: { ...on.body.settings.addProducts, enabled: false } });
  assert.equal(roundTrip.status, 200, JSON.stringify(roundTrip.body));
  assert.deepEqual((await db.transaction(() => loadStore(db))).settings.addProducts, { enabled: false, autoApprove: false });
  assert.deepEqual((await api("supplier", "GET", "/settings")).body.settings.addProducts, off);
});

test("a service never blocks an older binary's taxonomy delete, and a missing subcategory only hides it", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  s.productTemplates = defaultProductTemplates();
  s.taxonomy = defaultTaxonomy();
  s.taxonomy.subcategories.push({ id: "taxs_custom_job", code: "custom_job", name: "Custom job", categoryCode: "marketing_collateral", examples: [], sortOrder: 99, active: true });
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.addProductsServices = defaultAddProductsServices();
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t);
  const staffService = {
    subcategoryCode: "custom_job", active: false, status: "soon", name: "Custom job", subtitle: "Made to order", symbol: "custom", sortOrder: 500,
    express: null, tabs: null, bigOrderLimit: null, table: null, units: null, minimumOrder: null, readyChips: null, expressReadyMinutes: null,
    goLive: "review",
  };
  assert.equal((await api("ops", "PUT", "/ops/add-products/services/ops_custom", { service: staffService })).status, 200);

  // This binary refuses the delete itself and names the reference.
  const refused = await api("admin", "DELETE", "/taxonomy/subcategories/custom_job");
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, "catalog_entry_in_use");
  assert.equal(refused.body.usage.addProductsServices, 1);

  // An older binary knows nothing of the service and deletes the row; the
  // database must accept that, exactly as before this release.
  const deleted = await db.query("DELETE FROM taxonomy_subcategories WHERE code = 'custom_job'");
  assert.equal(deleted.rowCount, 1);
  const shop = await api("supplier", "GET", "/me/add-products");
  assert.equal(shop.status, 200);
  assert.equal(shop.body.services.some((x) => x.id === "ops_custom"), false);
  assert.equal(shop.body.services.length, defaultAddProductsServices().length);
  const staff = await api("ops", "GET", "/ops/add-products/services");
  assert.equal(staff.status, 200);
  assert.equal(staff.body.services.find((x) => x.id === "ops_custom").categoryCode, null);
  // A category switched off hides its services without failing the read.
  assert.equal((await api("admin", "PATCH", "/taxonomy/categories/marketing_collateral", { active: false })).status, 200);
  const hidden = await api("supplier", "GET", "/me/add-products");
  assert.equal(hidden.status, 200);
  assert.equal(hidden.body.services.some((x) => x.subcategoryCode === "flyers"), false);
});

test("a catalogue revision reaches untouched S1 rows, skips team edits, is idempotent and touches no listing or v1 template", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  // Production after S1: the 13 services as S1 seeded them, one of them since
  // edited by the team, next to shops' listings and the v1 templates.
  const s1 = JSON.parse(readFileSync(new URL("./fixtures/add-products-services-s1.json", import.meta.url), "utf8"));
  const s = fixture();
  s.productTemplates = defaultProductTemplates();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.addProductsServices = structuredClone(s1);
  Object.assign(s.addProductsServices.find((x) => x.id === "ap_brochures"), { subtitle: "Bi-fold and tri-fold", version: 2 });
  s.catalogItems[0].templateData = { addProductsServiceId: "ap_flyers" };
  await db.transaction(() => saveStore(db, s));
  const tables = ["product_templates", "supplier_catalog_items", "supplier_catalog_option_groups", "supplier_catalog_options", "supplier_catalog_express_prices", "supplier_services", "supplier_service_price_tiers"];
  const untouched = async () => Object.fromEntries(await Promise.all(tables.map(async (name) => [name, (await db.query(`SELECT * FROM ${name} ORDER BY 1`)).rows])));
  const serviceRows = async () => (await db.query("SELECT id, subcategory_code, active, version, data FROM add_products_services ORDER BY id")).rows;
  const api = await apiForTest(t);
  const before = await api("supplier", "GET", "/me/add-products");
  assert.equal(before.status, 200);
  // Staff edit Document printing with the previous build's body shape, then
  // restore its exact seeded content: two staff saves, version 3.
  const docsS1 = s1.find((x) => x.id === "ap_document_printing");
  const { id: _i, version: _v, ...docsBody } = docsS1;
  assert.equal((await api("ops", "PUT", "/ops/add-products/services/ap_document_printing", { expectedVersion: 1, service: { ...docsBody, subtitle: "A4 only" } })).status, 200);
  const reverted = await api("ops", "PUT", "/ops/add-products/services/ap_document_printing", { expectedVersion: 2, service: docsBody });
  assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
  const docsRow = async () => (await db.query("SELECT id, subcategory_code, active, version, seeded_version, data::text FROM add_products_services WHERE id = 'ap_document_printing'")).rows[0];
  const docsBefore = await docsRow();
  assert.equal(docsBefore.version, 3);
  const beforeTables = await untouched();
  assert.ok(beforeTables.supplier_catalog_items.length > 0);

  const report = await seedReferenceData(db);
  const revised = report.addProductsServices;
  const kept = ["ap_document_printing", "ap_brochures"];
  assert.deepEqual(revised.skipped, [{ id: "ap_document_printing", version: 3 }, { id: "ap_brochures", version: 2 }]);
  assert.deepEqual(revised.updated, s1.filter((x) => !kept.includes(x.id)).map((x) => ({ id: x.id, fromVersion: 1, toVersion: 2 })));
  assert.deepEqual(await docsRow(), docsBefore, "edited then reverted by staff: byte-identical");
  const stored = (await db.transaction(() => loadStore(db))).addProductsServices;
  for (const seed of defaultAddProductsServices()) {
    const row = stored.find((x) => x.id === seed.id);
    if (seed.id === "ap_brochures") assert.deepEqual(row, { ...s1.find((x) => x.id === seed.id), subtitle: "Bi-fold and tri-fold", version: 2, seededVersion: null });
    else if (seed.id === "ap_document_printing") assert.deepEqual(row, { ...docsS1, version: 3, seededVersion: null });
    else if (seed.id === "ap_jackets") assert.deepEqual(row, { ...seed, version: 1, seededVersion: 1 }, seed.id);
    else assert.deepEqual(row, { ...seed, version: 2, seededVersion: 2 }, seed.id);
  }
  assert.deepEqual(await untouched(), beforeTables, "no listing, price, option or v1 template changed");

  // The shop app's route keeps its shape: the same keys of the same kinds,
  // plus additive fields only.
  const after = await api("supplier", "GET", "/me/add-products");
  assert.equal(after.status, 200);
  const expectedCategories = before.body.categories.map((c) => (c.code === "corporate_event_merch" ? { ...c, soonCount: c.soonCount + 1 } : c));
  assert.deepEqual(after.body.categories, expectedCategories);
  assert.deepEqual(after.body.readyTimes, before.body.readyTimes);
  assert.deepEqual(after.body.services.filter((x) => x.id !== "ap_jackets").map((x) => x.id), before.body.services.map((x) => x.id));
  const seededBigLimitIds = new Set(["ap_flyers", "ap_stickers", "ap_business_cards", "ap_plans", "ap_shirts"]);
  const kind = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  for (const old of before.body.services) {
    const now = after.body.services.find((x) => x.id === old.id);
    // goLive is projected on every read (review for a row without it), so it
    // was already served before the revision; a row staff saved keeps review.
    assert.deepEqual(Object.keys(now).filter((k) => !(k in old)), [], old.id);
    assert.equal(old.goLive, "review", old.id);
    if (kept.includes(old.id)) assert.equal(now.goLive, "review", old.id);
    for (const [k, v] of Object.entries(old)) {
      if (k === "minimumOrder" && old.id === "ap_shirts") assert.equal(kind(now[k]), "object");
      else if (k === "bigOrderLimit" && seededBigLimitIds.has(old.id)) assert.equal(kind(now[k]), "object");
      else assert.equal(kind(now[k]), kind(v), `${old.id}.${k}`);
    }
  }
  assert.deepEqual(after.body.services.find((x) => x.id === "ap_flyers").addedItemIds, [s.catalogItems[0].id]);
  // Document printing was saved by staff, so it keeps S1's one Colour row;
  // Plans was not, so it took the A0 + 36x42 pair.
  assert.deepEqual(after.body.services.find((x) => x.id === "ap_document_printing").options.map((o) => o.key).slice(0, 5), ["bw.a4", "bw.short", "bw.long", "bw.a3", "colour.a4"]);
  assert.deepEqual(after.body.services.find((x) => x.id === "ap_plans").table.columns.at(-1).express, { sizes: ["a0", "36x42"] });

  // Running it again changes nothing and still reports the edited row.
  const rows = await serviceRows();
  const again = await seedReferenceData(db);
  assert.deepEqual(again.addProductsServices, { updated: [], skipped: revised.skipped });
  assert.deepEqual(await serviceRows(), rows, "idempotent");
  assert.deepEqual(await untouched(), beforeTables);
  assert.deepEqual((await api("supplier", "GET", "/settings")).body.settings.addProducts, { enabled: false, autoApprove: false, shopFlowEnabled: false });

  // A preserved row reads as review for staff too, and an S1-shaped staff PUT
  // (no goLive) still saves it without inventing a policy.
  const staff = (await api("ops", "GET", "/ops/add-products/services")).body.services.find((x) => x.id === "ap_brochures");
  assert.equal(staff.goLive, "review");
  const { id: _b, version: _bv, ...brochuresBody } = s1.find((x) => x.id === "ap_brochures");
  const saved = await api("ops", "PUT", "/ops/add-products/services/ap_brochures", { expectedVersion: 2, service: { ...brochuresBody, subtitle: "Bi-fold" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.service.goLive, "review");
  assert.equal((await db.query("SELECT data ? 'goLive' AS has FROM add_products_services WHERE id = 'ap_brochures'")).rows[0].has, false);
});
