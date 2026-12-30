import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { expressAcceptRate } from '../src/express-checkout-rules.js';
import { expressPaymentStarted, lowerPrice, lowerPriceStage } from '../src/express-price-discussion.js';
import { expireExpressPayments } from '../src/express-orders.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { issueVoucher } from '../src/vouchers.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { parityApiForTest } from './fixtures/read-parity.js';

const skip = !process.env.DATABASE_URL;
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const higher = { printingMinor: 5001, reason: 'heavy_ink_or_photos', note: 'Full-page photos' };
const lower = printingMinor => ({ printingMinor, reason: 'other', note: 'Listing was too high' });

async function setup(t, { startAt = AT, basePriceMinor = 300, configure = null, lowering = true, fileCount = 1, voucherMinor = 0, replacement = false } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  // A test that calls setup twice resets while the first API's boot lifecycle pass may still be loading
  // the whole store; PostgreSQL then picks one side as a deadlock victim. Only that reset is retried.
  for (let attempt = 1; ; attempt++) {
    try {
      await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
      break;
    } catch (error) {
      if (error?.code !== '40P01' || attempt >= 5) throw error;
    }
  }
  const store = fixture();
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) {
    Object.assign(item, { subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor });
  }
  store.supplierProfiles.find(row => row.userId === 'replacement').shop = { lat: 7.062, lng: 125.601, label: 'Second counter' };
  store.files.push({ fileId: 'lower_art', ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'client/lower.pdf',
    declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'draft.pdf', size: 100,
    createdAt: AT, detected: { pageCount: 12 }, artworkCheck: { status: 'passed' }, references: [] },
  { fileId: 'lower_qr', ownerId: 'client', purpose: 'payment_proof', state: 'ready', objectKey: 'client/lower-qr.jpg',
    declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', originalFilename: 'qr.jpg', size: 100, createdAt: AT, references: [] });
  const art = store.files.find(row => row.fileId === 'lower_art');
  for (const name of ['lower_art_2', 'lower_new']) {
    store.files.push({ ...structuredClone(art), fileId: name, objectKey: `client/${name}.pdf`, originalFilename: `${name}.pdf` });
  }
  if (lowering) store.settings.expressPriceLoweringEnabled = true;
  if (replacement) Object.assign(store.settings, { expressFileReplacementEnabled: true, expressFileReplacementScopedReadsEnabled: true,
    expressFileReplacementDirectUrlsDrainUntil: at(-1) });
  // Two members of the shop team without pricing rights.
  store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT },
    { shopId: 'supplier', userId: 'shopmanager', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  (store.shopTeamMemberSettings ||= []).push({ shopId: 'supplier', userId: 'shopmanager', manager: true, jobAlerts: true });
  store.users.push({ id: 'shopmanager', role: 'client', email: 'shopmanager@example.invalid', name: 'shopmanager',
    clerkUserId: 'clerk_shopmanager', createdAt: AT, accountType: 'individual' });
  store.userRoleMemberships.push({ userId: 'shopmanager', role: 'client', createdAt: AT });
  store.clientProfiles.push({ userId: 'shopmanager', clientKind: 'personal', updatedAt: AT });
  let voucherId = null;
  if (voucherMinor) {
    const campaign = { id: 'LOWERV', code: 'LOWERV', name: 'Lower voucher', mode: 'assigned', status: 'active', valueMinor: voucherMinor,
      totalLimit: 10, perAccountLimit: 1, validityDays: 7, createdAt: AT, updatedAt: AT };
    store.voucherCampaigns.push(campaign);
    voucherId = issueVoucher(store, campaign, 'client', { id, at: AT }).voucher.id;
  }
  configure?.(store);
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => startAt });
  const draft = await call('/express/drafts', { acceptFirst: true, productType: 'documents', supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 },
    fulfillmentMode: 'pickup', files: ['lower_art', 'lower_art_2'].slice(0, fileCount).map(print) });
  assert.ok(draft.body.cartId, JSON.stringify(draft.body));
  if (voucherId) {
    const chosen = await routeOrderMatch({ req: { method: 'POST' }, url: new URL(`/me/carts/${draft.body.cartId}/voucher`, 'http://test'), store,
      user: store.users.find(row => row.id === actors.client.id), readBody: async () => ({ voucherId }), id, now: () => startAt });
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  }
  const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
  assert.ok(placed.body.order, JSON.stringify(placed.body));
  await db.transaction(() => saveStore(db, store));
  const orderId = placed.body.order.id;
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(startAt), replacement ? { storageHandler(req, res) {
    if (req.method === 'HEAD') res.writeHead(200, { 'Content-Length': 100, ETag: '"fixture"', 'Content-Type': 'application/pdf' }).end();
    else res.writeHead(404).end();
  } } : {});
  const post = (actor, action, body = {}) => api(actor, 'POST', `${path}/express/${action}`, body);
  const order = async () => (await loadStore(db)).orders.find(row => row.id === orderId);
  return { db, api, orderId, path, post, order };
}

const print = fileId => ({ fileId, copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] });
const asShop = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } };

const ok = (response, status = 200) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };

/** Polls a stored row until a background sweep's outcome is persisted, then returns it. */
async function persisted(read, done, message, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const row = await read();
    if (done(row)) return row;
    if (Date.now() >= until) assert.fail(`${message}: still ${JSON.stringify(row?.state)} after ${timeoutMs} ms`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function money(order, store) {
  return { supplierSubtotalMinor: order.supplierSubtotalMinor, supplierPlatformPayoutMinor: order.supplierPlatformPayoutMinor,
    grossServiceFeeMinor: order.grossServiceFeeMinor, serviceFeeMinor: order.serviceFeeMinor, totalMinor: order.totalMinor,
    onlineDueMinor: order.onlineDueMinor, initialMinor: order.payments.initial.amountMinor,
    allocations: Object.fromEntries(order.paymentAllocations.map(row => [row.component, row.amountMinor])),
    milestones: order.payoutMilestones.reduce((sum, stage) => sum + stage.amountMinor, 0),
    jobs: store.orderJobs.filter(job => job.orderId === order.id).map(job => job.supplierSubtotalMinor),
    invoiceTotalMinor: store.orderInvoices.find(row => row.orderId === order.id).snapshot.totalMinor };
}

test('a lower price in the discussion applies at once and prices exactly like a listing at that price', { skip }, async t => {
  const { db, api, path, post, orderId } = await setup(t, { configure(store) {
    store.settings.shopMoney = { ...store.settings.shopMoney, launchedAt: AT };
  } });
  ok(await post('supplier', 'price-discussion'));
  for (const printingMinor of [0, -100, 12.5, '2400']) {
    assert.equal((await post('supplier', 'price-offer', lower(printingMinor))).body.error, 'invalid_express_price_offer', String(printingMinor));
  }
  assert.equal((await post('supplier', 'price-offer', { ...lower(2400), reason: 'cheaper' })).body.error, 'invalid_express_price_offer');
  assert.equal((await post('replacement', 'price-offer', lower(2400))).status, 403);
  assert.equal((await post('client', 'price-offer', lower(2400))).status, 403);
  assert.equal((await post('rider', 'price-offer', lower(2400))).status, 403);

  const body = ok(await post('supplier', 'price-offer', { printingMinor: 2400 }));
  assert.equal(body.state, 'awaiting_initial_payment');
  assert.equal(body.expressOrder.priceDiscussion.status, 'lowered');
  assert.equal((await api('supplier', 'GET', path)).body.order.shopLaunchBonus.amountMinor, 480);
  assert.equal(body.expressOrder.priceDiscussion.offer, null);
  assert.equal(body.expressOrder.payBy, at(300));
  const [change] = body.expressOrder.priceChanges;
  assert.deepEqual({ ...change, id: undefined }, { id: undefined, at: AT, direction: 'lowered', oldPrintingMinor: 3600, newPrintingMinor: 2400,
    perUnitMinor: 200, gridgoFeeMinor: change.gridgoFeeMinor, extrasMinor: 0, oldTotalMinor: 4350, newTotalMinor: change.newTotalMinor,
    reason: null, note: null, changedBy: { role: 'supplier', firstName: change.changedBy.firstName, shop: change.changedBy.shop }, approvedBy: null });

  const client = (await api('client', 'GET', path)).body.order;
  assert.equal(client.expressOrder.priceChanges[0].changedBy.userId, undefined);
  assert.equal(client.expressOrder.payment.options.amountMinor, change.newTotalMinor);
  const chat = (await api('client', 'GET', `${path}/client-shop-chat`)).body.messages;
  assert.deepEqual(chat.map(row => row.systemEvent), ['price_discussion_started', 'price_lowered', 'accepted']);
  assert.equal(chat[1].priceChange.id, change.id);
  assert.equal(chat[1].priceChange.newTotalMinor, change.newTotalMinor);
  const staff = (await api('ops', 'GET', path)).body.order;
  assert.equal(staff.expressOrder.priceChanges[0].changedBy.userId, 'supplier');
  assert.ok(staff.timeline.some(row => /lowered the printing price from PHP 36\.00 to PHP 24\.00/.test(row.note)));
  const { invoice } = (await api('client', 'GET', `${path}/invoice`)).body;
  assert.equal(invoice.totalMinor, change.newTotalMinor);
  assert.deepEqual({ ...invoice.priceAdjustment, offerId: undefined, product: undefined },
    { source: 'shop_lowered', offerId: undefined, product: undefined, oldPrintingMinor: 3600, newPrintingMinor: 2400, increaseMinor: -1200 });
  for (const role of ['ops', 'admin']) {
    const list = ok(await api(role, 'GET', '/ops/express/price-changes'));
    assert.deepEqual(list.priceChanges.map(row => [row.result, row.listedPrintingMinor, row.newPrintingMinor, row.chat.messageId]),
      [['lowered', 3600, 2400, change.id]]);
  }

  const store = await loadStore(db);
  const lowered = store.orders.find(row => row.id === orderId);
  assert.equal(lowered.shopAcceptance.acceptedBy, 'supplier');
  assert.ok(store.auditLog.some(row => row.action === 'express.price_lowered' && row.actorId === 'supplier'
    && row.detail.oldPrintingMinor === 3600 && row.detail.newPrintingMinor === 2400));
  assert.ok(store.notifications.some(row => row.userId === 'client' && row.type === 'express_price_lowered'));
  assert.ok(store.notifications.some(row => row.userId === 'ops' && row.type === 'express_price_lowered'));
  assert.equal(expressAcceptRate(store, 'supplier', at(600)).offered, 0);
  const actual = money(lowered, store);

  // The same order listed at PHP 2.00 a page: every amount must match the lowered order.
  const listed = await setup(t, { basePriceMinor: 200 });
  ok(await listed.post('supplier', 'accept'));
  const listedStore = await loadStore(listed.db);
  assert.deepEqual(actual, money(listedStore.orders[0], listedStore));
  assert.equal(change.gridgoFeeMinor, listedStore.orders[0].grossServiceFeeMinor);
  assert.equal(change.newTotalMinor, listedStore.orders[0].totalMinor);
});

test('lower prices repeat in the Pay window without using the one higher card', { skip }, async t => {
  const { db, api, path, post, order } = await setup(t);
  ok(await post('supplier', 'price-discussion'));
  ok(await post('supplier', 'price-offer', lower(3000)));
  ok(await post('supplier', 'price-offer', lower(2400)));
  const last = ok(await post('supplier', 'price-offer', lower(1200)));
  assert.equal(last.state, 'awaiting_initial_payment');
  // Each Pay-window lower price restarts the window from its own time; here the clock stands still.
  assert.equal(last.expressOrder.payBy, at(300));
  assert.deepEqual(last.expressOrder.priceChanges.map(row => [row.previousPayBy ?? null, row.payBy ?? null]),
    [[null, null], [at(300), at(300)], [at(300), at(300)]]);
  assert.deepEqual(last.expressOrder.priceChanges.map(row => [row.oldPrintingMinor, row.newPrintingMinor]), [[3600, 3000], [3000, 2400], [2400, 1200]]);
  // The same or a higher price is a card, and cards need an open discussion.
  assert.equal((await post('supplier', 'price-offer', lower(1200))).body.error, 'express_price_discussion_closed');
  assert.equal((await post('supplier', 'price-offer', higher)).body.error, 'express_price_discussion_closed');
  const store = await loadStore(db);
  const current = store.orders[0];
  assert.equal(current.expressOrder.priceDiscussion.offer, undefined);
  assert.equal(current.supplierSubtotalMinor, 1200);
  assert.equal(current.expressOrder.paymentOptions.amountMinor, current.totalMinor);
  const chat = (await api('supplier', 'GET', `${path}/client-shop-chat`)).body.messages;
  assert.equal(chat.filter(row => row.systemEvent === 'price_lowered').length, 3);
  // Payment at the latest price locks it in both directions.
  ok(await post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-1', proofFileId: 'lower_qr', expectedAmountMinor: current.totalMinor }));
  const paid = await order();
  assert.equal(paid.payments.initial.amountMinor, paid.totalMinor);
  assert.equal(paid.state, 'payment_authorized');
  assert.equal((await post('supplier', 'price-offer', lower(600))).body.error, 'express_price_payment_started');
  assert.equal((await post('supplier', 'price-offer', higher)).body.error, 'express_price_discussion_closed');
  assert.equal((await order()).supplierSubtotalMinor, 1200);
});

test('a lower price in the Pay window restarts the full Pay window from the lowering', { skip }, async t => {
  const { db, api, path, order, orderId } = await setup(t);
  ok(await api('supplier', 'POST', `${path}/express/accept`));
  assert.equal((await order()).expressOrder.payBy, at(300));
  const later = await apiForTest(t, domainClockEnv(at(240)));
  const lowered = ok(await later('supplier', 'POST', `${path}/express/price-offer`, lower(2400)));
  assert.equal(lowered.state, 'awaiting_initial_payment');
  assert.equal(lowered.expressOrder.payBy, at(540), 'five minutes from the lowering, not from the accept');
  const [change] = lowered.expressOrder.priceChanges;
  assert.equal(change.previousPayBy, at(300));
  assert.equal(change.payBy, at(540));
  // Both apps read the deadline from the order: the client also from its Pay options.
  const client = (await later('client', 'GET', path)).body.order;
  assert.equal(client.expressOrder.payBy, at(540));
  assert.equal(client.expressOrder.payment.options.payBy, at(540));
  assert.equal(client.expressOrder.payment.options.amountMinor, change.newTotalMinor);
  assert.equal((await later('supplier', 'GET', path)).body.order.expressOrder.payBy, at(540));
  const store = await loadStore(db);
  const stored = store.orders.find(row => row.id === orderId);
  assert.equal(stored.expressOrder.paymentOptions.payBy, at(540));
  assert.ok(stored.timeline.some(row => row.at === at(240) && /Pay window restarted/.test(row.note)));
  const audit = store.auditLog.find(row => row.action === 'express.price_lowered');
  assert.deepEqual([audit.detail.stage, audit.detail.previousPayBy, audit.detail.payBy], ['payment', at(300), at(540)]);
  assert.ok(store.notifications.some(row => row.userId === 'client' && row.type === 'express_price_lowered' && /Pay by /.test(row.body)));
  // A second lower price restarts it again.
  const again = await apiForTest(t, domainClockEnv(at(420)));
  const second = ok(await again('supplier', 'POST', `${path}/express/price-offer`, lower(1200)));
  assert.equal(second.expressOrder.payBy, at(720));
  assert.deepEqual(second.expressOrder.priceChanges.map(row => [row.previousPayBy, row.payBy]), [[at(300), at(540)], [at(540), at(720)]]);
});

test('a receipt after the old Pay deadline but inside the restarted one is accepted', { skip }, async t => {
  const { api, path, order } = await setup(t);
  ok(await api('supplier', 'POST', `${path}/express/accept`));
  const later = await apiForTest(t, domainClockEnv(at(240)));
  const lowered = ok(await later('supplier', 'POST', `${path}/express/price-offer`, lower(2400)));
  // This API's boot lifecycle pass is the real expiry sweep, at a time past the old deadline.
  const late = await apiForTest(t, domainClockEnv(at(360)));
  const sent = ok(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'LOWER-RESTART',
    proofFileId: 'lower_qr', expectedAmountMinor: lowered.expressOrder.priceChanges[0].newTotalMinor }));
  assert.equal(sent.state, 'payment_authorized');
  const paid = await order();
  assert.equal(paid.state, 'payment_authorized');
  assert.equal(paid.payments.initial.status, 'pending_confirmation');
  assert.equal(paid.payments.initial.amountMinor, paid.totalMinor);
});

test('the expiry sweep uses the restarted Pay deadline', { skip }, async t => {
  const { api, path, order, orderId } = await setup(t);
  ok(await api('supplier', 'POST', `${path}/express/accept`));
  const later = await apiForTest(t, domainClockEnv(at(240)));
  ok(await later('supplier', 'POST', `${path}/express/price-offer`, lower(2400)));
  const current = await order();
  const check = structuredClone({ orders: [current], orderJobs: [] });
  assert.equal(expireExpressPayments(check, { at: at(400), id }), false, 'past the old deadline, inside the new one');
  assert.equal(check.orders[0].state, 'awaiting_initial_payment');
  assert.equal(expireExpressPayments(check, { at: at(540), id }), true);
  assert.equal(check.orders[0].state, 'cancelled');
  // The real sweep at the new deadline closes it.
  await apiForTest(t, domainClockEnv(at(541)));
  const closed = await persisted(order, row => row.state === 'cancelled', 'the real expiry sweep closed the restarted window');
  assert.equal(closed.id, orderId);
  assert.equal(closed.expressOrder.repickRequired, true);
});

test('without a lower price the Pay window keeps its deadline', { skip }, async t => {
  const plain = await setup(t);
  ok(await plain.api('supplier', 'POST', `${plain.path}/express/accept`));
  const later = await apiForTest(t, domainClockEnv(at(240)));
  assert.equal((await later('client', 'GET', plain.path)).body.order.expressOrder.payBy, at(300));
  assert.equal((await plain.order()).expressOrder.payBy, at(300));
});

test('with the lowering switch off a lower price in the Pay window changes nothing', { skip }, async t => {
  const off = await setup(t, { lowering: false });
  ok(await off.api('supplier', 'POST', `${off.path}/express/accept`));
  const offLater = await apiForTest(t, domainClockEnv(at(240)));
  const refused = await offLater('supplier', 'POST', `${off.path}/express/price-offer`, lower(2400));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  const current = await off.order();
  assert.equal(current.expressOrder.payBy, at(300));
  assert.equal(current.supplierSubtotalMinor, 3600);
  assert.equal(current.expressOrder.priceChanges, undefined);
});

test('a lower price supersedes a pending higher card; an agreed higher price can still be lowered', { skip }, async t => {
  const first = await setup(t);
  ok(await first.post('supplier', 'price-discussion'));
  const card = ok(await first.post('supplier', 'price-offer', higher)).expressOrder.priceDiscussion.offer;
  assert.equal((await first.post('supplier', 'price-offer', { ...higher, printingMinor: 4000 })).body.error, 'express_price_offer_used');
  const lowered = ok(await first.post('supplier', 'price-offer', lower(3000)));
  assert.equal(lowered.expressOrder.priceDiscussion.status, 'lowered');
  assert.equal((await first.post('client', 'price-offer/respond', { offerId: card.id, decision: 'agree' })).body.error, 'express_price_discussion_closed');
  assert.equal((await first.order()).supplierSubtotalMinor, 3000);

  const second = await setup(t);
  ok(await second.post('supplier', 'price-discussion'));
  const offer = ok(await second.post('supplier', 'price-offer', higher)).expressOrder.priceDiscussion.offer;
  ok(await second.post('client', 'price-offer/respond', { offerId: offer.id, decision: 'agree' }));
  // Compared against the price in force (the agreed 50.01), not the listed 36.00.
  const after = ok(await second.post('supplier', 'price-offer', lower(4000)));
  assert.equal(after.expressOrder.priceDiscussion.status, 'agreed');
  assert.deepEqual(after.expressOrder.priceChanges.map(row => [row.direction, row.oldPrintingMinor, row.newPrintingMinor, row.approvedBy?.role ?? null]),
    [['raised', 3600, 5001, 'client'], ['lowered', 5001, 4000, null]]);
  const store = await loadStore(second.db);
  assert.equal(store.orderInvoices[0].snapshot.priceAdjustment.newPrintingMinor, 4000);
  assert.equal(store.orderInvoices[0].snapshot.priceAdjustment.oldPrintingMinor, 3600);
  assert.equal(store.orders[0].payments.initial.amountMinor, store.orders[0].totalMinor);
  const list = ok(await second.api('ops', 'GET', '/ops/express/price-changes'));
  assert.deepEqual(list.priceChanges.map(row => row.result).sort(), ['agreed', 'lowered']);
});

test('agreed extras stay separate and fixed while the printing price is lowered twice', { skip }, async t => {
  const { db, api, post, path } = await setup(t);
  const reply = await api('client', 'POST', `${path}/client-shop-chat/messages`, { body: 'Please add the agreed binding.' });
  assert.equal(reply.status, 201);
  ok(await api('supplier', 'PATCH', `${path}/express/extras`, { expectedVersion: 0,
    items: [{ label: 'Binding', quantity: 2, unitPriceMinor: 200, agreedMessageId: reply.body.message.id }] }));
  ok(await post('supplier', 'price-discussion'));
  const first = ok(await post('supplier', 'price-offer', lower(3000)));
  assert.equal(first.expressOrder.priceChanges[0].extrasMinor, 400);
  let { money: shown } = (await api('client', 'GET', path)).body.order.expressOrder;
  assert.equal(shown.printingMinor, 3000);
  assert.equal(shown.extrasMinor, 400);
  ok(await post('supplier', 'price-offer', lower(2400)));
  ({ money: shown } = (await api('client', 'GET', path)).body.order.expressOrder);
  assert.equal(shown.printingMinor, 2400);
  assert.equal(shown.extrasMinor, 400);
  const { orders, orderInvoices } = await loadStore(db);
  assert.equal(orders[0].supplierPlatformPayoutMinor, 2800);
  assert.equal(orders[0].expressOrder.shopExtras.appliedAt, first.expressOrder.priceChanges[0].at);
  assert.equal(orderInvoices[0].snapshot.shopExtras.items[0].amountMinor, 400);
  assert.equal(orderInvoices[0].snapshot.totalMinor, orders[0].totalMinor);
  assert.equal(orders[0].payments.initial.amountMinor, orders[0].totalMinor);
});

test('a lower price is refused outside an open discussion or Pay window', { skip }, async t => {
  const { post, path } = await setup(t);
  assert.equal((await post('supplier', 'price-offer', lower(2400))).body.error, 'express_price_discussion_closed');
  ok(await post('supplier', 'price-discussion'));
  // This API only answers: its sweeps would end the discussion for everyone at its later time.
  const late = await parityApiForTest(t, false, Date.parse(at(300)), { stableFixture: true,
    transforms: [['src/server.js', 'setInterval(sweepExpressAcceptFirst, 1000)', 'setInterval(() => {}, 3600000)']] });
  assert.equal((await late('supplier', 'POST', `${path}/express/price-offer`, lower(2400))).body.error, 'express_price_discussion_expired');
  ok(await post('supplier', 'price-offer', lower(2400)));
  const expired = await apiForTest(t, domainClockEnv(at(301)));
  // The boot sweep may already have closed the expired Pay window; either way nothing changes.
  assert.ok(['express_payment_expired', 'express_price_discussion_closed']
    .includes((await expired('supplier', 'POST', `${path}/express/price-offer`, lower(1200))).body.error));
});

test('payment started locks the price for QR review and cash at pickup', { skip }, async t => {
  const review = await setup(t);
  ok(await review.post('supplier', 'price-discussion'));
  const offer = ok(await review.post('supplier', 'price-offer', { ...higher, printingMinor: 32000 })).expressOrder.priceDiscussion.offer;
  ok(await review.post('client', 'price-offer/respond', { offerId: offer.id, decision: 'agree' }));
  ok(await review.post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-REVIEW', proofFileId: 'lower_qr' }));
  assert.equal((await review.order()).state, 'initial_payment_review');
  assert.equal((await review.post('supplier', 'price-offer', lower(2400))).body.error, 'express_price_payment_started');

  const cash = await setup(t, { configure: store => {
    store.settings.cash = { enabled: true };
    (store.shopMoneyEvents ||= []).push({ id: 'policy_lower', key: 'policy:supplier:1', kind: 'policy', supplierId: 'supplier', at: AT, data: { counterCashEnabled: true, version: 1 } });
    store.users.find(row => row.id === 'client').accountType = 'individual';
  } });
  ok(await cash.post('supplier', 'accept'));
  const chosen = await cash.post('client', 'pay', { method: 'cash_at_pickup' });
  if (chosen.status === 200) {
    const current = await cash.order();
    assert.equal(current.payments.initial.status, 'not_submitted', 'cash leaves the installment unsubmitted');
    assert.equal((await cash.post('supplier', 'price-offer', lower(2400))).body.error, 'express_price_payment_started');
  } else {
    t.diagnostic(`cash at pickup unavailable in this fixture: ${JSON.stringify(chosen.body)}`);
    assert.equal(chosen.body.error, 'express_cash_unavailable');
  }
});

test('the database refuses a lower price on an order whose payment has started', { skip }, async t => {
  const { db, post, orderId } = await setup(t);
  ok(await post('supplier', 'accept'));
  ok(await post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-DB', proofFileId: 'lower_qr' }));
  await assert.rejects(db.transaction(async () => {
    const store = await loadStore(db);
    const order = store.orders.find(row => row.id === orderId);
    order.expressOrder.priceChanges = [{ id: '00000000-0000-4000-8000-000000000000', direction: 'lowered', oldPrintingMinor: 3600, newPrintingMinor: 2400 }];
    await saveStore(db, store);
  }), /Express price history is append-only/);
  // A well-formed lower price built past the application gate is still refused by the database.
  await assert.rejects(db.transaction(async () => {
    const store = await loadStore(db);
    const order = store.orders.find(row => row.id === orderId);
    order.state = 'awaiting_initial_payment';
    delete order.expressOrder.paymentRelease;
    Object.assign(order.payments.initial, { status: 'not_submitted', submittedAt: null });
    await lowerPrice(db, store, order, store.users.find(row => row.id === 'supplier'), lower(2400), { at: at(30), id }, {});
    assert.equal(order.supplierSubtotalMinor, 2400);
    await saveStore(db, store);
  }), /Express price history is append-only/);
  const stored = (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal(stored.supplierSubtotalMinor, 3600);
  assert.equal(stored.state, 'payment_authorized');
});

test('races serialize: two lowers, lower against Agree, lower against payment', { skip }, async t => {
  const two = await setup(t);
  ok(await two.post('supplier', 'price-discussion'));
  const results = await Promise.all([two.post('supplier', 'price-offer', lower(3000)), two.post('supplier', 'price-offer', lower(2400))]);
  assert.ok(results.some(row => row.status === 200));
  for (const row of results) assert.ok(row.status === 200 || row.body.error === 'express_price_discussion_closed', JSON.stringify(row.body));
  let current = await two.order();
  let previous = 3600;
  for (const change of current.expressOrder.priceChanges) {
    assert.equal(change.oldPrintingMinor, previous);
    previous = change.newPrintingMinor;
  }
  assert.equal(current.supplierSubtotalMinor, previous);
  assert.equal(current.payments.initial.amountMinor, current.totalMinor);

  const agree = await setup(t);
  ok(await agree.post('supplier', 'price-discussion'));
  const card = ok(await agree.post('supplier', 'price-offer', higher)).expressOrder.priceDiscussion.offer;
  const [lowerResult, agreeResult] = await Promise.all([agree.post('supplier', 'price-offer', lower(3000)),
    agree.post('client', 'price-offer/respond', { offerId: card.id, decision: 'agree' })]);
  assert.equal(lowerResult.status, 200, JSON.stringify(lowerResult.body));
  current = await agree.order();
  // Whichever commits first, the newer lower price is the one in force.
  assert.equal(current.supplierSubtotalMinor, 3000);
  assert.equal(current.expressOrder.priceDiscussion.status, agreeResult.status === 200 ? 'agreed' : 'lowered');
  if (agreeResult.status !== 200) assert.equal(agreeResult.body.error, 'express_price_discussion_closed');

  const pay = await setup(t);
  ok(await pay.post('supplier', 'accept'));
  const [lowered, paid] = await Promise.all([pay.post('supplier', 'price-offer', lower(2400)),
    pay.post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-RACE', proofFileId: 'lower_qr' })]);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  current = await pay.order();
  assert.equal(current.payments.initial.amountMinor, current.totalMinor);
  if (lowered.status === 200) assert.equal(current.supplierSubtotalMinor, 2400);
  else {
    assert.equal(lowered.body.error, 'express_price_payment_started');
    assert.equal(current.supplierSubtotalMinor, 3600);
  }
});

test('the rollout switch is off by default: a lower price takes the card path exactly as before', { skip }, async t => {
  const { api, post, order } = await setup(t, { lowering: false });
  const settings = ok(await api('ops', 'GET', '/settings'));
  assert.equal((settings.settings ?? settings).expressPriceLoweringEnabled, false);
  ok(await post('supplier', 'price-discussion'));
  const refused = await post('supplier', 'price-offer', lower(2400));
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'express_price_must_increase');
  const current = await order();
  assert.equal(current.supplierSubtotalMinor, 3600);
  assert.equal(current.expressOrder.priceChanges, undefined);
  ok(await post('supplier', 'price-offer', higher));

  const version = (settings.settings ?? settings).version ?? settings.version;
  assert.equal((await api('ops', 'PATCH', '/settings', { expectedVersion: version, reason: 'Turn on lowering', expressPriceLoweringEnabled: true })).status, 403);
  assert.equal((await api('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Bad value', expressPriceLoweringEnabled: 'yes' })).status, 400);
  const changed = ok(await api('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Shop, client and dashboard builds are out', expressPriceLoweringEnabled: true }));
  assert.equal((changed.settings ?? changed).expressPriceLoweringEnabled, true);
});

test('Owner only: shop Staff and Managers cannot lower the price and never see the price history', { skip }, async t => {
  const { api, path, post } = await setup(t);
  ok(await post('supplier', 'price-discussion'));
  for (const member of ['other', 'shopmanager']) {
    const refused = await api(member, 'POST', `${path}/express/price-offer`, lower(2400), asShop);
    assert.equal(refused.status, 403, `${member}: ${JSON.stringify(refused.body)}`);
  }
  ok(await post('supplier', 'price-offer', lower(2400)));
  for (const member of ['other', 'shopmanager']) {
    const read = ok(await api(member, 'GET', path, null, asShop)).order;
    assert.equal(read.expressOrder.priceChanges, undefined, member);
    assert.equal(read.expressOrder.priceDiscussion?.priceChanges, undefined, member);
    const discussion = ok(await api(member, 'GET', `${path}/express/price-discussion`, null, asShop));
    assert.equal(discussion.priceDiscussion.priceChanges, undefined, member);
    const chat = ok(await api(member, 'GET', `${path}/client-shop-chat`, null, asShop)).messages;
    const line = chat.find(row => row.systemEvent === 'price_lowered');
    assert.ok(line, member);
    assert.equal(line.priceChange, undefined, member);
  }
  assert.ok(ok(await api('supplier', 'GET', path)).order.expressOrder.priceChanges.length);
});

test('starting to pay locks the price; a receipt for another amount goes to manual review', { skip }, async t => {
  const started = await setup(t);
  ok(await started.post('supplier', 'accept'));
  const amount = (await started.order()).payments.initial.amountMinor;
  assert.equal((await started.post('supplier', 'pay/start')).status, 403);
  const first = ok(await started.post('client', 'pay/start'));
  assert.deepEqual(first.paymentStart, { at: AT, amountMinor: amount, expiresAt: at(300) });
  assert.deepEqual(ok(await started.post('client', 'pay/start')).paymentStart, first.paymentStart);
  assert.equal(first.expressOrder.payment.start.amountMinor, amount);
  assert.equal((await started.post('supplier', 'price-offer', lower(2400))).body.error, 'express_price_payment_started');
  ok(await started.post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-START', proofFileId: 'lower_qr', expectedAmountMinor: amount }));
  assert.equal((await started.order()).state, 'payment_authorized');

  const stale = await setup(t);
  ok(await stale.post('supplier', 'accept'));
  const shown = (await stale.order()).payments.initial.amountMinor;
  ok(await stale.post('supplier', 'price-offer', lower(2400)));
  assert.equal((await stale.post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-BAD', proofFileId: 'lower_qr', expectedAmountMinor: -1 })).body.error,
    'invalid_express_payment_amount');
  const sent = ok(await stale.post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-STALE', proofFileId: 'lower_qr', expectedAmountMinor: shown }));
  assert.equal(sent.state, 'initial_payment_review');
  const current = await stale.order();
  assert.equal(current.expressOrder.paymentRelease, undefined, 'never released to print');
  assert.deepEqual({ ...current.expressOrder.paymentReview, requestedAt: undefined, dueAt: undefined },
    { requestedAt: undefined, dueAt: undefined, reason: 'amount_mismatch', expectedAmountMinor: shown, payableAmountMinor: current.totalMinor });
  assert.equal(current.payments.initial.expectedAmountMinor, shown);
  assert.equal(current.payments.initial.status, 'pending_confirmation');
  assert.notEqual(shown, current.totalMinor);
  assert.equal((await stale.post('supplier', 'price-offer', lower(1200))).body.error, 'express_price_payment_started');
  assert.equal((await stale.api('supplier', 'POST', `${stale.path}/transition`, { state: 'production' })).status >= 400, true);
});

test('a receipt without the expected amount on a lowered order goes to Operations; unlowered orders release as before', { skip }, async t => {
  // An older client sends no expectedAmountMinor and may still show the price from before the lower.
  const old = await setup(t);
  ok(await old.post('supplier', 'accept'));
  ok(await old.post('supplier', 'price-offer', lower(2400)));
  const sent = ok(await old.post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-OLD', proofFileId: 'lower_qr' }));
  assert.equal(sent.state, 'initial_payment_review');
  assert.equal(sent.expressOrder.payment.review.reason, 'lowered_price_unconfirmed');
  const held = await old.order();
  assert.equal(held.expressOrder.paymentRelease, undefined, 'never released to print');
  assert.deepEqual({ ...held.expressOrder.paymentReview, requestedAt: undefined, dueAt: undefined },
    { requestedAt: undefined, dueAt: undefined, reason: 'lowered_price_unconfirmed', expectedAmountMinor: null, payableAmountMinor: held.totalMinor });
  assert.ok(held.expressOrder.receiptReviewRequired, 'a replacement receipt is checked too');
  assert.equal(held.payments.initial.status, 'pending_confirmation');
  assert.equal('expectedAmountMinor' in held.payments.initial, false);
  assert.ok(held.payments.initial.amountMinor <= 30_000, 'under the instant limit: only the lower holds it');
  assert.equal((await old.api('supplier', 'POST', `${old.path}/transition`, { state: 'production' })).status >= 400, true);

  // The same lowered order with the amount the client showed releases at once, as today.
  const confirmed = await setup(t);
  ok(await confirmed.post('supplier', 'accept'));
  ok(await confirmed.post('supplier', 'price-offer', lower(2400)));
  const payable = (await confirmed.order()).payments.initial.amountMinor;
  assert.equal(ok(await confirmed.post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-NEW', proofFileId: 'lower_qr', expectedAmountMinor: payable })).state,
    'payment_authorized');
  assert.equal((await confirmed.order()).expressOrder.paymentRelease.kind, 'receipt_under_limit');

  // An order never lowered: an older client's receipt releases at once, exactly as before.
  const plain = await setup(t);
  ok(await plain.post('supplier', 'accept'));
  assert.equal(ok(await plain.post('client', 'pay', { method: 'qr_ph', reference: 'PLAIN-OLD', proofFileId: 'lower_qr' })).state, 'payment_authorized');
  const released = await plain.order();
  assert.equal(released.expressOrder.paymentRelease.kind, 'receipt_under_limit');
  assert.equal(released.expressOrder.paymentReview, undefined);
});

test('an order with a voucher cannot be lowered below its reserved fee credit', { skip }, async t => {
  const { post, order } = await setup(t, { voucherMinor: 700 });
  const before = await order();
  assert.ok(before.voucherServiceFeeMinor > 0, JSON.stringify({ voucher: before.voucherServiceFeeMinor, discount: before.voucherDiscountMinor }));
  ok(await post('supplier', 'price-discussion'));
  const refused = await post('supplier', 'price-offer', lower(2400));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'express_price_lower_voucher');
  assert.equal(refused.body.message, 'This order uses a voucher, so its price cannot be lowered.');
  assert.equal((await order()).supplierSubtotalMinor, 3600);
});

test('the invoice lines reconcile with the lowered total and keep the listed amounts', { skip }, async t => {
  const { api, path, post, db } = await setup(t, { fileCount: 2 });
  ok(await post('supplier', 'price-discussion'));
  ok(await post('supplier', 'price-offer', lower(5001)));
  const { invoice } = ok(await api('client', 'GET', `${path}/invoice`));
  assert.deepEqual(invoice.lines.map(line => line.clientUnitPriceMinor), [208, 208]);
  assert.equal(invoice.lines.reduce((sum, line) => sum + line.clientAmountMinor, 0), invoice.totalMinor);
  for (const line of invoice.lines) assert.equal(line.listedAmountMinor, undefined, 'supplier amounts stay hidden from the client');
  const staff = ok(await api('ops', 'GET', `${path}/invoice`)).invoice;
  assert.equal(staff.lines.reduce((sum, line) => sum + line.clientAmountMinor, 0), staff.totalMinor);
  // The stored receipt keeps the original line snapshots.
  const { snapshot } = (await loadStore(db)).orderInvoices[0];
  assert.deepEqual(snapshot.lines.map(line => [line.unitPriceMinor, line.amountMinor]), [[300, 3600], [300, 3600]]);
  assert.equal(snapshot.totalMinor, invoice.totalMinor);
});

test('a paid replacement after a lower price keeps the untouched file at its lowered share', { skip }, async t => {
  const { api, path, post, db, orderId } = await setup(t, { fileCount: 2, replacement: true });
  ok(await post('supplier', 'price-discussion'));
  ok(await post('supplier', 'price-offer', lower(4800)));
  ok(await post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-REPLACE', proofFileId: 'lower_qr' }));
  ok(await api('ops', 'POST', `${path}/payments/initial/confirm`, {}));
  const paid = (await loadStore(db)).orders.find(row => row.id === orderId);
  const lineId = (await loadStore(db)).orderLineItems.filter(line => line.orderId === orderId)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))[0].id;
  const preview = ok(await post('client', 'file-replacement/preview', { lineItemId: lineId, file: print('lower_new') })).preview;
  // The new file is priced fresh (PHP 36.00); the untouched file keeps its PHP 24.00 share.
  assert.equal(preview.paidTotalMinor, paid.totalMinor);
  const fee = Math.max(500, Math.ceil((3600 + 2400) * 0.2 / 50) * 50);
  assert.equal(preview.quotedTotalMinor, 3600 + 2400 + fee);
  assert.equal(preview.differenceMinor, preview.quotedTotalMinor - paid.totalMinor);
});

test('the database requires an unsubmitted installment, no other amount and a change before the Pay deadline', { skip }, async t => {
  const expired = await setup(t);
  ok(await expired.post('supplier', 'accept'));
  await assert.rejects(expired.db.transaction(async () => {
    const store = await loadStore(expired.db);
    const order = store.orders.find(row => row.id === expired.orderId);
    await lowerPrice(expired.db, store, order, store.users.find(row => row.id === 'supplier'), lower(2400), { at: at(299), id }, {});
    order.expressOrder.priceChanges.at(-1).at = at(300);
    await saveStore(expired.db, store);
  }), /Express price history is append-only/);
  const unpaid = await setup(t);
  ok(await unpaid.post('supplier', 'accept'));
  await unpaid.db.transaction(async () => {
    const store = await loadStore(unpaid.db);
    const order = store.orders.find(row => row.id === unpaid.orderId);
    await lowerPrice(unpaid.db, store, order, store.users.find(row => row.id === 'supplier'), lower(2400), { at: at(30), id }, {});
    await saveStore(unpaid.db, store);
  });
  assert.equal((await unpaid.order()).supplierSubtotalMinor, 2400);
  await unpaid.db.query(`UPDATE order_payments SET data = data || '{"submittedAt":"2026-10-05T00:01:00.000Z"}' WHERE order_id=$1 AND code='initial'`, [unpaid.orderId]);
  await assert.rejects(unpaid.db.transaction(async () => {
    const store = await loadStore(unpaid.db);
    const order = store.orders.find(row => row.id === unpaid.orderId);
    delete order.payments.initial.submittedAt;
    await lowerPrice(unpaid.db, store, order, store.users.find(row => row.id === 'supplier'), lower(1200), { at: at(40), id }, {});
    await saveStore(unpaid.db, store);
  }), /append-only|price|money|immutable/i);
});

test('a raise agreed on the earlier build is recovered as history and keeps the listed baseline', { skip }, async t => {
  const { db, api, path, post, orderId } = await setup(t);
  ok(await post('supplier', 'price-discussion'));
  const card = ok(await post('supplier', 'price-offer', higher)).expressOrder.priceDiscussion.offer;
  ok(await post('client', 'price-offer/respond', { offerId: card.id, decision: 'agree' }));
  // The earlier build wrote no history row for the agreed raise.
  await db.transaction(async () => {
    await db.query('SET LOCAL session_replication_role = replica');
    await db.query(`UPDATE orders SET data = data #- '{expressOrder,priceChanges}' WHERE id=$1`, [orderId]);
  });
  assert.equal((await loadStore(db)).orders[0].expressOrder.priceChanges, undefined);
  const lowered = ok(await post('supplier', 'price-offer', lower(4000)));
  assert.deepEqual(lowered.expressOrder.priceChanges.map(row => [row.direction, row.oldPrintingMinor, row.newPrintingMinor, row.recovered ?? false]),
    [['raised', 3600, 5001, true], ['lowered', 5001, 4000, false]]);
  const { invoice } = ok(await api('client', 'GET', `${path}/invoice`));
  assert.equal(invoice.priceAdjustment.oldPrintingMinor, 3600);
  assert.equal(invoice.priceAdjustment.increaseMinor, 400);
});

test('a started payment blocks an unpaid file replacement and a shop cancel; orders without it behave as before', { skip }, async t => {
  const started = await setup(t, { replacement: true });
  ok(await started.post('supplier', 'accept'));
  ok(await started.post('client', 'pay/start'));
  const lineId = (await loadStore(started.db)).orderLineItems.find(line => line.orderId === started.orderId).id;
  for (const action of ['file-replacement/preview', 'file-replacement']) {
    const refused = await started.post('client', action, { lineItemId: lineId, file: print('lower_new') });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'express_payment_in_progress');
  }
  for (const action of ['shop-cancel', 'decline']) {
    const refused = await started.api('supplier', 'POST', `${started.path}/${action}`, { reason: 'Printer jammed' });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, action === 'decline' ? 'decline_not_available' : 'express_payment_in_progress');
  }
  const kept = await started.order();
  assert.equal(kept.state, 'awaiting_initial_payment');
  assert.equal(kept.expressOrder.paymentStart.amountMinor, kept.totalMinor);

  const plain = await setup(t, { replacement: true });
  ok(await plain.post('supplier', 'accept'));
  const plainLine = (await loadStore(plain.db)).orderLineItems.find(line => line.orderId === plain.orderId).id;
  assert.notEqual((await plain.post('client', 'file-replacement/preview', { lineItemId: plainLine, file: print('lower_new') })).body.error,
    'express_payment_in_progress');
  const cancelled = await plain.api('supplier', 'POST', `${plain.path}/shop-cancel`, { reason: 'Printer jammed' });
  assert.notEqual(cancelled.body.error, 'express_payment_in_progress');
});

for (const close of ['expired', 'cancelled']) test(`a receipt for a started payment after the order ${close} is kept for manual review, never settled`, { skip }, async t => {
  {
    const { api, path, post, order, db } = await setup(t);
    ok(await post('supplier', 'accept'));
    const { paymentStart } = ok(await post('client', 'pay/start'));
    let submit = post;
    if (close === 'cancelled') ok(await post('client', 'cancel'));
    else {
      const late = await apiForTest(t, domainClockEnv(at(301)));
      submit = (actor, action, body) => late(actor, 'POST', `${path}/express/${action}`, body);
    }
    const sent = await submit('client', 'pay', { method: 'qr_ph', reference: `LATE-${close}`, proofFileId: 'lower_qr', expectedAmountMinor: paymentStart.amountMinor });
    assert.equal(sent.status, 200, `${close}: ${JSON.stringify(sent.body)}`);
    // The late API's boot lifecycle pass is the real expiry sweep. It runs beside this request, so
    // the receipt may land before or after the cancellation; wait for the cancellation to persist.
    const current = close === 'expired' ? await persisted(order, row => row.state === 'cancelled', 'the real expiry sweep closed the attempt')
      : await order();
    assert.equal(current.expressOrder.lateReceipt.reason, close);
    // A follow-up cash request is refused; only a QR request replays the kept receipt.
    const cash = await submit('client', 'pay', { method: 'cash_at_pickup' });
    assert.equal(cash.status, 409, JSON.stringify(cash.body));
    assert.equal(cash.body.error, 'express_payment_not_due');
    const replay = await submit('client', 'pay', { method: 'qr_ph', reference: `LATE-${close}`, proofFileId: 'lower_qr', expectedAmountMinor: paymentStart.amountMinor });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.deepEqual((await order()).expressOrder.lateReceipt, current.expressOrder.lateReceipt);
    // A different receipt is refused while the kept one waits for Operations.
    const other = await submit('client', 'pay', { method: 'qr_ph', reference: `LATE-${close}-2`, proofFileId: 'lower_qr', expectedAmountMinor: paymentStart.amountMinor });
    assert.equal(other.status, 409, JSON.stringify(other.body));
    assert.equal(other.body.error, 'express_late_receipt_pending');
    assert.deepEqual((await order()).expressOrder.lateReceipt, current.expressOrder.lateReceipt);
    assert.deepEqual({ ...current.expressOrder.lateReceipt, at: undefined, reason: undefined }, { at: undefined, reason: undefined,
      reference: `LATE-${close}`, proofFileId: 'lower_qr', lockedAmountMinor: paymentStart.amountMinor, expectedAmountMinor: paymentStart.amountMinor,
      status: 'ops_review' });
    assert.notEqual(current.state, 'payment_authorized');
    assert.equal(current.expressOrder.paymentRelease, undefined);
    assert.notEqual(current.payments.initial.status, 'confirmed');
    const store = await loadStore(db);
    assert.ok(store.notifications.some(row => row.userId === 'ops' && row.type === 'express_late_payment_receipt' && row.orderId === current.id));
    assert.ok(store.auditLog.some(row => row.action === 'express.late_payment_receipt' && row.orderId === current.id));
    const read = ok(await api('ops', 'GET', path)).order.expressOrder.payment;
    assert.equal(read.lateReceipt.lockedAmountMinor, paymentStart.amountMinor);
  }
});

test('the whole chat response hides the price history from shop Staff and Managers', { skip }, async t => {
  const { api, path, post, order } = await setup(t);
  ok(await post('supplier', 'price-discussion'));
  ok(await post('supplier', 'price-offer', lower(2400)));
  const lowered = await order();
  for (const member of ['other', 'shopmanager']) {
    const text = JSON.stringify(ok(await api(member, 'GET', `${path}/client-shop-chat`, null, asShop)));
    assert.doesNotMatch(text, /priceChange/, member);
    assert.doesNotMatch(text, /newPrintingMinor|newTotalMinor/, member);
    for (const amount of [2400, lowered.totalMinor, lowered.grossServiceFeeMinor]) assert.doesNotMatch(text, new RegExp(`\\b${amount}\\b`), `${member} ${amount}`);
  }
  assert.match(JSON.stringify(ok(await api('supplier', 'GET', `${path}/client-shop-chat`))), /priceChanges/);
});

test('the database requires the change time and binds it to the chat evidence', { skip }, async t => {
  const { db, post, orderId, order } = await setup(t);
  ok(await post('supplier', 'accept'));
  for (const tamper of [entry => { delete entry.at; }, entry => { entry.at = at(10); }]) {
    await assert.rejects(db.transaction(async () => {
      const store = await loadStore(db);
      const current = store.orders.find(row => row.id === orderId);
      await lowerPrice(db, store, current, store.users.find(row => row.id === 'supplier'), lower(2400), { at: at(30), id }, {});
      tamper(current.expressOrder.priceChanges.at(-1));
      await saveStore(db, store);
    }), /Express price history is append-only/);
  }
  assert.equal((await order()).supplierSubtotalMinor, 3600);
});

test('the payment lock covers every method and excluded orders', () => {
  const base = () => ({ orderType: 'express', state: 'awaiting_initial_payment', shopAcceptance: { status: 'accepted' },
    expressOrder: { acceptFlow: 2, payBy: at(300) }, payments: { initial: { status: 'not_submitted', amountMinor: 4350 } }, payoutMilestones: [] });
  assert.equal(expressPaymentStarted(base()), false);
  assert.equal(lowerPriceStage(base(), at(10)), 'payment');
  const started = [
    order => { Object.assign(order.payments.initial, { method: 'cash', submittedAt: at(5) }); order.state = 'payment_authorized';
      order.expressOrder.paymentRelease = { method: 'cash_at_pickup' }; },
    order => { order.payments.initial.status = 'pending_confirmation'; order.state = 'payment_authorized'; },
    order => { order.payments.initial.status = 'pending_confirmation'; order.state = 'initial_payment_review'; order.expressOrder.paymentReview = {}; },
    order => { order.payments.initial.status = 'confirmed'; },
    order => { order.payments.initial.status = 'rejected'; },
    order => { order.payments.final_online = { status: 'not_submitted', amountMinor: 100 }; },
    order => { order.payoutMilestones = [{ status: 'released' }]; },
  ];
  for (const change of started) {
    const order = base();
    change(order);
    assert.equal(expressPaymentStarted(order), true);
    assert.throws(() => lowerPriceStage(order, at(10)), error => error.code === 'express_price_payment_started');
  }
  for (const change of [order => { order.basketId = 'basket'; }, order => { order.groupOrder = {}; }, order => { order.cash = {}; },
    order => { order.expressOrder.askPrice = true; }, order => { order.expressOrder.acceptFlow = 1; }]) {
    const order = base();
    change(order);
    assert.throws(() => lowerPriceStage(order, at(10)), error => error.code === 'express_price_lower_unavailable');
  }
  assert.throws(() => lowerPriceStage(base(), at(300)), error => error.code === 'express_payment_expired');
});
