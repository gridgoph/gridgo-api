import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { expressAcceptRate } from '../src/express-checkout-rules.js';
import { expressPaymentStarted, lowerPrice, lowerPriceStage } from '../src/express-price-discussion.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const higher = { printingMinor: 5001, reason: 'heavy_ink_or_photos', note: 'Full-page photos' };
const lower = printingMinor => ({ printingMinor, reason: 'other', note: 'Listing was too high' });

async function setup(t, { startAt = AT, basePriceMinor = 300, configure } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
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
  configure?.(store);
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => startAt });
  const draft = await call('/express/drafts', { acceptFirst: true, productType: 'documents', supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 },
    fulfillmentMode: 'pickup', files: [{ fileId: 'lower_art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
  const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
  assert.ok(placed.body.order, JSON.stringify(placed.body));
  await db.transaction(() => saveStore(db, store));
  const orderId = placed.body.order.id;
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(startAt));
  const post = (actor, action, body = {}) => api(actor, 'POST', `${path}/express/${action}`, body);
  const order = async () => (await loadStore(db)).orders.find(row => row.id === orderId);
  return { db, api, orderId, path, post, order };
}

const ok = (response, status = 200) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };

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
  const { db, api, path, post, orderId } = await setup(t);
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
  assert.equal(last.expressOrder.payBy, at(300), 'lowering does not move the Pay clock');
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
  ok(await post('client', 'pay', { method: 'qr_ph', reference: 'LOWER-1', proofFileId: 'lower_qr' }));
  const paid = await order();
  assert.equal(paid.payments.initial.amountMinor, paid.totalMinor);
  assert.equal(paid.state, 'payment_authorized');
  assert.equal((await post('supplier', 'price-offer', lower(600))).body.error, 'express_price_payment_started');
  assert.equal((await post('supplier', 'price-offer', higher)).body.error, 'express_price_discussion_closed');
  assert.equal((await order()).supplierSubtotalMinor, 1200);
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
  const late = await apiForTest(t, domainClockEnv(at(300)));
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
