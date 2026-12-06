// Express ready times at fixed Manila clocks, over HTTP on PostgreSQL: the
// client's card, the sent order, the shop's due time and the rider's time.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, AT } from "./fixtures/reschedule.js";
import { apiForTest, domainClockEnv } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultOperationalSettings } from "../src/operational-model.js";
import { addOpeningMilliseconds } from "../src/availability.js";
import { routeOrderMatch } from "../src/order-match-routes.js";
import { routeExpressOrders } from "../src/express-routes.js";
import { PRICE_DISCUSSION_MS } from "../src/express-price-discussion.js";
import { acceptFirstAcceptAndPayAllowanceMs } from "../src/express-checkout-rules.js";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
const location = { lat: 7.06, lng: 125.6 };
const manila = (iso) => iso && new Date(Date.parse(iso) + 480 * 60000).toISOString().replace("T", " ").slice(0, 16);
const allDay = () => ({ utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 0, closesMinute: 1440 })) });

async function freshDatabase(t) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE");
  return db;
}

async function setup(t, clock, options = {}) {
  const db = await freshDatabase(t);
  await db.transaction(() => saveStore(db, readyTimeStore(options)));
  const api = await apiForTest(t, domainClockEnv(clock));
  return { db, api };
}

function readyTimeStore({ hours = 2, shopSchedule = allDay(), platformAllDay = false, queue = [], night = null, acceptanceSeconds = null } = {}) {
  const s = fixture();
  Object.assign(s, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  // Production defaults: the fixture's shortened allowances would hide the gap.
  s.settings = { ...defaultOperationalSettings(), operatingHours: defaultOperationalSettings().operatingHours };
  // Super Admin may give shops up to an hour to accept.
  if (acceptanceSeconds) s.settings.shopMoney = { ...s.settings.shopMoney, acceptanceSeconds };
  if (platformAllDay) s.settings.operatingHours = { ...s.settings.operatingHours, schedule: allDay() };
  for (const service of s.supplierServices) Object.assign(service, { categoryCode: "document_publication", turnaroundHours: hours, standardTurnaroundHours: hours });
  for (const item of s.catalogItems) Object.assign(item, { subcategoryCode: "document_printing", express: true, pricingUnit: "per_page", printLayouts: ["fit_to_paper"], basePriceMinor: 300 });
  s.supplierProfiles.find((p) => p.userId === "replacement").expressEnabled = false;
  const profile = s.supplierProfiles.find((p) => p.userId === "supplier");
  profile.schedule = shopSchedule;
  if (night) profile.availability = { nightJobs: night };
  // Work already on the shop's press: the fixture's production order, once per job.
  const queued = fixture();
  queue.forEach((estimatedHours, n) => {
    s.orders.push({ ...structuredClone(queued.orders[0]), id: `queued_order_${n}` });
    s.orderJobs.push({ ...structuredClone(queued.orderJobs[0]), id: `queued_${n}`, orderId: `queued_order_${n}`, estimatedHours });
  });
  // The rig's manual QR review window was all day, so a late send can be paid.
  s.settings.expressCheckout = { ...s.settings.expressCheckout, manualQrReviewOpens: "00:00", manualQrReviewCloses: "23:59" };
  s.files.push({ fileId: "art", ownerId: "client", purpose: "artwork", state: "ready", objectKey: "client/art.pdf", declaredContentType: "application/pdf",
    detectedContentType: "application/pdf", originalFilename: "art.pdf", size: 100, createdAt: AT, detected: { pageCount: 1 }, artworkCheck: { status: "passed" }, references: [] });
  s.files.push({ fileId: "qr", ownerId: "client", purpose: "payment_proof", state: "ready", objectKey: "client/qr.jpg", declaredContentType: "image/jpeg",
    detectedContentType: "image/jpeg", originalFilename: "qr.jpg", size: 100, createdAt: AT, references: [] });
  return s;
}

const file = { fileId: "art", copies: 100, colour: "bw", paper: "a4", sides: "one", layout: "fit_to_paper", acceptedWarnings: [] };

/** Every party's time for one fixed clock and fulfilment mode, or the refusal. */
async function observe(t, clock, mode, options) {
  const { db, api } = await setup(t, clock, options);
  const query = `lat=${location.lat}&lng=${location.lng}&fulfillmentMode=${mode}`;
  const cardOf = (body) => body.shops?.find((shop) => shop.supplierId === "supplier") ?? null;
  const shown = (card) => card ? manila(card.readyAt) ?? "listed, no time" : "not listed";
  const dropoff = mode === "delivery" ? { dropoff: { lat: 7.07, lng: 125.61, label: "Home" } } : {};
  const body = { acceptFirst: true, location, fulfillmentMode: mode, ...dropoff, files: [file] };
  const row = {
    // A file-less read without the opt-in keeps the old (reviewed) projection.
    legacyCard: shown(cardOf((await api("client", "GET", `/express/shops?${query}`)).body)),
    card: shown(cardOf((await api("client", "GET", `/express/shops?${query}&acceptFirst=true`)).body)),
    fileCard: shown(cardOf((await api("client", "POST", "/express/shops", { ...body, sort: "nearest" })).body)),
  };
  const draft = await api("client", "POST", "/express/drafts", { ...body, supplierId: "supplier" });
  row.draft = draft.status === 201 ? manila(draft.body.shop.readyAt) : `${draft.status} ${draft.body.error}`;
  if (draft.status !== 201) return row;
  const sent = await api("client", "POST", `/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const orderId = sent.body.order.id;
  const client = (await api("client", "GET", `/orders/${orderId}`)).body;
  const shop = (await api("supplier", "GET", `/orders/${orderId}`)).body;
  // The rider's own read, once a rider is on the order.
  await db.query("UPDATE orders SET rider_id = 'rider' WHERE id = $1", [orderId]);
  const rider = (await api("rider", "GET", `/orders/${orderId}`)).body;
  const loaded = await db.transaction(() => loadStore(db));
  const stored = loaded.orders.find((o) => o.id === orderId);
  // Work placed before this send keeps the promise it was given.
  for (const queued of loaded.orders.filter((o) => o.id.startsWith("queued_order_"))) {
    assert.equal(queued.readyBy, "2026-10-10T00:00:00.000Z");
    assert.equal(queued.promiseBy, "2026-10-10T01:00:00.000Z");
  }
  assert.equal((client.order ?? client).readyBy, undefined, "the client never sees the shop's time");
  assert.equal((shop.order ?? shop).promiseBy, undefined, "the shop never sees the client's time");
  return { ...row, clientOrder: manila((client.order ?? client).promiseBy), shopDue: manila((shop.order ?? shop).readyBy),
    rider: manila((rider.order ?? rider).readyBy), stored: manila(stored.readyBy), review: stored.reviewSchedule?.reviewCompletesAt ? manila(stored.reviewSchedule.reviewCompletesAt) : null };
}

const at = (manilaTime) => new Date(`${manilaTime.replace(" ", "T")}:00+08:00`).toISOString();
const NIGHT_SHOP = { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 480, closesMinute: 1260 })) };
const RERUN = { hours: 10, platformAllDay: true, queue: [4, 5, 2, 3] };
// [case, Manila clock, mode, setup, before {client, shop}, after {client, shop}].
// "client" is the card, draft and sent order; "shop" is the shop's due time and the rider's.
// The client's time still carries GRIDGO's promise allowance and 16:00 dispatch
// cutoff (held for a product decision), so client and shop still differ by it.
const EVENING = { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 1005, closesMinute: 1156 })) };
const CLOSING = { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 720, closesMinute: 841 })) };
// [case, Manila clock, mode, setup, before {client, shop}, after {client, shop}].
// "client" is the card, draft and sent order; "shop" is the shop's due time and the rider's.
// Before = dev (30 review minutes on GRIDGO's Mon-Sat 08:00-17:00 calendar).
// After = the same 30 minutes as an elapsed accept-and-pay allowance from the
// send, so every send inside GRIDGO's hours keeps dev's times exactly. The
// client's time still carries GRIDGO's promise allowance and 16:00 dispatch
// cutoff (held for a product decision), so client and shop still differ by it.
const CASES = [
  ["Mon 10:00 pickup", "2026-12-07 10:00", "pickup", {}, ["2026-12-07 14:30", "2026-12-07 12:30"], ["2026-12-07 14:30", "2026-12-07 12:30"]],
  ["Mon 10:00 delivery", "2026-12-07 10:00", "delivery", {}, ["2026-12-07 14:30", "2026-12-07 12:30"], ["2026-12-07 14:30", "2026-12-07 12:30"]],
  ["Mon 14:30 pickup (production 'ready Tue 10:00')", "2026-12-07 14:30", "pickup", {}, ["2026-12-08 10:00", "2026-12-07 17:00"], ["2026-12-08 10:00", "2026-12-07 17:00"]],
  ["Mon 14:30 delivery", "2026-12-07 14:30", "delivery", {}, ["2026-12-08 10:00", "2026-12-07 17:00"], ["2026-12-08 10:00", "2026-12-07 17:00"]],
  ["Mon 12:00 pickup, shop open 12:00-14:01 (closing window)", "2026-12-07 12:00", "pickup", { shopSchedule: CLOSING }, ["2026-12-08 14:29", "2026-12-08 12:29"], ["2026-12-08 14:29", "2026-12-08 12:29"]],
  ["Mon 16:45 pickup", "2026-12-07 16:45", "pickup", {}, ["2026-12-08 12:15", "2026-12-08 10:15"], ["2026-12-08 10:00", "2026-12-07 19:15"]],
  ["Mon 16:45 delivery", "2026-12-07 16:45", "delivery", {}, ["2026-12-08 12:15", "2026-12-08 10:15"], ["2026-12-08 10:00", "2026-12-07 19:15"]],
  ["Sat 16:45 pickup", "2026-12-12 16:45", "pickup", {}, ["2026-12-14 12:15", "2026-12-14 10:15"], ["2026-12-14 10:00", "2026-12-12 19:15"]],
  ["Sat 16:45 delivery", "2026-12-12 16:45", "delivery", {}, ["2026-12-14 12:15", "2026-12-14 10:15"], ["2026-12-14 10:00", "2026-12-12 19:15"]],
  ["Sun 10:00 pickup", "2026-12-13 10:00", "pickup", {}, ["2026-12-14 12:30", "2026-12-14 10:30"], ["2026-12-14 10:00", "2026-12-13 12:30"]],
  ["Sun 10:00 delivery (riders off Sunday)", "2026-12-13 10:00", "delivery", {}, null, null],
  ["Sun 23:30 pickup", "2026-12-13 23:30", "pickup", {}, ["2026-12-14 12:30", "2026-12-14 10:30"], ["2026-12-14 10:00", "2026-12-14 02:00"]],
  ["Sun 23:30 delivery (riders off Sunday)", "2026-12-13 23:30", "delivery", {}, null, null],
  ["Mon 16:45 pickup, shop open 16:45-19:16, shops get 3600 s to accept", "2026-12-07 16:45", "pickup", { shopSchedule: EVENING, acceptanceSeconds: 3600 }, ["2026-12-09 10:00", "2026-12-08 18:45"], ["2026-12-09 10:00", "2026-12-08 17:27"]],
  ["Mon 16:45 pickup, shop open 16:45-19:16, shops get 1800 s to accept", "2026-12-07 16:45", "pickup", { shopSchedule: EVENING, acceptanceSeconds: 1800 }, ["2026-12-09 10:00", "2026-12-08 18:45"], ["2026-12-09 09:57", "2026-12-08 16:57"]],
  ["Mon 16:45 pickup, GRIDGO hours all day", "2026-12-07 16:45", "pickup", { platformAllDay: true }, ["2026-12-08 00:00", "2026-12-07 19:15"], ["2026-12-08 00:00", "2026-12-07 19:15"]],
  ["Rerun: Sun 23:53 delivery, all day, 10 h + 14 h queue", "2026-12-06 23:53", "delivery", RERUN, ["2026-12-08 02:23", "2026-12-08 00:23"], ["2026-12-08 02:23", "2026-12-08 00:23"]],
  ["Night window Mon 22:00 pickup (right today)", "2026-12-07 22:00", "pickup", { shopSchedule: NIGHT_SHOP, night: "all_night" }, ["2026-12-08 00:00", "2026-12-08 00:00"], ["2026-12-08 00:00", "2026-12-08 00:00"]],
];
const table = [];
test.after(() => { if (process.env.READY_TIMES_TABLE) fs.writeFileSync(process.env.READY_TIMES_TABLE, JSON.stringify(table, null, 1)); });

for (const [label, clock, mode, options, before, after] of CASES) {
  test(`Express ready time, ${label}: card, sent order, shop and rider agree from the send`, { skip }, async (t) => {
    const row = await observe(t, at(clock), mode, options);
    table.push({ label, before, after, ...row });
    if (!after) {
      // The file-aware read keeps its unselectable closed card, without a time.
      assert.deepEqual([row.legacyCard, row.card, row.fileCard, row.draft], ["not listed", "not listed", "listed, no time", "409 express_shop_unavailable"]);
      return;
    }
    const [client, shop] = after;
    assert.deepEqual({ card: row.card, fileCard: row.fileCard, draft: row.draft, clientOrder: row.clientOrder },
      { card: client, fileCard: client, draft: client, clientOrder: client });
    assert.deepEqual({ shopDue: row.shopDue, rider: row.rider, stored: row.stored }, { shopDue: shop, rider: shop, stored: shop });
    assert.equal(row.review, null, "an accept-first send waits for no manual review");
    // The old reviewed projection still answers a read that does not opt in.
    assert.equal(row.legacyCard, before[0]);
    assert.ok(client >= shop, "the client is never promised earlier than the shop can finish");
  });
}

test("a draft without acceptFirst still waits for the manual review, as before", { skip }, async (t) => {
  const { api } = await setup(t, at("2026-12-07 16:45"));
  const draft = await api("client", "POST", "/express/drafts", { supplierId: "supplier", location, fulfillmentMode: "pickup", files: [file] });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(manila(draft.body.shop.readyAt), "2026-12-08 12:15");
});

/*
 Production may start only once the shop has accepted and the payment is
 released. Run every step to its limit: accept one second before the shop's
 window closes, a full price discussion (PRICE_DISCUSSION_MS, added on top,
 since it sits between them), pay one second before the five-minute window
 closes, and for a QR receipt above the instant limit GRIDGO's check taking its
 whole target. The committed shop time must never be earlier than the earliest
 finish that leaves.
*/
async function committedAgainstLatestStart(t, { clock, shopSchedule, copies, method, acceptanceSeconds = null }) {
  const db = await freshDatabase(t);
  const store = readyTimeStore({ shopSchedule, acceptanceSeconds });
  if (method === "cash") {
    store.settings.cash = { ...store.settings.cash, enabled: true };
    store.shopMoneyEvents = [{ id: "policy_cash", key: "policy:supplier:1", kind: "policy", supplierId: "supplier", at: AT, data: { counterCashEnabled: true, version: 1 } }];
  }
  await db.transaction(() => saveStore(db, store));
  let loaded = await db.transaction(() => loadStore(db));
  const actor = (id) => loaded.users.find((u) => u.id === id);
  const seq = { n: 0 };
  const createId = (prefix) => `${prefix}_${++seq.n}`;
  const call = (path, body, at) => routeOrderMatch({ req: { method: "POST" }, url: new URL(`http://test${path}`), store: loaded, user: actor("client"),
    readBody: async () => body, id: createId, now: () => at });
  const express = (action, user, orderId, body, at) => routeExpressOrders({ req: { method: "POST" }, url: new URL(`http://test/orders/${orderId}/express/${action}`),
    store: loaded, user, readBody: async () => body, id: createId, now: () => at });
  const sendAt = at(clock);
  const draft = await call("/express/drafts", { acceptFirst: true, supplierId: "supplier", location, fulfillmentMode: "pickup", files: [{ ...file, copies }] }, sendAt);
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation }, sendAt);
  await db.transaction(() => saveStore(db, loaded));
  loaded = await db.transaction(() => loadStore(db));
  let order = loaded.orders.find((o) => o.id === placed.body.order.id);
  const committed = { readyBy: order.readyBy, promiseBy: order.promiseBy };
  const acceptAt = new Date(Date.parse(order.shopAcceptance.deadlineAt) - 1000).toISOString();
  await express("accept", actor("supplier"), order.id, {}, acceptAt);
  const payAt = new Date(Date.parse(order.expressOrder.payBy) - 1000).toISOString();
  await express("pay", actor("client"), order.id, method === "cash" ? { method: "cash_at_pickup" }
    : { method: "qr_ph", reference: `REF-${method}`, proofFileId: "qr" }, payAt);
  await db.transaction(() => saveStore(db, loaded));
  loaded = await db.transaction(() => loadStore(db));
  order = loaded.orders.find((o) => o.id === order.id);
  const above = method === "qr_above_limit";
  assert.equal(order.state, above ? "initial_payment_review" : "payment_authorized", method);
  const releasedAt = above ? order.expressOrder.paymentReview.dueAt : order.expressOrder.paymentRelease.at;
  const latestStart = new Date(Date.parse(releasedAt) + PRICE_DISCUSSION_MS).toISOString();
  const acceptMinutes = (acceptanceSeconds ?? 60) / 60;
  assert.equal(Date.parse(latestStart) - Date.parse(sendAt), ((acceptMinutes + 10 + (above ? 3 : 0)) * 60 - 2) * 1000, "accept + 5 + 5 (+ 3) minutes");
  // The allowance always covers every bounded step at its configured limit.
  assert.ok(acceptFirstAcceptAndPayAllowanceMs(loaded.settings, { sameDay: true }) >= Date.parse(latestStart) - Date.parse(sendAt));
  const earliestFinish = addOpeningMilliseconds(shopSchedule, latestStart, 2 * 3600000);
  assert.ok(Date.parse(committed.readyBy) >= Date.parse(earliestFinish),
    `${method}: committed ${manila(committed.readyBy)} is earlier than the earliest finish ${manila(earliestFinish)}`);
  assert.ok(Date.parse(committed.promiseBy) >= Date.parse(committed.readyBy));
  // Accepting and paying never rewrite the committed times.
  assert.deepEqual({ readyBy: order.readyBy, promiseBy: order.promiseBy }, committed);
  return { committed: manila(committed.readyBy), client: manila(committed.promiseBy), earliestFinish: manila(earliestFinish) };
}

for (const method of ["qr_under_limit", "qr_above_limit", "cash"]) {
  const copies = method === "qr_above_limit" ? 100 : 10;
  test(`${method}: Mon 10:00 at an all-day shop, the committed time covers accept, discussion, payment and review at their limits`, { skip }, async (t) => {
    const row = await committedAgainstLatestStart(t, { clock: "2026-12-07 10:00", shopSchedule: allDay(), copies, method });
    assert.deepEqual(row, { committed: "2026-12-07 12:30", client: "2026-12-07 14:30", earliestFinish: method === "qr_above_limit" ? "2026-12-07 12:13" : "2026-12-07 12:10" });
  });
  test(`${method}: Mon 12:00 at a shop open 12:00-14:01, the committed time is the next day, after the earliest finish`, { skip }, async (t) => {
    const row = await committedAgainstLatestStart(t, { clock: "2026-12-07 12:00", shopSchedule: CLOSING, copies, method });
    assert.deepEqual(row, { committed: "2026-12-08 12:29", client: "2026-12-08 14:29", earliestFinish: method === "qr_above_limit" ? "2026-12-08 12:12" : "2026-12-08 12:09" });
  });
}

for (const [acceptanceSeconds, expected] of [
  [3600, { committed: "2026-12-08 17:27", client: "2026-12-09 10:00", under: "2026-12-08 17:23", above: "2026-12-08 17:26" }],
  [1800, { committed: "2026-12-08 16:57", client: "2026-12-09 09:57", under: "2026-12-08 16:53", above: "2026-12-08 16:56" }],
]) {
  for (const method of ["qr_under_limit", "qr_above_limit", "cash"]) {
    test(`${method}: shops get ${acceptanceSeconds} s to accept; Mon 16:45 at a shop open 16:45-19:16, the committed time still covers every step at its limit`, { skip }, async (t) => {
      const row = await committedAgainstLatestStart(t, { clock: "2026-12-07 16:45", shopSchedule: EVENING, copies: method === "qr_above_limit" ? 100 : 10, method, acceptanceSeconds });
      assert.deepEqual(row, { committed: expected.committed, client: expected.client, earliestFinish: method === "qr_above_limit" ? expected.above : expected.under });
    });
  }
}
