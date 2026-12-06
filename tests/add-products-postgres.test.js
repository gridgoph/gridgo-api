import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { seedReferenceData } from "../src/seed.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture } from "./fixtures/reschedule.js";
import { apiForTest } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsTemplates, defaultCategoryAddProducts } from "../src/add-products.js";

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
  taxonomy_category_aliases, taxonomy_categories, catalog_products, product_templates, users,
  platform_settings RESTART IDENTITY CASCADE`;
// Signed photo reads carry a fresh signature and expiry on every request.
const stable = (body) => JSON.parse(JSON.stringify(body, (k, v) => (["downloadUrl", "downloadUrlExpiresAt"].includes(k) ? undefined : v)));
const v2Ids = defaultAddProductsTemplates().map((t) => t.id);

test("seed adds the Add products catalogue once, keeps team edits and never touches v1 templates", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, REFERENCE_TABLES);

  // A database seeded before this release: v1 templates (one edited by the
  // team), categories without card text, settings without the switch.
  await seedReferenceData(db);
  await db.transaction(async () => {
    const old = await loadStore(db);
    old.productTemplates = old.productTemplates.filter((x) => !x.id.startsWith("ap_"));
    old.productTemplates.find((x) => x.id === "tpl_flyers").name = "Flyers (team edit)";
    for (const c of old.taxonomy.categories) { delete c.shortName; delete c.addProducts; }
    delete old.settings.addProducts;
    await saveStore(db, old);
  });
  const before = await db.transaction(() => loadStore(db));
  assert.equal(before.productTemplates.length, defaultProductTemplates().length);

  await seedReferenceData(db);
  const first = await db.transaction(() => loadStore(db));
  assert.deepEqual(first.productTemplates.filter((x) => !x.id.startsWith("ap_")), before.productTemplates, "v1 templates unchanged");
  assert.deepEqual(first.productTemplates.filter((x) => x.id.startsWith("ap_")).map((x) => x.id).sort(), [...v2Ids].sort());
  assert.deepEqual(first.productTemplates.find((x) => x.id === "ap_plans"), defaultAddProductsTemplates().find((x) => x.id === "ap_plans"));
  for (const c of first.taxonomy.categories) {
    const { shortName, addProducts } = defaultCategoryAddProducts()[c.code];
    assert.deepEqual([c.shortName, c.addProducts], [shortName, addProducts], c.code);
  }
  assert.deepEqual(first.settings.addProducts, { enabled: false, autoApprove: false });

  await seedReferenceData(db);
  assert.deepEqual(await db.transaction(() => loadStore(db)), first, "idempotent");

  // Team edits to a service, a category and the switch survive the next seed;
  // a service the team removed is restored, like every other template.
  await db.transaction(async () => {
    const edited = await loadStore(db);
    const flyers = edited.productTemplates.find((x) => x.id === "ap_flyers");
    flyers.addProducts.subtitle = "A6 to A3";
    flyers.active = false;
    edited.productTemplates = edited.productTemplates.filter((x) => x.id !== "ap_shirts");
    const docs = edited.taxonomy.categories.find((c) => c.code === "document_publication");
    docs.shortName = "Documents";
    docs.addProducts = null;
    edited.settings.addProducts = { enabled: true, autoApprove: false };
    await saveStore(db, edited);
  });
  await seedReferenceData(db);
  const after = await db.transaction(() => loadStore(db));
  const flyers = after.productTemplates.find((x) => x.id === "ap_flyers");
  assert.equal(flyers.addProducts.subtitle, "A6 to A3");
  assert.equal(flyers.active, false);
  assert.ok(after.productTemplates.some((x) => x.id === "ap_shirts"));
  const docs = after.taxonomy.categories.find((c) => c.code === "document_publication");
  assert.equal(docs.shortName, "Documents");
  assert.equal(docs.addProducts, null);
  assert.deepEqual(after.settings.addProducts, { enabled: true, autoApprove: false });
  assert.deepEqual(after.productTemplates.filter((x) => !x.id.startsWith("ap_")), before.productTemplates);
});

test("switch off: existing template and catalogue routes answer as before; new read, settings and category fields work", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates RESTART IDENTITY CASCADE");
  const s = fixture();
  s.productTemplates = defaultProductTemplates();
  s.taxonomy = defaultTaxonomy();
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  delete s.settings.addProducts;
  // One listing already added from the v1 template.
  s.catalogItems[0].templateData = { templateId: "tpl_flyers", shopConfirmed: true };
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t);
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
    store.productTemplates.push(...defaultAddProductsTemplates());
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
  assert.deepEqual(read.body.services.find((x) => x.templateId === "ap_flyers").addedItemIds, []);
  assert.equal((await api("client", "GET", "/me/add-products")).status, 403);

  // The switch: visible to shops, default off, Super Admin writes with audit.
  const settings = await api("supplier", "GET", "/settings");
  assert.equal(settings.body.settings.addProducts, undefined, "absent until written; the app treats absent as off");
  let version = settings.body.version;
  const patch = (actor, body) => api(actor, "PATCH", "/settings", { expectedVersion: version, reason: "Add products rollout", ...body });
  assert.equal((await patch("ops", { addProducts: { enabled: true } })).status, 403);
  for (const addProducts of [{ enabled: "yes" }, { enabled: true, extra: true }, null]) {
    assert.equal((await patch("admin", { addProducts })).body.error, "invalid_add_products_settings", JSON.stringify(addProducts));
  }
  const unrelated = await patch("admin", { approvalProofRequired: false });
  assert.equal(unrelated.status, 200);
  assert.deepEqual(unrelated.body.settings.addProducts, { enabled: false, autoApprove: false });
  version = unrelated.body.version;
  let audit = (await db.transaction(() => loadStore(db))).auditLog.filter((a) => a.action === "settings.add_products_update");
  assert.equal(audit.length, 0, "writing the defaults is not a change");
  const on = await patch("admin", { addProducts: { enabled: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual(on.body.settings.addProducts, { enabled: true, autoApprove: false });
  assert.deepEqual((await api("supplier", "GET", "/settings")).body.settings.addProducts, { enabled: true, autoApprove: false });
  audit = (await db.transaction(() => loadStore(db))).auditLog.filter((a) => a.action === "settings.add_products_update");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId ?? audit[0].actor?.id ?? audit[0].userId, "admin");
  assert.deepEqual(audit[0].detail, { previous: { enabled: false, autoApprove: false }, current: { enabled: true, autoApprove: false } });
  assert.equal(audit[0].reason, "Add products rollout");
});
