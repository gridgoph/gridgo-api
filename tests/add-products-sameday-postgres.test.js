// Same day on an Add products Plans table (CEO answer of 6 December 2026):
// ready before the shop closes today. Proven over HTTP on PostgreSQL through
// the Express map, the file-aware card, the draft and the accept-first send.
import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, AT } from "./fixtures/reschedule.js";
import { apiForTest, domainClockEnv } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { expressPrintRequest } from "../src/express-print.js";
import { analysisKey } from "../src/colour-analysis.js";
import { projectShopFinish } from "../src/order-match.js";
import { approvedCatalogView } from "../src/catalog-review-state.js";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
const location = { lat: 7.06, lng: 125.6 };
// Monday 5 October 2026 in Manila (UTC+8). The default shop hours are 08:00-18:00.
const manila = (time, day = "2026-10-05") => new Date(`${day}T${time}:00+08:00`).toISOString();
const CLOSES = manila("18:00");
const input = { fileId: "plan_file", copies: 1, paper: "a1", planType: "blue_paper", colour: "blue", printVersion: 2, orientation: "auto", sides: "one", layout: "fit_to_paper", acceptedWarnings: [] };
const plans = (readyTime) => ({ addProductsServiceId: "ap_plans", readyTime, prices: [{ optionKey: "blue_paper.a1_24x36", priceMinor: 6000 }] });

function preparedPlan(store) {
  const file = { fileId: input.fileId, ownerId: "client", purpose: "artwork", state: "ready", objectKey: "private/plan_file.pdf",
    declaredContentType: "application/pdf", detectedContentType: "application/pdf", originalFilename: "plan_file.pdf", size: 100,
    createdAt: AT, detected: { pageCount: 1 }, artworkCheck: { status: "passed" }, references: [], colourAnalyses: [] };
  const request = expressPrintRequest(store.settings, input, "plans");
  const key = analysisKey(request);
  file.colourAnalyses.push({ key, request, status: "ready", outputFileId: "out_plan_file", requestedAt: AT, completedAt: AT,
    pages: [{ page: 1, strongColourBps: 5000, printColour: "blue" }] });
  store.files.push(file, { fileId: "out_plan_file", ownerId: "client", purpose: "artwork", state: "ready", objectKey: "artwork/express/out_plan_file.pdf",
    declaredContentType: "application/pdf", detectedContentType: "application/pdf", originalFilename: "prepared.pdf", size: 100, createdAt: AT,
    detected: { pageCount: 1 }, expressRendering: { key }, references: [] });
}

/**
 * A shop with an approved Plans table saved with `readyTime`, then an API
 * whose clock reads `clock`. `schedule` replaces the shop's hours (absent:
 * the platform default, as for a shop that never set its own).
 */
async function shop(t, { readyTime = "same_day", clock, schedule } = {}) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  Object.assign(s, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [] });
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.settings.addProducts = { enabled: true, autoApprove: true };
  const base = s.supplierServices.find((x) => x.supplierId === "supplier");
  s.supplierServices.push({ ...structuredClone(base), id: "service_plans", categoryCode: "specialized_prototyping" });
  s.supplierServiceFileFormats.push({ supplierServiceId: "service_plans", formatCode: "pdf" });
  if (schedule) s.supplierProfiles.find((p) => p.userId === "supplier").schedule = schedule;
  preparedPlan(s);
  await db.transaction(() => saveStore(db, s));
  // Save at the fixture clock (a Monday morning), then read at `clock`.
  const setup = await apiForTest(t, domainClockEnv(AT));
  const saved = await setup("supplier", "POST", "/me/add-products/save", { services: [plans(readyTime)] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.items[0].status, "live", "Plans go live at once with autoApprove on");
  const api = await apiForTest(t, domainClockEnv(clock));
  const check = (response, status) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
  };
  const directory = async (mode = "pickup") => check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}&productType=plans&fulfillmentMode=${mode}`), 200)
    .shops.find((row) => row.supplierId === "supplier") ?? null;
  const dropoff = (mode) => (mode === "delivery" ? { dropoff: { lat: 7.07, lng: 125.61, label: "House" } } : {});
  const card = async (mode = "pickup") => check(await api("client", "POST", "/express/shops", { files: [input], location, fulfillmentMode: mode, productType: "plans", ...dropoff(mode) }), 200)
    .shops.find((row) => row.supplierId === "supplier" && row.quote?.status === "priced") ?? null;
  const draft = (mode = "pickup") => api("client", "POST", "/express/drafts", { acceptFirst: true, supplierId: "supplier", location, fulfillmentMode: mode, ...dropoff(mode), productType: "plans", files: [input] });
  const send = async () => {
    const created = check(await draft(), 201);
    const sent = check(await api("client", "POST", `/me/carts/${created.cartId}/checkout`, { looksRight: true, expressConfirmation: created.confirmation }), 201);
    return { created, order: (await db.transaction(() => loadStore(db))).orders.find((o) => o.id === sent.order.id) };
  };
  const at = (later) => apiForTest(t, domainClockEnv(later));
  return { db, api, check, at, directory, card, draft, send, item: saved.body.items[0].item };
}

// One shop per test: a second reset while the first API's sweeps run can deadlock.
const stored = async (db, id) => (await db.query("SELECT ready_by_close, turnaround_minutes, template_data->>'readyTime' AS ready FROM supplier_catalog_items WHERE id = $1", [id])).rows[0];

test("Same day is its own stored value", { skip }, async (t) => {
  const { db, item, directory } = await shop(t, { clock: manila("10:00") });
  assert.deepEqual(await stored(db, item.id), { ready_by_close: true, turnaround_minutes: 120, ready: "same_day" });
  assert.equal((await directory()).readyAt, CLOSES);
});

test("2 hours stays 2 hours, distinct from Same day", { skip }, async (t) => {
  const { db, item, directory } = await shop(t, { readyTime: 120, clock: manila("10:00") });
  assert.deepEqual(await stored(db, item.id), { ready_by_close: null, turnaround_minutes: 120, ready: "120" });
  const readyAt = (await directory()).readyAt;
  assert.ok(Date.parse(readyAt) < Date.parse(CLOSES) && Date.parse(readyAt) >= Date.parse(manila("12:00")), readyAt);
});

test("well before closing (a shop with no hours of its own): offered, ready and promised at closing time", { skip }, async (t) => {
  const { directory, card, send } = await shop(t, { clock: manila("10:00") });
  assert.equal((await directory()).readyAt, CLOSES);
  const priced = await card();
  assert.equal(priced.readyAt, CLOSES);
  assert.equal(priced.price.perPageMinor, 6000);
  const { created, order } = await send();
  assert.equal(created.shop.readyAt, CLOSES);
  assert.deepEqual([order.readyBy, order.promiseBy, order.scheduling.readyByClose, order.scheduling.readyBy], [CLOSES, CLOSES, true, CLOSES]);
});

const SHORT_WEEK = { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 480, closesMinute: 1020 })) };
const SHORT_DAY = { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensMinute: 9 * 60, closesMinute: 15 * 60 })) };

test("the shop's own hours decide closing time", { skip }, async (t) => {
  const { directory, card } = await shop(t, { clock: manila("10:00"), schedule: SHORT_DAY });
  assert.equal((await directory()).readyAt, manila("15:00"));
  assert.equal((await card()).readyAt, manila("15:00"));
});

test("too near the shop's own closing time: not offered", { skip }, async (t) => {
  const { directory } = await shop(t, { clock: manila("13:30"), schedule: SHORT_DAY });
  assert.equal(await directory(), null, "13:30 plus the two-hour finish is after 15:00");
});

test("too near closing: the shop is not offered for the file", { skip }, async (t) => {
  const { directory, card, draft } = await shop(t, { clock: manila("16:45") });
  assert.equal(await directory(), null);
  assert.equal(await card(), null);
  const refused = await draft();
  assert.deepEqual([refused.status, refused.body.error], [409, "express_shop_unavailable"], "not on the map, so no draft");
});

for (const [when, clock] of [["after closing", manila("19:00")], ["on a closed day (Sunday)", manila("10:00", "2026-10-04")]]) {
  test(`closed ${when}: the shop is not offered`, { skip }, async (t) => {
    const { directory, card, draft } = await shop(t, { clock });
    assert.equal(await directory(), null);
    assert.equal(await card(), null);
    assert.equal((await draft()).status, 409);
  });
}

test("the ordinary editor's different ready time ends Same day; the switch off takes the table off Express", { skip }, async (t) => {
  const { db, api, directory, item } = await shop(t, { clock: manila("10:00") });
  const patched = await api("supplier", "PATCH", `/me/catalog-items/${item.id}`, { expectedVersion: item.version, turnaroundMode: "override", turnaroundMinutes: 60, minimumTurnaroundMinutes: 60 });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal((await db.query("SELECT ready_by_close FROM supplier_catalog_items WHERE id = $1", [item.id])).rows[0].ready_by_close, null);
  assert.notEqual((await directory()).readyAt, CLOSES);
  await db.transaction(async () => {
    const s = await loadStore(db);
    s.settings.addProducts.enabled = false;
    await saveStore(db, s);
  });
  assert.equal(await directory(), null, "a table is off Express with the switch off");
});

test("a draft sent after it can no longer finish before closing is refused; nothing is ordered", { skip }, async (t) => {
  const { db, check, at, draft } = await shop(t, { clock: manila("15:00") });
  const created = check(await draft(), 201);
  assert.equal(created.shop.readyAt, CLOSES);
  const later = await at(manila("17:00"));
  const sent = await later("client", "POST", `/me/carts/${created.cartId}/checkout`, { looksRight: true, expressConfirmation: created.confirmation });
  assert.equal(sent.status, 409, JSON.stringify(sent.body));
  assert.ok(["express_same_day_unavailable", "express_shop_unavailable"].includes(sent.body.error), sent.body.error);
  assert.equal(Number((await db.query("SELECT count(*) FROM orders")).rows[0].count), 0);
});

// Review of PR 584, B1: delivery agrees with pickup by day. Riders' hours
// bind a night delivery only, as for every daytime Express listing.
for (const [name, schedule, closes] of [
  ["default hours (08:00-18:00)", undefined, "18:00"],
  ["08:00-17:00, closing with GRIDGO's hours", { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 480, closesMinute: 1020 })) }, "17:00"],
]) {
  test(`delivery, ${name}: the map, the card and the draft all offer Same day`, { skip }, async (t) => {
    const { directory, card, draft, check } = await shop(t, { clock: manila("10:00"), schedule });
    assert.equal((await directory("delivery"))?.readyAt, manila(closes));
    assert.equal((await card("delivery"))?.readyAt, manila(closes));
    const created = check(await draft("delivery"), 201);
    assert.equal(created.shop.readyAt, manila(closes));
  });
}

test("delivery too near closing: not on the map, no card, and the draft is refused", { skip }, async (t) => {
  const { directory, card, draft } = await shop(t, { clock: manila("16:45") });
  assert.equal(await directory("delivery"), null);
  assert.equal(await card("delivery"), null);
  assert.equal((await draft("delivery")).status, 409);
});

// B2: Same day counts in the shop's own hours, not GRIDGO's Mon-Sat
// 08:00-17:00 review calendar.
const LATE = { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 540, closesMinute: 1260 })) };

test("16:45 on a 09:00-21:00 shop: offered, ready and promised at 21:00", { skip }, async (t) => {
  const { directory, card, send } = await shop(t, { clock: manila("16:45"), schedule: LATE });
  assert.equal((await directory()).readyAt, manila("21:00"));
  assert.equal((await card()).readyAt, manila("21:00"));
  const { order } = await send();
  assert.deepEqual([order.readyBy, order.promiseBy], [manila("21:00"), manila("21:00")]);
});

test("a Sunday-open shop: offered on Sunday until its own closing", { skip }, async (t) => {
  const { directory, draft, check } = await shop(t, { clock: manila("10:00", "2026-10-04"), schedule: LATE });
  assert.equal((await directory()).readyAt, manila("21:00", "2026-10-04"));
  assert.equal(check(await draft(), 201).shop.readyAt, manila("21:00", "2026-10-04"));
});

test("a same-day extension after 16:30: offered until the extended closing", { skip }, async (t) => {
  const schedule = { ...structuredClone(SHORT_WEEK), extension: { day: "2026-10-05", opensMinute: 1080, closesMinute: 1200 } };
  const { directory, card } = await shop(t, { clock: manila("16:50"), schedule });
  assert.equal((await directory()).readyAt, manila("20:00"));
  assert.equal((await card()).readyAt, manila("20:00"));
});

// The last minutes: the two-hour finish stays in the sum, so no promise the
// shop cannot keep.
for (const [clock, offered] of [["16:00", true], ["16:01", false]]) {
  test(`default hours at ${clock}: ${offered ? "offered, ready exactly at closing" : "not offered"}`, { skip }, async (t) => {
    const { directory, draft } = await shop(t, { clock: manila(clock) });
    assert.equal((await directory())?.readyAt ?? null, offered ? CLOSES : null);
    assert.equal((await draft()).status, offered ? 201 : 409);
  });
}

test("a 2-hour listing is projected exactly as before (GRIDGO's review step and the promise allowance)", { skip }, async (t) => {
  const { db, directory } = await shop(t, { readyTime: 120, clock: manila("16:45"), schedule: LATE });
  const store = await db.transaction(() => loadStore(db));
  const before = projectShopFinish(approvedCatalogView(store), { supplierId: "supplier", turnaroundHours: 2, units: 1, now: manila("16:45") }).projection;
  // After 16:30 GRIDGO's review step waits for its next morning, as on dev.
  assert.ok(before.review?.reviewCompletesAt > manila("17:00"), JSON.stringify(before.review));
  // Unchanged: the map shows exactly the existing projection (next morning here).
  assert.equal((await directory()).readyAt, before.promiseBy);
  assert.ok(before.promiseBy > manila("21:00"), before.promiseBy);
});
