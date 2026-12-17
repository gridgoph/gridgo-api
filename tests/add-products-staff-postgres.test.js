// Staff edits of a shop's Add products data (gridgo-supplier#347, CEO Q10),
// proven over HTTP on PostgreSQL: live at once, the audit row and the shop's
// notice commit with the change, and a shop never reaches the routes.
import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { saveStore } from "../src/postgres-store.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture } from "./fixtures/reschedule.js";
import { apiForTest } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;

async function seeded(t) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.settings.addProducts = { enabled: true, autoApprove: false };
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t);
  const check = (response, status) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
  };
  return { db, api, check };
}

const flyers = {
  addProductsServiceId: "ap_flyers",
  readyTime: "2_3_days",
  unit: { code: "pack", packQty: 100 },
  minimumOrder: { pieces: 100 },
  prices: [{ optionKey: "a6.one_side", priceMinor: 30000 }, { optionKey: "a4.two_sides", priceMinor: 90000 }],
};

async function written(db) {
  const rows = async (sql) => JSON.stringify((await db.query(sql)).rows);
  return [
    await rows("SELECT id, version, review_status, file_format_mode FROM supplier_catalog_items ORDER BY id"),
    await rows("SELECT * FROM supplier_catalog_options ORDER BY id"),
    await rows("SELECT * FROM supplier_service_file_formats ORDER BY 1,2"),
    await rows("SELECT action, entity_id FROM audit_log WHERE action LIKE 'catalog_item.%' OR action LIKE 'supplier_service.%' OR action LIKE 'template_product.%' ORDER BY position"),
    await rows("SELECT user_id, type FROM notifications WHERE type LIKE 'add_products_%' OR type LIKE 'template_product_%' ORDER BY id"),
  ].join("\n");
}

test("staff table edit and accepted formats over HTTP: live at once, audited, the shop told", { skip }, async (t) => {
  const { db, api, check } = await seeded(t);
  // A shop never reaches the staff routes, and a refusal writes nothing.
  const before = await written(db);
  const versions = Object.fromEntries(check(await api("supplier", "GET", "/me/supplier-services"), 200).services.map((s) => [s.id, s.version]));
  assert.equal((await api("supplier", "POST", "/ops/shops/supplier/template-products", { ...flyers, reason: "x" })).status, 403);
  assert.equal((await api("supplier", "PUT", "/ops/shops/supplier/accepted-formats", { formatCodes: ["pdf"], expectedVersions: versions, reason: "x" })).status, 403);
  const noReason = await api("ops", "POST", "/ops/shops/supplier/template-products", flyers);
  assert.deepEqual([noReason.status, noReason.body.error], [400, "reason_required"]);
  assert.equal(await written(db), before);

  // The shop saves; its save waits for the price check.
  const own = check(await api("supplier", "POST", "/me/template-products", flyers), 201).item;
  assert.equal(own.reviewStatus, "pending");
  // Operations change a price: live at once.
  const edited = check(await api("ops", "PUT", `/ops/shops/supplier/template-products/${own.id}`,
    { ...flyers, prices: [{ optionKey: "a6.one_side", priceMinor: 25000 }], expectedVersion: own.version, reason: "Shop asked by phone" }), 200);
  assert.deepEqual([edited.item.reviewStatus, edited.result.status], ["approved", "live"]);
  const row = (await db.query("SELECT id, review_status, reviewed_by, version FROM supplier_catalog_items WHERE id = $1", [own.id])).rows[0];
  assert.deepEqual([row.review_status, row.reviewed_by, row.version], ["approved", "ops", own.version + 1]);
  const audit = (await db.query("SELECT actor_id, actor_role, data FROM audit_log WHERE action = 'template_product.staff_edit'")).rows;
  assert.equal(audit.length, 1);
  assert.deepEqual([audit[0].actor_id, audit[0].actor_role, audit[0].data.detail.reason], ["ops", "ops_admin", "Shop asked by phone"]);
  assert.deepEqual(audit[0].data.detail.before.prices, { "a6.one_side": 30000, "a4.two_sides": 90000 });
  assert.deepEqual(audit[0].data.detail.after.prices, { "a6.one_side": 25000 });
  const notes = (await db.query("SELECT user_id, data FROM notifications WHERE type = 'add_products_staff_edit' ORDER BY user_id")).rows;
  assert.deepEqual(notes.map((n) => n.user_id), ["admin", "ops", "supplier"]);
  assert.equal(notes.find((n) => n.user_id === "supplier").data.body, "Reason: Shop asked by phone");
  // The shop reads the staff values back on its own route.
  const mine = check(await api("supplier", "GET", `/me/template-products/${own.id}`), 200);
  assert.deepEqual(mine.prices.map((p) => p.priceMinor), [25000]);
  // Clients see the new price.
  const live = check(await api("client", "GET", "/catalog/shops/supplier"), 200);
  assert.ok(JSON.stringify(live).includes(own.id), "the listing is on the client catalogue");

  // Staff accepted formats.
  const files = check(await api("admin", "PUT", "/ops/shops/supplier/accepted-formats",
    { formatCodes: ["pdf", "png"], expectedVersions: versions, reason: "Shop takes images now" }), 200);
  assert.deepEqual(files.acceptedFormats, ["pdf", "png"]);
  const lineFormats = (await db.query("SELECT format_code FROM supplier_service_file_formats WHERE supplier_service_id = 'service_supplier' ORDER BY 1")).rows;
  assert.deepEqual(lineFormats.map((r) => r.format_code), ["pdf", "png"]);
  const lineAudit = (await db.query("SELECT actor_id, data FROM audit_log WHERE action = 'supplier_service.formats_update'")).rows;
  assert.deepEqual([lineAudit[0].actor_id, lineAudit[0].data.detail.reason, lineAudit[0].data.detail.before, lineAudit[0].data.detail.after],
    ["admin", "Shop takes images now", { formatCodes: ["canva_link", "pdf"] }, { formatCodes: ["pdf", "png"] }]);
  const fileNote = (await db.query("SELECT data FROM notifications WHERE type = 'add_products_staff_edit' AND user_id = 'supplier' AND data->>'title' = 'GRIDGO changed the files you accept'")).rows;
  assert.equal(fileNote.length, 1);
});
