import { defaultAddProductsServices } from '../src/add-products.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { acceptFirstWorkDue, sweepAcceptFirst } from '../src/express-accept-first.js';
import { expressAcceptRate } from '../src/express-checkout-rules.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const offer = { printingMinor: 5001, reason: 'heavy_ink_or_photos', note: 'Full-page photos' };

async function setup(t, { startAt = AT, productType = 'documents', paper = 'a4', basePriceMinor = 300, copies = 1, configure = null } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  const plans = productType === 'plans';
  for (const service of store.supplierServices) service.categoryCode = plans ? 'specialized_prototyping' : 'document_publication';
  for (const item of store.catalogItems) {
    Object.assign(item, { subcategoryCode: plans ? 'blueprint_cad_plotting' : 'document_printing', express: true,
      pricingUnit: plans ? 'per_unit' : 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor });
    if (plans || paper === 'a3') {
      const size = paper.toUpperCase();
      store.catalogOptionGroups.push({ id: `size_${item.id}`, catalogItemId: item.id, name: 'Size', kind: 'spec',
        required: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
      store.catalogOptions.push({ id: `paper_${item.id}`, optionGroupId: `size_${item.id}`, label: size,
        specBinding: { fieldCode: 'size', value: size }, active: true, priceModifierMinor: 0, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
    }
  }
  store.supplierProfiles.find(row => row.userId === 'replacement').shop = { lat: 7.062, lng: 125.601, label: 'Second counter' };
  store.files.push({ fileId: 'discussion_art', ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'client/discussion.pdf',
    declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'draft.pdf', size: 100,
    createdAt: AT, detected: { pageCount: 12 }, artworkCheck: { status: 'passed' }, references: [] });
  configure?.(store);
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => startAt });
  const draft = await call('/express/drafts', { acceptFirst: true, productType, supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
    files: [{ fileId: 'discussion_art', copies, colour: 'bw', paper, sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
  const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
  await db.transaction(() => saveStore(db, store));
  const orderId = placed.body.order.id;
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(startAt));
  return { db, api, orderId, path, post: (actor, action, body = {}) => api(actor, 'POST', `${path}/express/${action}`, body) };
}

test('setup yields to the shop during an open discussion and resumes when the client decides next', { skip }, async t => {
  const { db, api, post } = await setup(t, { configure: store => { store.settings.designPreview = { enabled: true }; } });
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('supplier',true)");
  const check = async (request, waiting) => {
    const result = await request('supplier', 'GET', '/me/shop-setup');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.setup.jobWaiting, waiting);
    assert.equal(result.body.setup.show, !waiting);
  };
  await check(api, true);
  assert.equal((await post('supplier', 'price-discussion')).status, 200);
  await check(api, true);
  assert.equal((await post('supplier', 'price-offer', offer)).status, 200);
  await check(api, false);
});

test('setup resumes at the exact deadline of an unanswered discussion', { skip }, async t => {
  const { db, post } = await setup(t, { configure: store => { store.settings.designPreview = { enabled: true }; } });
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('supplier',true)");
  const started = await post('supplier', 'price-discussion');
  assert.equal(started.status, 200);
  const due = await apiForTest(t, domainClockEnv(started.body.expressOrder.priceDiscussion.deadlineAt));
  const result = await due('supplier', 'GET', '/me/shop-setup');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.setup.jobWaiting, false);
  assert.equal(result.body.setup.show, true);
});

test('Agree commits a single higher-price card with the listed colour and price snapshots preserved', { skip }, async t => {
  const { db, api, orderId, path, post } = await setup(t);
  assert.equal((await api('client', 'GET', path)).body.order.expressOrder.acceptBy, at(60));
  assert.equal((await post('replacement', 'price-discussion')).status, 403);
  const started = await post('supplier', 'price-discussion');
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.expressOrder.acceptBy, null);
  assert.equal(started.body.expressOrder.priceDiscussion.deadlineAt, at(300));
  assert.equal((await post('supplier', 'price-discussion')).body.error, 'express_price_discussion_used');
  assert.equal((await post('supplier', 'accept')).body.error, 'express_price_discussion_active');
  assert.equal((await post('supplier', 'price-offer', { ...offer, printingMinor: 3600 })).body.error, 'express_price_must_increase');
  assert.equal((await post('supplier', 'price-offer', { ...offer, note: 'a'.repeat(101) })).body.error, 'invalid_express_price_offer');
  assert.equal((await post('supplier', 'price-offer', { ...offer, reason: 'missing' })).body.error, 'invalid_express_price_offer');

  const sent = await post('supplier', 'price-offer', offer);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal((await post('supplier', 'price-offer', offer)).body.error, 'express_price_offer_used');
  const { messages } = (await api('client', 'GET', `${path}/client-shop-chat`)).body;
  assert.deepEqual(messages.map(message => message.systemEvent), ['price_discussion_started', 'price_offer']);
  const card = messages[1].priceOffer;
  assert.equal(card.source, 'discussion');
  assert.deepEqual(card.product, { type: 'documents', code: 'documents', unit: 'page', unitCount: 12, requiresManualSelection: false });
  assert.deepEqual(card.oldPrice, { printingMinor: 3600, perUnitMinor: 300, gridgoFeeMinor: 750 });
  assert.deepEqual(card.newPrice, { printingMinor: 5001, perUnitMinor: 417, gridgoFeeMinor: 1049 });
  assert.equal(card.totalMinor, 6050);

  const agreed = await post('client', 'price-offer/respond', { offerId: card.id, decision: 'agree' });
  assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
  assert.equal(agreed.body.state, 'awaiting_initial_payment');
  assert.equal(agreed.body.expressOrder.payBy, at(300));
  assert.equal(agreed.body.expressOrder.payment.options.amountMinor, 6050);
  assert.equal((await post('client', 'price-offer/respond', { offerId: card.id, decision: 'agree' })).body.error, 'express_price_discussion_closed');

  const store = await loadStore(db);
  const order = store.orders.find(row => row.id === orderId);
  assert.equal(order.supplierSubtotalMinor, 5001);
  assert.equal(order.supplierPlatformPayoutMinor, 5001);
  assert.equal(order.payoutMilestones[0].amountMinor, 5001);
  assert.equal(order.payments.initial.status, 'not_submitted');
  assert.equal(order.payments.initial.amountMinor, 6050);
  assert.equal(store.orderLineItems[0].lineSubtotalMinor, 3600);
  assert.equal(store.orderInvoices[0].snapshot.totalMinor, 6050);
  assert.equal(store.orderInvoices[0].snapshot.priceAdjustment.increaseMinor, 1401);
  const { invoice } = (await api('client', 'GET', `${path}/invoice`)).body;
  assert.equal(invoice.totalMinor, 6050);
  assert.equal(invoice.priceAdjustment.increaseMinor, 1401);
  assert.ok(store.auditLog.some(row => row.action === 'express.price_agreed' && row.actorRole === 'client' && row.actorId === 'client'));
  assert.deepEqual(Object.fromEntries(order.paymentAllocations.map(row => [row.component, row.amountMinor])),
    { supplier_principal: 5001, service_fee: 1049 });
  await assert.rejects(db.query(`UPDATE orders SET data=jsonb_set(data,'{expressOrder,priceDiscussion,offer,note}','"changed"') WHERE id=$1`,
    [orderId]), /invalid Express price discussion transition/);
  assert.equal(expressAcceptRate(store, 'supplier', at(600)).offered, 0);
  assert.ok(store.notifications.some(row => row.userId === 'client' && row.type === 'express_price_discussion_started'));
  assert.ok(store.notifications.some(row => row.userId === 'supplier' && row.type === 'express_price_agreed'));

  for (const role of ['ops', 'admin']) {
    const list = await api(role, 'GET', '/ops/express/price-changes');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.priceChanges[0].result, 'agreed');
    assert.equal(list.body.priceChanges[0].chat.messageId, messages[1].id);
  }
  for (const role of ['client', 'supplier']) assert.equal((await api(role, 'GET', '/ops/express/price-changes')).status, 403);
});

async function send(post, prices = offer) {
  const started = await post('supplier', 'price-discussion');
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const sent = await post('supplier', 'price-offer', prices);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  return sent.body.expressOrder.priceDiscussion.offer.id;
}

async function tick(db, instant, expected) {
  const due = await acceptFirstWorkDue(db, instant);
  assert.equal(due, expected);
  if (!due) return;
  await db.transaction(async () => {
    const store = await loadStore(db);
    assert.equal(sweepAcceptFirst(store, { at: instant, id }), true);
    await saveStore(db, store);
  });
}

function assertUnpaid(order) {
  assert.equal(order.payments.initial.status, 'not_submitted');
  assert.ok(order.payoutMilestones.every(stage => stage.status === 'pending_pof'));
}

test('Disagree lets the client send to the next shop at the original price', { skip }, async t => {
  const { db, api, post, path, orderId } = await setup(t);
  const offerId = await send(post, { ...offer, note: 'Write to test@example.invalid' });
  const card = (await api('client', 'GET', `${path}/client-shop-chat`)).body.messages.at(-1).priceOffer;
  assert.doesNotMatch(card.note, /test@example\.invalid/);
  assert.equal((await post('other', 'price-offer/respond', { offerId, decision: 'disagree' })).status, 403);
  const choice = await post('client', 'price-offer/respond', { offerId, decision: 'disagree' });
  assert.equal(choice.status, 200, JSON.stringify(choice.body));
  assert.deepEqual(choice.body.expressOrder.reroute.options, ['same_price', 'find_shop', 'cancel']);
  assert.equal(choice.body.expressOrder.priceDiscussion.choiceDeadlineAt, at(60));
  assert.equal((await post('client', 'pay', { method: 'qr_ph' })).body.error, 'express_payment_not_due');
  const result = await post('client', 'reroute', { action: 'same_price' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.previousOrderId, orderId);
  assert.equal(result.body.expressOrder.currentSupplierId, 'replacement');
  assert.equal(result.body.expressOrder.request.shopInRound, 2);
  assert.equal(result.body.expressOrder.acceptBy, at(60));
  assert.equal(result.body.expressOrder.money.totalMinor, 4350);
  const store = await loadStore(db);
  store.orders.forEach(assertUnpaid);
  assert.equal(expressAcceptRate(store, 'supplier', at(20)).offered, 0);
  const shop = await api('supplier', 'GET', `${path}/express/price-discussion`);
  assert.equal(shop.body.priceDiscussion.destination, 'another_shop');
  assert.equal((await api('supplier', 'GET', path)).status, 403);
  assert.equal((await api('supplier', 'GET', `${path}/client-shop-chat`)).body.chat.status, 'read_only');
  const list = await api('ops', 'GET', '/ops/express/price-changes');
  assert.equal(list.body.priceChanges[0].result, 'disagreed');
});

test('the order stays open for discussion past the shop clock and automatically moves one minute after expiry', { skip }, async t => {
  const { db, api, post, orderId } = await setup(t);
  assert.equal((await post('supplier', 'price-discussion')).status, 200);
  await tick(db, at(60), false);
  await tick(db, at(299), false);
  await tick(db, at(300), true);
  let store = await loadStore(db);
  let old = store.orders.find(row => row.id === orderId);
  assert.equal(old.expressOrder.priceDiscussion.status, 'timed_out');
  assert.equal(old.expressOrder.priceDiscussion.choiceDeadlineAt, at(360));
  assert.equal(old.expressOrder.reroute.status, 'discussion_choice');
  await tick(db, at(359), false);
  await tick(db, at(360), true);
  await tick(db, at(360), false);
  store = await loadStore(db);
  old = store.orders.find(row => row.id === orderId);
  assert.equal(old.expressOrder.reroute.status, 'moved');
  const replacement = store.orders.find(row => row.id === old.expressOrder.reroute.nextOrderId);
  assert.equal(replacement.shopAcceptance.deadlineAt, at(420));
  assert.equal(replacement.totalMinor, old.totalMinor);
  assert.equal(expressAcceptRate(store, 'supplier', at(360)).offered, 0);
  assert.ok(!store.notifications.some(row => row.type === 'shop_missed_job' && row.orderId === orderId));
  store.orders.forEach(assertUnpaid);
  const list = await api('admin', 'GET', '/ops/express/price-changes');
  assert.equal(list.body.priceChanges[0].result, 'timed_out');
  assert.equal(list.body.priceChanges[0].newPrintingMinor, null);
});

test('a shop can explicitly decline during the discussion after its original offer clock', { skip }, async t => {
  const { db, post, orderId } = await setup(t);
  await send(post);
  const later = await apiForTest(t, domainClockEnv(at(90)));
  const result = await later('supplier', 'POST', `/orders/${orderId}/express/decline`, { reason: 'Equipment unavailable' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.expressOrder.priceDiscussion.status, 'declined');
  const store = await loadStore(db);
  assert.equal(store.orders.find(row => row.id === orderId).expressOrder.reroute.status, 'moved');
  assert.equal(expressAcceptRate(store, 'supplier', at(91)).declined, 1);
  store.orders.forEach(assertUnpaid);
});

test('Find a shop opens the request-scoped map and excludes the discussion shop from both reads and picks', { skip }, async t => {
  const { api, path, post } = await setup(t);
  const offerId = await send(post);
  await post('client', 'price-offer/respond', { offerId, decision: 'disagree' });
  const result = await post('client', 'reroute', { action: 'find_shop' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.expressOrder.reroute.status, 'discussion_map');
  assert.deepEqual(result.body.expressOrder.reroute.excludedSupplierIds, ['supplier']);
  const map = await api('client', 'GET', `${path}/express/reroute/shops`);
  assert.equal(map.status, 200, JSON.stringify(map.body));
  assert.deepEqual(map.body.shops.map(row => row.supplierId), ['replacement']);
  assert.equal((await api('other', 'GET', `${path}/express/reroute/shops`)).status, 403);
  assert.equal((await post('client', 'reroute', { action: 'pick', supplierId: 'supplier', expectedTotalMinor: 4350 })).body.error, 'express_shop_already_asked');
  assert.equal((await post('client', 'reroute', { action: 'pick', supplierId: 'replacement', expectedTotalMinor: 4350 })).body.expressOrder.currentSupplierId, 'replacement');
});

for (const { productType, paper } of [{ productType: 'plans', paper: 'a2' }, { productType: 'documents', paper: 'a3' }]) {
  test(`${productType} ${paper} skips the automatic reroute`, { skip }, async t => {
    const { db, post, orderId } = await setup(t, { productType, paper });
    const offerId = await send(post);
    const result = await post('client', 'price-offer/respond', { offerId, decision: 'disagree' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.expressOrder.reroute.status, 'discussion_map');
    assert.equal(result.body.expressOrder.priceDiscussion.choiceDeadlineAt, null);
    assert.equal(result.body.expressOrder.priceDiscussion.product.code, productType === 'plans' ? 'plans' : 'a3');
    await tick(db, at(360), false);
    const store = await loadStore(db);
    assert.equal(store.orders.length, 1);
    assertUnpaid(store.orders.find(row => row.id === orderId));
  });
}

test('the map is used when the snapshotted shop limit has already been reached', { skip }, async t => {
  const { api, post, db } = await setup(t, { configure: store => { store.settings.expressCheckout = { shopsPerRound: 1 }; } });
  const offerId = await send(post);
  await post('client', 'price-offer/respond', { offerId, decision: 'disagree' });
  const list = await api('ops', 'GET', '/ops/express/price-changes');
  assert.equal(list.body.priceChanges[0].result, 'disagreed');
  await tick(db, at(60), false);
  const store = await loadStore(db);
  assert.equal(store.orders.length, 1);
  assert.equal(store.orders[0].expressOrder.reroute.status, 'discussion_map');
  assertUnpaid(store.orders[0]);
});

test('the automatic reroute opens the map when manual review has closed', { skip }, async t => {
  const startAt = '2026-10-05T08:59:30.000Z';
  const { db, post } = await setup(t, { startAt, basePriceMinor: 2600 });
  const offerId = await send(post, { ...offer, printingMinor: 32000 });
  await post('client', 'price-offer/respond', { offerId, decision: 'disagree' });
  await tick(db, '2026-10-05T09:00:30.000Z', true);
  const store = await loadStore(db);
  assert.equal(store.orders.length, 1);
  assert.equal(store.orders[0].expressOrder.reroute.status, 'discussion_map');
  assertUnpaid(store.orders[0]);
});

test('a price the client cannot pay is refused without using the one card', { skip }, async t => {
  const { api, post, path } = await setup(t, { configure: store => {
    const profile = store.supplierProfiles.find(row => row.userId === 'supplier');
    profile.supplierType = 'home';
    profile.homeVerificationTypes = ['tin', 'barangay_clearance'];
    profile.barangay = 'Test area';
    profile.homePrinter = { barangay: profile.barangay, startedAt: AT, starterApprovedAt: AT, online: true,
      location: profile.shop, privacyAgreement: { accepted: true }, pinConsent: { accepted: true } };
  } });
  assert.equal((await post('supplier', 'price-discussion')).status, 200);
  const refused = await post('supplier', 'price-offer', { ...offer, printingMinor: 30000 });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'express_price_unpayable');
  assert.equal(refused.body.maximumPayableTotalMinor, 30000);
  const chat = await api('client', 'GET', `${path}/client-shop-chat`);
  assert.equal(chat.body.messages.length, 1);
  assert.equal((await post('supplier', 'price-offer', offer)).status, 200);
});

test('Agree cannot take payment after the available method changes during the discussion', { skip }, async t => {
  const startAt = '2026-10-05T08:59:30.000Z';
  const { db, post, orderId, path } = await setup(t, { startAt, basePriceMinor: 2500 });
  const offerId = await send(post, { ...offer, printingMinor: 32000 });
  const later = await apiForTest(t, domainClockEnv('2026-10-05T09:00:30.000Z'));
  const refused = await later('client', 'POST', `${path}/express/price-offer/respond`, { offerId, decision: 'agree' });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'express_price_unpayable');
  assert.ok(refused.body.paymentReasons.includes('manual_review_closed'));
  const order = (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal(order.expressOrder.priceDiscussion.status, 'price_sent');
  assert.equal(order.supplierSubtotalMinor, 30000);
  assertUnpaid(order);
});

test('agreed extras remain separate when they are applied with a new printing price', { skip }, async t => {
  const { db, api, post, path } = await setup(t);
  const reply = await api('client', 'POST', `${path}/client-shop-chat/messages`, { body: 'Please add the agreed binding.' });
  assert.equal(reply.status, 201);
  const extras = await api('supplier', 'PATCH', `${path}/express/extras`, { expectedVersion: 0,
    items: [{ label: 'Binding', quantity: 2, unitPriceMinor: 200, agreedMessageId: reply.body.message.id }] });
  assert.equal(extras.status, 200, JSON.stringify(extras.body));
  const offerId = await send(post, { ...offer, printingMinor: 5000 });
  const agreed = await post('client', 'price-offer/respond', { offerId, decision: 'agree' });
  assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
  assert.equal(agreed.body.expressOrder.money.printingMinor, 5000);
  assert.equal(agreed.body.expressOrder.money.extrasMinor, 400);
  assert.equal(agreed.body.expressOrder.money.gridgoFeeMinor, 1100);
  const { orders, orderInvoices } = await loadStore(db);
  assert.equal(orders[0].supplierPlatformPayoutMinor, 5400);
  assert.equal(orderInvoices[0].snapshot.shopExtras.items[0].amountMinor, 400);
  assert.equal(orderInvoices[0].snapshot.totalMinor, 6500);
});

test('a server returning after both deadlines resolves the outstanding card once and rejects late consent', { skip }, async t => {
  const { db, api, post, orderId, path } = await setup(t);
  const offerId = await send(post);
  const late = await apiForTest(t, domainClockEnv(at(301)));
  const reply = await late('client', 'POST', `${path}/express/price-offer/respond`, { offerId, decision: 'agree' });
  // Depending on the sweep, the route sees an expired discussion or its committed result.
  assert.ok(['express_price_discussion_expired', 'express_price_discussion_closed'].includes(reply.body.error));
  await tick(db, at(420), true);
  await tick(db, at(420), false);
  const store = await loadStore(db);
  const order = store.orders.find(row => row.id === orderId);
  assert.equal(order.expressOrder.priceDiscussion.status, 'timed_out');
  assert.equal(order.expressOrder.priceDiscussion.choiceDeadlineAt, at(360));
  assert.equal(order.expressOrder.reroute.status, 'moved');
  assert.equal(store.auditLog.filter(row => row.orderId === orderId && row.action === 'express.price_timed_out').length, 1);
  assertUnpaid(order);
  const report = await api('ops', 'GET', '/ops/express/price-changes?limit=1');
  assert.equal(report.body.priceChanges[0].newPrintingMinor, 5001);
  assert.equal(report.body.priceChanges[0].chat.messageId, offerId);
});


test('a Plans price card and the dashboard use the frozen sheet count and per-sheet price', { skip }, async t => {
  const { api, post, path } = await setup(t, { productType: 'plans', paper: 'a2', basePriceMinor: 600, copies: 2 });
  const product = { type: 'plans', code: 'plans', unit: 'sheet', unitCount: 24, requiresManualSelection: true };
  assert.deepEqual((await api('supplier', 'GET', path)).body.order.expressOrder.product, product);
  const offerId = await send(post, { ...offer, printingMinor: 19200 });
  const card = (await api('client', 'GET', `${path}/client-shop-chat`)).body.messages.at(-1).priceOffer;
  assert.deepEqual(card.product, product);
  assert.deepEqual(card.oldPrice, { printingMinor: 14400, perUnitMinor: 600, gridgoFeeMinor: 2900 });
  assert.deepEqual(card.newPrice, { printingMinor: 19200, perUnitMinor: 800, gridgoFeeMinor: 3850 });
  const agreed = await post('client', 'price-offer/respond', { offerId, decision: 'agree' });
  assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
  assert.equal(agreed.body.expressOrder.money.totalMinor, 23050);
  const report = await api('admin', 'GET', '/ops/express/price-changes');
  assert.deepEqual(report.body.priceChanges[0].product, product);
});

test('the Price changes list respects review-data reporting access', { skip }, async t => {
  const { api, post, orderId } = await setup(t, { configure: store => {
    for (const user of store.users) {
      if (['client', 'supplier', 'replacement', 'ops'].includes(user.id)) user.reviewData = true;
    }
  } });
  const offerId = await send(post);
  const response = await post('client', 'price-offer/respond', { offerId, decision: 'disagree' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const report = '/ops/express/price-changes';
  assert.deepEqual((await api('ops', 'GET', report)).body.priceChanges.map(row => row.orderId), [orderId]);
  assert.deepEqual((await api('admin', 'GET', report)).body.priceChanges, []);
  assert.deepEqual((await api('admin', 'GET', report + '?includeReviewData=1')).body.priceChanges.map(row => row.orderId), [orderId]);
});

for (const [productType, paper] of [['documents', 'a4'], ['plans', 'a2']]) {
  for (const limit of [24, 25]) {
    test(`fixed Express: 24 ${productType} units at limit ${limit}, existing orders keep their mode`, { skip }, async t => {
      const { api, path, post, db } = await setup(t, { productType, paper, copies: 2, configure(store) {
        store.settings.fixedPriceExpress = { enabled: true };
        store.settings.expressPriceLoweringEnabled = true;
        store.settings.bigOrders = { enabled: productType === 'plans' };
        store.addProductsServices = defaultAddProductsServices();
        store.addProductsServices.find(service => service.express === productType).bigOrderLimit.quantity = limit;
      } });
      const mode = limit === 24 ? 'discussion' : 'fixed';
      const initial = (await api('client', 'GET', path)).body.order;
      assert.equal(initial.expressOrder.priceMode, mode);
      assert.equal(initial.expressOrder.acceptBy, at(60));
      assert.equal(Boolean(initial.bigOrder), productType === 'plans' && limit === 24);
      await db.transaction(async () => {
        const store = await loadStore(db);
        store.settings.fixedPriceExpress.enabled = false;
        await saveStore(db, store);
      });
      assert.equal((await api('supplier', 'GET', path)).body.order.expressOrder.priceMode, mode);
      const start = await post('supplier', 'price-discussion');
      if (limit === 24) {
        assert.equal(start.status, 200, JSON.stringify(start.body));
        assert.equal((await post('supplier', 'price-offer', { ...offer, printingMinor: 9500 })).status, 200);
        return;
      }
      assert.equal(start.body.error, 'express_fixed_price');
      assert.equal((await post('client', 'price-offer/respond', { decision: 'agree', offerId: 'unused' })).body.error, 'express_fixed_price');
      assert.equal((await post('supplier', 'price-offer', { ...offer, printingMinor: 9500 })).body.error, 'express_fixed_price');
      assert.equal((await api('supplier', 'PATCH', path + '/express/extras', { expectedVersion: 0, items: [] })).body.error, 'express_fixed_price');
      const accepted = await post('supplier', 'accept');
      assert.equal(accepted.body.state, 'awaiting_initial_payment');
      assert.equal((await api('client', 'GET', path)).body.order.expressOrder.payment.options.amountMinor, initial.totalMinor);
      assert.equal(accepted.body.expressOrder.priceDiscussion, undefined);
      const lowered = await post('supplier', 'price-offer', { printingMinor: 6900 });
      assert.equal(lowered.status, 200, JSON.stringify(lowered.body));
      assert.ok((await api('client', 'GET', path)).body.order.expressOrder.payment.options.amountMinor < initial.totalMinor);
      assert.equal(lowered.body.expressOrder.priceDiscussion, undefined);
    });
  }
}

test('fixed price rollout preserves an open discussion and its accepted offer', { skip }, async t => {
  const { api, post, path } = await setup(t);
  assert.equal((await post('supplier', 'price-discussion')).status, 200);
  const settings = (await api('admin', 'GET', '/settings')).body;
  assert.deepEqual(settings.settings.fixedPriceExpress, { enabled: false });
  assert.deepEqual(settings.settings.heldPayments, { enabled: false });
  const patch = { expectedVersion: settings.version, reason: 'Enable for future orders', fixedPriceExpress: { enabled: true }, heldPayments: { enabled: true } };
  assert.equal((await api('ops', 'PATCH', '/settings', patch)).status, 403);
  for (const key of ['fixedPriceExpress', 'heldPayments']) {
    assert.equal((await api('admin', 'PATCH', '/settings', { ...patch, [key]: { enabled: 'true' } })).status, 400);
  }
  assert.equal((await api('admin', 'PATCH', '/settings', patch)).status, 200);
  const sent = await post('supplier', 'price-offer', offer);
  const agreed = await post('client', 'price-offer/respond', { offerId: sent.body.expressOrder.priceDiscussion.offer.id, decision: 'agree' });
  assert.equal(agreed.body.state, 'awaiting_initial_payment');
  assert.equal((await api('supplier', 'GET', path)).body.order.expressOrder.priceMode, undefined);
});

test('concurrent acceptance adjusts a persisted listed-price bonus exactly once', { skip }, async t => {
  const { db, post, orderId, api } = await setup(t, { basePriceMinor: 75, configure(store) {
    store.settings.shopMoney = { ...store.settings.shopMoney, launchedAt: AT };
    store.settings.cash = { enabled: true };
    (store.shopMoneyEvents ||= []).push({ id: 'policy', key: 'policy:supplier:1', kind: 'policy', supplierId: 'supplier',
      at: AT, data: { counterCashEnabled: true, version: 1 } });
  } });
  const offerId = await send(post, { ...offer, printingMinor: 2000 });
  const read = async () => (await loadStore(db)).shopMoneyLedger.filter(row => row.orderId === orderId && row.kind.startsWith('bonus_'));
  assert.deepEqual((await read()).map(row => row.owedDeltaMinor), [180]);
  const agree = () => post('client', 'price-offer/respond', { offerId, decision: 'agree' });
  const responses = await Promise.all([agree(), agree()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const cash = await post('client', 'pay', { method: 'cash_at_pickup' });
  assert.equal(cash.status, 200, JSON.stringify(cash.body));
  assert.deepEqual((await read()).map(row => row.owedDeltaMinor), [180, 220]);
  const { body } = await api('supplier', 'GET', '/me/shop-money');
  assert.equal(body.jobs[0].shopPayMinor, 2000);
  assert.equal(body.jobs[0].bonus.amountMinor, 400);
  assert.equal(body.balances.owedMinor, 400);
  assert.deepEqual(Object.values(body.earningsByDay), [400]);
});
