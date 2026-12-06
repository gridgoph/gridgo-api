// Add products server part 4, in memory: the closing-time rule, the service
// line each card lands on, files on the save, and what the switch leaves alone.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, audit, AT } from "./fixtures/reschedule.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { routeSupplierCatalog } from "../src/catalog-routes.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { closingTimeToday, defaultShopSchedule } from "../src/availability.js";

const manila = (time, day = "2026-10-05") => new Date(`${day}T${time}:00+08:00`).toISOString();

function setup({ autoApprove = false } = {}) {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.productSetupRequests = [];
  s.settings.addProducts = { enabled: true, autoApprove };
  const base = s.supplierServices.find((x) => x.id === "service_supplier");
  s.supplierServices.push({ ...structuredClone(base), id: "service_plans", categoryCode: "specialized_prototyping" });
  s.supplierServiceFileFormats.push({ supplierServiceId: "service_plans", formatCode: "pdf" });
  return s;
}
let n = 0;
const call = async (s, actor, method, path, body = {}) => {
  try {
    return await routeSupplierCatalog({ store: s, user: actors[actor] || actor, req: { method, headers: {} }, url: new URL(path, "http://api.test"),
      readBody: async () => structuredClone(body), id: (prefix) => `${prefix}_g${++n}`, now: () => AT, audit });
  } catch (error) {
    return { status: error.status, body: { error: error.code, ...error.details } };
  }
};
const plans = (readyTime) => ({ addProductsServiceId: "ap_plans", readyTime, prices: [{ optionKey: "blue_paper.a1_24x36", priceMinor: 6000 }] });

test("closing time today: the shop's last closing on its own day, or none", () => {
  const schedule = defaultShopSchedule();
  assert.equal(closingTimeToday(schedule, manila("10:00")), manila("18:00"));
  assert.equal(closingTimeToday(schedule, manila("07:00")), manila("18:00"), "before opening: today's closing");
  assert.equal(closingTimeToday(schedule, manila("18:00")), null, "at closing");
  assert.equal(closingTimeToday(schedule, manila("10:00", "2026-10-04")), null, "Sunday is closed");
  const split = { ...schedule, week: [{ weekday: 1, opensMinute: 480, closesMinute: 720 }, { weekday: 1, opensMinute: 780, closesMinute: 1020 }] };
  assert.equal(closingTimeToday(split, manila("12:30")), manila("17:00"), "a lunch break is not closing");
  assert.equal(closingTimeToday({ ...schedule, closures: [{ startDay: "2026-10-05", endDay: "2026-10-05" }] }, manila("10:00")), null, "a closure day");
  assert.equal(closingTimeToday({ ...schedule, extension: { day: "2026-10-05", opensMinute: 1080, closesMinute: 1200 } }, manila("10:00")), manila("20:00"), "an extension moves closing");
});

test("GET /me/add-products says where each card's save lands: ready, choose or missing", async () => {
  const s = setup();
  s.supplierServices.push({ ...structuredClone(s.supplierServices.find((x) => x.id === "service_plans")), id: "service_plans_2" });
  const body = (await call(s, "supplier", "GET", "/me/add-products")).body;
  const line = (id) => body.services.find((x) => x.id === id).serviceLine;
  assert.deepEqual(line("ap_flyers"), { status: "ready", supplierServiceIds: ["service_supplier"] });
  assert.deepEqual(line("ap_plans"), { status: "choose", supplierServiceIds: ["service_plans", "service_plans_2"] });
  assert.deepEqual(line("ap_shirts"), { status: "missing", supplierServiceIds: [] });
  assert.equal(body.categories.find((c) => c.code === "specialized_prototyping").serviceLine.status, "choose");
  // The save agrees with the card.
  const refused = await call(s, "supplier", "POST", "/me/add-products/save", { services: [plans(60)] });
  assert.deepEqual([refused.status, refused.body.error, refused.body.step], [400, "template_service_required", "services"]);
  const chosen = await call(s, "supplier", "POST", "/me/add-products/save", { services: [{ ...plans(60), supplierServiceId: "service_plans_2" }] });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
});

test("the save's acceptedFormats writes lines only; listings take files from their own entry", async () => {
  const s = setup();
  const versions = Object.fromEntries(s.supplierServices.filter((x) => x.supplierId === "supplier").map((x) => [x.id, x.version || 1]));
  const refused = await call(s, "supplier", "POST", "/me/add-products/save",
    { acceptedFormats: { formatCodes: ["pdf"], expectedVersions: versions, items: [] }, services: [plans(60)] });
  assert.deepEqual([refused.status, refused.body.field, refused.body.step], [400, "acceptedFormats.items", "files"]);
  const stale = await call(s, "supplier", "POST", "/me/add-products/save",
    { acceptedFormats: { formatCodes: ["pdf"], expectedVersions: { ...versions, service_plans: 9 } }, services: [plans(60)] });
  assert.deepEqual([stale.status, stale.body.error, stale.body.step], [409, "supplier_services_stale", "files"]);
  const saved = await call(s, "supplier", "POST", "/me/add-products/save", { services: [plans(60)] });
  const item = saved.body.items[0].item;
  const itemStale = await call(s, "supplier", "PUT", "/me/accepted-formats",
    { formatCodes: ["pdf"], expectedVersions: versions, items: [{ id: item.id, expectedVersion: item.version + 1 }] });
  assert.deepEqual([itemStale.status, itemStale.body.error, itemStale.body.field], [409, "catalog_item_stale", "items[0].expectedVersion"]);
});

test("preview never goes live; the bulk ready-time route ends Same day", async () => {
  const s = setup({ autoApprove: true });
  const preview = await call(s, "supplier", "POST", "/me/template-products/preview", plans("same_day"));
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.item.reviewStatus, "pending");
  const saved = (await call(s, "supplier", "POST", "/me/add-products/save", { services: [plans("same_day")] })).body.items[0];
  assert.equal(saved.status, "live");
  const item = s.catalogItems.find((i) => i.id === saved.item.id);
  assert.equal(item.readyByClose, true);
  const expectedVersions = Object.fromEntries(s.catalogItems.filter((i) => i.supplierId === "supplier").map((i) => [i.id, i.version]));
  const bulk = await call(s, "supplier", "POST", "/me/catalog-items/production-time", { productionTime: { mode: "days", minDays: 1, maxDays: 1 }, expectedVersions });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
  assert.equal(item.readyByClose, null);
});

test("auto-approve covers the table only: a pending change from the ordinary editor still waits for staff", async () => {
  const s = setup({ autoApprove: true });
  const first = (await call(s, "supplier", "POST", "/me/add-products/save", { services: [plans(60)] })).body.items[0];
  assert.equal(first.status, "live");
  const item = s.catalogItems.find((i) => i.id === first.item.id);
  // A table-only re-save goes live again.
  const again = (await call(s, "supplier", "POST", "/me/add-products/save", { services: [{ ...plans(30), expectedVersion: item.version }] })).body.items[0];
  assert.deepEqual([again.status, again.item.reviewStatus], ["live", "approved"]);
  // The ordinary editor gives the listing its own files: a checked change.
  const own = await call(s, "supplier", "PUT", `/me/catalog-items/${item.id}/file-formats`, { expectedVersion: item.version, mode: "override", formatCodes: ["pdf"] });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  const editorPending = item.reviewStatus === "pending";
  const saved = (await call(s, "supplier", "POST", "/me/add-products/save", { services: [{ ...plans(60), expectedVersion: item.version }] })).body.items[0];
  assert.deepEqual([saved.status, saved.item.reviewStatus], ["in_review", "pending"], `editor change pending: ${editorPending}`);
  // The shop is told it waits, and why; never that it is live.
  assert.deepEqual(saved.review, { code: "other_changes_pending", changes: ["files"],
    message: "Your prices go live after GRIDGO checks them together with your other changes: its own files." });
  const card = (await call(s, "supplier", "GET", "/me/add-products")).body.services.find((x) => x.id === "ap_plans").added[0];
  assert.deepEqual([card.status, card.review.code, card.review.changes], ["in_review", "other_changes_pending", ["files"]]);
  // Operations see that the table save waits together with the other change.
  const staff = s.notifications.filter((n) => n.type === "template_product_price_check" && ["ops", "admin"].includes(n.userId)).at(-1);
  assert.match(staff.body, /together with other changes on this product: its own files/);
  assert.equal(s.notifications.filter((n) => n.type === "template_product_live" && n.userId === "supplier").length, 2, "no live notice for this save");
  assert.ok(item.approvedSnapshot, "the approved version keeps selling");
  assert.equal(s.auditLog.filter((a) => a.action === "catalog_item.add_products_auto_live").length, 2);
  // Choosing the files in this save makes them part of the table's save: live.
  const withFiles = (await call(s, "supplier", "POST", "/me/add-products/save",
    { services: [{ ...plans(60), expectedVersion: item.version, files: { mode: "just_this", formatCodes: ["pdf"] } }] })).body.items[0];
  assert.deepEqual([withFiles.status, withFiles.item.reviewStatus], ["live", "approved"]);
  assert.equal(withFiles.review, undefined);
});

test("in review without other changes says it waits for the price check", async () => {
  const s = setup({ autoApprove: false });
  const saved = (await call(s, "supplier", "POST", "/me/add-products/save", { services: [plans(60)] })).body.items[0];
  assert.deepEqual([saved.status, saved.review], ["in_review", { code: "price_check", message: "Your prices go live after GRIDGO's price check." }]);
});
