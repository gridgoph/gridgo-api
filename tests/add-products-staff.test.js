// Staff edits of a shop's Add products data (gridgo-supplier#347, CEO Q10):
// the shop's own checks, live at once, audited with a reason, the shop told.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, audit, AT } from "./fixtures/reschedule.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { routeSupplierCatalog } from "../src/catalog-routes.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { publicCatalogItem } from "../src/supplier-catalog.js";

function setup({ enabled = true, autoApprove = false } = {}) {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.productSetupRequests = [];
  s.settings.addProducts = { enabled, autoApprove };
  const base = s.supplierServices.find((x) => x.id === "service_supplier");
  s.supplierServices.push({ ...structuredClone(base), id: "service_plans", categoryCode: "specialized_prototyping" });
  s.supplierServiceFileFormats.push({ supplierServiceId: "service_plans", formatCode: "pdf" });
  return s;
}
let n = 0;
const call = async (s, actor, method, path, body = {}) => {
  try {
    return await routeSupplierCatalog({ store: s, user: actors[actor] || actor, req: { method, headers: {} }, url: new URL(path, "http://api.test"),
      readBody: async () => JSON.parse(JSON.stringify(body)), id: (prefix) => `${prefix}_s${++n}`, now: () => AT, audit });
  } catch (error) {
    if (!error.status) throw error;
    return { status: error.status, body: { error: error.code, ...error.details } };
  }
};
const flyers = (extra = {}) => ({
  addProductsServiceId: "ap_flyers",
  readyTime: "2_3_days",
  prices: [
    { optionKey: "a5.two_sides", priceMinor: 65000 },
    { optionKey: "a6.one_side", priceMinor: 30000 },
  ],
  ...extra,
});
const SHOP = "/ops/shops/supplier/template-products";
const FILES = "/ops/shops/supplier/accepted-formats";
const lineVersions = (s) => Object.fromEntries(s.supplierServices.filter((x) => x.supplierId === "supplier").map((x) => [x.id, x.version || 1]));
const itemOf = (s, res) => s.catalogItems.find((i) => i.id === res.body.item.id);
// Everything a refusal must leave alone.
const state = (s) => structuredClone({ items: s.catalogItems, options: s.catalogOptions, groups: s.catalogOptionGroups, lines: s.supplierServices,
  lineFormats: s.supplierServiceFileFormats, itemFormats: s.catalogItemFileFormats, audit: s.auditLog, notifications: s.notifications });

test("roles: only Operations and Super Admin reach the staff routes; a shop never does", async () => {
  const s = setup();
  const before = state(s);
  for (const actor of ["supplier", "client", "rider"]) {
    assert.equal((await call(s, actor, "POST", SHOP, flyers({ reason: "x" }))).status, 403, actor);
    assert.equal((await call(s, actor, "PUT", `${SHOP}/item_supplier`, flyers({ reason: "x", expectedVersion: 1 }))).status, 403, actor);
    assert.equal((await call(s, actor, "PUT", FILES, { formatCodes: ["pdf"], expectedVersions: lineVersions(s), reason: "x" })).status, 403, actor);
  }
  assert.equal((await call(s, null, "PUT", FILES, {})).status, 401);
  // Another method on the new route is not a route (404 upstream), for anyone.
  assert.equal(await call(s, "supplier", "GET", FILES), null);
  assert.deepEqual(state(s), before, "a refusal writes nothing");
  for (const actor of ["ops", "admin"]) {
    const t = setup();
    assert.equal((await call(t, actor, "POST", SHOP, flyers({ reason: "Shop asked by phone" }))).status, 201, actor);
    assert.equal((await call(t, actor, "PUT", FILES.replace("supplier", "supplier"), { formatCodes: ["pdf"], expectedVersions: lineVersions(t), reason: "Shop asked" })).status, 200, actor);
  }
});

test("a reason is required and the switch applies, before anything is written", async () => {
  const s = setup();
  const before = state(s);
  for (const reason of [undefined, "", "   ", 5])
    assert.deepEqual([(await call(s, "ops", "POST", SHOP, flyers({ reason }))).body.error], ["reason_required"], String(reason));
  assert.equal((await call(s, "ops", "POST", SHOP, flyers({ reason: "x".repeat(2001) }))).body.error, "reason_too_long");
  assert.equal((await call(s, "ops", "PUT", FILES, { formatCodes: ["pdf"], expectedVersions: lineVersions(s) })).body.error, "reason_required");
  const off = setup({ enabled: false });
  assert.equal((await call(off, "ops", "POST", SHOP, flyers({ reason: "x" }))).body.error, "add_products_disabled");
  assert.equal((await call(off, "ops", "PUT", FILES, { formatCodes: ["pdf"], expectedVersions: lineVersions(off), reason: "x" })).body.error, "add_products_disabled");
  assert.deepEqual(state(s), before);
});

test("validation parity: the staff table save refuses exactly what the shop's own save refuses", async () => {
  const bodies = [
    flyers({ prices: [] }),
    flyers({ prices: [{ optionKey: "a5.two_sides", priceMinor: 650.5 }] }),
    flyers({ prices: [{ optionKey: "nope", priceMinor: 100 }] }),
    flyers({ unit: { code: "box" } }),
    flyers({ unit: { code: "pack", packQty: 1 } }),
    flyers({ minimumOrder: { pieces: 0 } }),
    flyers({ minimumOrder: { pieces: 100001 } }),
    flyers({ readyTime: "same_day" }),
    flyers({ files: { mode: "just_this", formatCodes: ["nope"] } }),
    flyers({ addProductsServiceId: "ap_nope" }),
    flyers({ supplierServiceId: "service_replacement" }),
    flyers({ templateId: "tpl_flyers" }),
    flyers({ rowNames: { a5: "x" } }),
  ];
  for (const body of bodies) {
    const shop = await call(setup(), "supplier", "POST", "/me/template-products", body);
    const staff = await call(setup(), "ops", "POST", SHOP, { ...body, reason: "Price fix" });
    assert.ok(shop.status >= 400, JSON.stringify(body));
    assert.deepEqual(staff, shop, JSON.stringify(body));
  }
  // And accepts what it accepts, storing the same table.
  const shop = setup(), staff = setup();
  const body = flyers({ unit: { code: "pack", packQty: 250 }, minimumOrder: { pieces: 500 }, files: { mode: "just_this", formatCodes: ["pdf"] } });
  const a = itemOf(shop, await call(shop, "supplier", "POST", "/me/template-products", body));
  const b = itemOf(staff, await call(staff, "ops", "POST", SHOP, { ...body, reason: "Set up for the shop" }));
  for (const key of ["basePriceMinor", "pricingUnit", "packageQty", "unitName", "minimumOrderQuantity", "fileFormatMode", "subcategoryCode", "supplierServiceId"])
    assert.deepEqual(b[key], a[key], key);
  const prices = (s, item) => s.catalogOptions.filter((o) => o.optionGroupId === item.templateData.groupId).map((o) => [o.specBinding.value, o.priceModifierMinor]);
  assert.deepEqual(prices(staff, b), prices(shop, a));
  // The staff PUT also refuses what the shop's PUT refuses.
  const edit = (s, actor, path, extra) => call(s, actor, "PUT", path, { ...flyers(), expectedVersion: 1, ...extra });
  const v1 = { addProductsServiceId: undefined, templateId: "tpl_flyers", readyTime: "next_day", prices: [{ optionKey: "standard", priceMinor: 100 }] };
  for (const extra of [{ prices: [] }, { addProductsServiceId: "ap_brochures" }, { expectedVersion: 9 }, { unit: { code: "other", customName: "" } }, v1, { ...v1, expectedVersion: 9 }]) {
    const s1 = setup(), s2 = setup();
    const i1 = itemOf(s1, await call(s1, "supplier", "POST", "/me/template-products", flyers()));
    const i2 = itemOf(s2, await call(s2, "supplier", "POST", "/me/template-products", flyers()));
    const staffAnswer = await edit(s2, "ops", `${SHOP}/${i2.id}`, { ...extra, reason: "Price fix" });
    assert.deepEqual(staffAnswer, await edit(s1, "supplier", `/me/template-products/${i1.id}`, extra), JSON.stringify(extra));
    if (extra === v1) assert.equal(staffAnswer.body.error, "add_products_body_required");
    if (extra.expectedVersion === 9) assert.equal(staffAnswer.body.error, "catalog_item_stale");
  }
});

test("a staff edit goes live at once, audited before and after with the reason, and the shop is told", async () => {
  const s = setup();
  const saved = await call(s, "supplier", "POST", "/me/template-products", flyers());
  const item = itemOf(s, saved);
  assert.equal(item.reviewStatus, "pending", "the shop's own save waits for the price check");
  const edited = await call(s, "ops", "PUT", `${SHOP}/${item.id}`,
    { ...flyers({ prices: [{ optionKey: "a6.one_side", priceMinor: 28000 }], minimumOrder: { pieces: 200 } }), expectedVersion: item.version, reason: "  Shop called: A5 stopped  " });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual(edited.body.result, { status: "live", holds: [] });
  assert.equal(edited.body.item.reviewStatus, "approved");
  assert.deepEqual([item.reviewStatus, item.reviewedBy, item.approvedSnapshot, item.templateData.priceCheck.required, item.templateData.priceCheck.staffEdited],
    ["approved", "ops", null, false, true]);
  assert.equal(item.version, 2);
  const live = publicCatalogItem(s, item);
  assert.ok(live, "clients see it");
  assert.equal(live.basePriceMinor, 28000);
  // The audit row: staff user, reason, before and after.
  const row = s.auditLog.find((a) => a.action === "template_product.staff_edit");
  assert.deepEqual([row.actorId, row.actorRole, row.entityId, row.detail.reason, row.detail.created, row.detail.supplierId], ["ops", "ops_admin", item.id, "Shop called: A5 stopped", false, "supplier"]);
  assert.deepEqual(row.detail.before.prices, { "a6.one_side": 30000, "a5.two_sides": 65000 });
  assert.deepEqual(row.detail.after.prices, { "a6.one_side": 28000 });
  assert.deepEqual([row.detail.before.minimumOrderQuantity, row.detail.after.minimumOrderQuantity], [null, 2], "none → 200 pieces in packs of 100");
  assert.deepEqual([row.detail.before.reviewStatus, row.detail.after.reviewStatus], ["pending", "approved"]);
  // The shop and both staff roles are told, with the reason.
  const notes = s.notifications.filter((x) => x.type === "add_products_staff_edit");
  assert.deepEqual(notes.map((x) => [x.userId, x.appRole]).sort(), [["admin", "super_admin"], ["ops", "ops_admin"], ["supplier", "supplier"]]);
  const shopNote = notes.find((x) => x.userId === "supplier");
  assert.deepEqual([shopNote.title, shopNote.body, shopNote.catalogItemId], ["GRIDGO changed your Flyers prices", "Reason: Shop called: A5 stopped", item.id]);
  assert.ok(notes.filter((x) => x.userId !== "supplier").every((x) => x.title === "GRIDGO changed a shop's Flyers prices"), "staff read it about a shop");
  assert.equal(s.notifications.filter((x) => x.type === "template_product_price_check").length, 3, "no new price-check notice");
});

test("a staff create is live at once whatever the auto-approve switch says; one listing per service", async () => {
  const s = setup({ autoApprove: false });
  const created = await call(s, "admin", "POST", SHOP, flyers({ reason: "Set up from the shop's price list" }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body.result.status, "live");
  const item = itemOf(s, created);
  assert.deepEqual([item.supplierId, item.version, item.reviewStatus, item.templateData.shopConfirmed], ["supplier", 1, "approved", true]);
  const row = s.auditLog.find((a) => a.action === "template_product.staff_edit");
  assert.deepEqual([row.detail.created, row.detail.before, row.actorRole], [true, null, "super_admin"]);
  assert.equal(s.notifications.find((x) => x.type === "add_products_staff_edit" && x.userId === "supplier").title, "GRIDGO added your Flyers prices");
  assert.equal((await call(s, "ops", "POST", SHOP, flyers({ reason: "again" }))).body.error, "add_products_service_already_added");
  // An account with no service line (not a shop) is refused like a shop without one.
  assert.equal((await call(s, "ops", "POST", "/ops/shops/client/template-products", flyers({ reason: "x" }))).body.error, "template_service_required");
});

test("a staff edit never carries a pending editor change to approved", async () => {
  const s = setup({ autoApprove: true });
  const item = itemOf(s, await call(s, "ops", "POST", SHOP, flyers({ reason: "Set up" })));
  const own = await call(s, "supplier", "PUT", `/me/catalog-items/${item.id}/file-formats`, { expectedVersion: item.version, mode: "override", formatCodes: ["pdf"] });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(item.reviewStatus, "pending");
  const before = state(s);
  const refused = await call(s, "ops", "PUT", `${SHOP}/${item.id}`, { ...flyers(), expectedVersion: item.version, reason: "Price fix" });
  assert.deepEqual([refused.status, refused.body.error, refused.body.changes], [409, "add_products_staff_edit_pending_review", ["files"]]);
  assert.deepEqual(state(s), before);
  // Setting the files in the same edit makes them part of it.
  const withFiles = await call(s, "ops", "PUT", `${SHOP}/${item.id}`,
    { ...flyers(), files: { mode: "just_this", formatCodes: ["pdf"] }, expectedVersion: item.version, reason: "Price fix" });
  assert.equal(withFiles.status, 200, JSON.stringify(withFiles.body));
  assert.equal(item.reviewStatus, "approved");
});

test("a staff edit of an approved listing keeps its photos, Extras and own files and goes live", async () => {
  const s = setup();
  const item = itemOf(s, await call(s, "ops", "POST", SHOP, flyers({ reason: "Set up", files: { mode: "just_this", formatCodes: ["pdf"] } })));
  assert.equal(item.reviewStatus, "approved");
  // Approved as they are: a photo and a Lamination Extras group.
  s.catalogItemPhotos.push({ id: "photo_1", catalogItemId: item.id, fileId: "file_1", sortOrder: 0, createdAt: AT, updatedAt: AT });
  s.catalogOptionGroups.push({ id: "extras_1", catalogItemId: item.id, name: "Lamination", kind: "addon", required: false, selectionMode: "single", sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT });
  s.catalogOptions.push({ id: "extras_opt_1", optionGroupId: "extras_1", label: "Matte", priceModifierMinor: 500, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT });
  const edited = await call(s, "ops", "PUT", `${SHOP}/${item.id}`,
    { ...flyers({ prices: [{ optionKey: "a6.one_side", priceMinor: 27000 }] }), expectedVersion: item.version, reason: "Price fix" });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([item.reviewStatus, item.approvedSnapshot, item.fileFormatMode, item.basePriceMinor], ["approved", null, "override", 27000]);
  assert.equal(s.catalogItemPhotos.filter((p) => p.catalogItemId === item.id).length, 1, "the photo stays");
  assert.ok(s.catalogOptionGroups.some((g) => g.id === "extras_1"), "the Extras stay");
  assert.deepEqual(s.catalogItemFileFormats.filter((r) => r.catalogItemId === item.id).map((r) => r.formatCode), ["pdf"], "its own files stay");
});

test("staff accepted formats: the shop's checks, live at once, audited with before and after, the shop told", async () => {
  const s = setup();
  const created = itemOf(s, await call(s, "ops", "POST", SHOP, flyers({ reason: "Set up", files: { mode: "just_this", formatCodes: ["pdf"] } })));
  // Validation parity with the shop's own route.
  for (const body of [
    { formatCodes: [], expectedVersions: lineVersions(s) },
    { formatCodes: ["nope"], expectedVersions: lineVersions(s) },
    { formatCodes: ["pdf"], expectedVersions: { ...lineVersions(s), service_plans: 9 } },
    { formatCodes: ["pdf"], expectedVersions: lineVersions(s), items: [{ id: "item_supplier", expectedVersion: 1 }] },
    { formatCodes: ["pdf"], expectedVersions: lineVersions(s), items: [{ id: created.id, expectedVersion: 99 }] },
    { formatCodes: ["pdf"], expectedVersions: lineVersions(s), extra: true },
  ]) {
    const before = state(s);
    const shop = await call(s, "supplier", "PUT", "/me/accepted-formats", body);
    const staff = await call(s, "ops", "PUT", FILES, { ...body, reason: "x" });
    assert.ok(shop.status >= 400, JSON.stringify(body));
    assert.deepEqual(staff, shop, JSON.stringify(body));
    assert.deepEqual(state(s), before);
  }
  const done = await call(s, "ops", "PUT", FILES,
    { formatCodes: ["png", "pdf"], expectedVersions: lineVersions(s), items: [{ id: created.id, expectedVersion: created.version }], reason: "Shop asked for images" });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body.acceptedFormats, ["png", "pdf"]);
  assert.deepEqual(done.body.items.map((i) => i.id), [created.id]);
  assert.deepEqual([created.reviewStatus, created.fileFormatMode, created.approvedSnapshot ?? null], ["approved", "inherit", null], "live at once");
  const lineRow = s.auditLog.find((a) => a.action === "supplier_service.formats_update" && a.entityId === "service_supplier");
  assert.deepEqual([lineRow.actorId, lineRow.detail.reason, lineRow.detail.staff, lineRow.detail.before, lineRow.detail.after],
    ["ops", "Shop asked for images", true, { formatCodes: ["canva_link", "pdf"] }, { formatCodes: ["pdf", "png"] }]);
  const itemRow = s.auditLog.find((a) => a.action === "catalog_item.formats_update" && a.entityId === created.id);
  assert.deepEqual([itemRow.detail.reason, itemRow.detail.before, itemRow.detail.after],
    ["Shop asked for images", { mode: "override", formatCodes: ["pdf"] }, { mode: "inherit", formatCodes: [] }]);
  const notes = s.notifications.filter((x) => x.type === "add_products_staff_edit" && x.body === "Reason: Shop asked for images");
  assert.deepEqual(notes.map((x) => [x.userId, x.title]).sort(), [["admin", "GRIDGO changed the files a shop accepts"],
    ["ops", "GRIDGO changed the files a shop accepts"], ["supplier", "GRIDGO changed the files you accept"]]);
  // A listing waiting for review is not changed by staff.
  const pending = itemOf(s, await call(s, "supplier", "POST", "/me/template-products", { addProductsServiceId: "ap_plans", readyTime: 60, prices: [{ optionKey: "blue_paper.a1_24x36", priceMinor: 6000 }] }));
  assert.equal(pending.reviewStatus, "pending");
  const refused = await call(s, "ops", "PUT", FILES, { formatCodes: ["pdf"], expectedVersions: lineVersions(s), items: [{ id: pending.id, expectedVersion: pending.version }], reason: "x" });
  assert.deepEqual([refused.status, refused.body.error, refused.body.field], [409, "add_products_staff_edit_pending_review", "items[0].id"]);
});

test("the shop's own routes are unchanged: no reason, no staff notice", async () => {
  const s = setup();
  const saved = await call(s, "supplier", "POST", "/me/template-products", flyers());
  assert.equal(saved.status, 201);
  assert.equal(saved.body.result, undefined);
  const files = await call(s, "supplier", "PUT", "/me/accepted-formats", { formatCodes: ["pdf"], expectedVersions: lineVersions(s) });
  assert.equal(files.status, 200);
  assert.equal(s.notifications.filter((x) => x.type === "add_products_staff_edit").length, 0);
  const row = s.auditLog.find((a) => a.action === "supplier_service.formats_update");
  assert.deepEqual(row.detail, { formatCodes: ["pdf"], addProducts: "same_for_all" });
});
