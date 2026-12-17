import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { acceptFirstWorkDue, sweepAcceptFirst } from '../src/express-accept-first.js';
import { expressPrintRequest } from '../src/express-print.js';
import { enqueueNotificationPushes } from '../src/push-outbox.js';
import { pushMessageFor } from '../src/push.js';
import { analysisKey } from '../src/colour-analysis.js';
import { askPriceListing } from '../src/express-ask-price.js';
import { expressPriceSettings } from '../src/express.js';
import { listingSnapshot, startListingReview } from '../src/catalog-review-state.js';
import { fixture, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const location = { lat: 7.06, lng: 125.6 };
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const document = { fileId: 'ask_art', copies: 2, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
const plan = { ...document, printVersion: 2, paper: '20x30', colour: 'bw', planType: 'whiteprint' };
const largerPlan = { ...plan, paper: '24x36' };
const prices = { documents: { bwMinor: 400, colourMinor: 700 } };

async function setup(t, configure) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  const planPreviews = [plan, largerPlan].map(print => expressPrintRequest(store.settings, print, 'plans'));
  for (const [ownerId, fileId] of [['client', 'ask_art'], ['other', 'review_art']]) {
    store.files.push({ fileId, ownerId, purpose: 'artwork', state: 'ready', objectKey: `${ownerId}/ask.pdf`,
      declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'ask.pdf', size: 100,
      createdAt: AT, detected: { pageCount: 3 }, artworkCheck: { status: 'passed' }, references: [],
      colourAnalyses: planPreviews.map(request => ({ key: analysisKey(request), request, status: 'failed', error: 'colour_render_failed', requestedAt: AT, completedAt: AT })) });
  }
  for (const supplierId of ['supplier','replacement']) {
    store.deviceTokens.push({ id: `ask_device_${supplierId}`, userId: supplierId, appRole: 'supplier',
      token: `ask-price-fixture-token-${supplierId}`, platform: 'ios', createdAt: AT, updatedAt: AT });
  }
  configure?.(store);
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(AT));
  const settings = async (patch, actor = 'admin') => {
    const { body } = await api(actor, 'GET', '/settings');
    return api(actor, 'PATCH', '/settings', { expectedVersion: body.version, reason: 'Test rollout controls', ...patch });
  };
  const shops = (actor = 'client', query = '') => api(actor, 'GET', `/express/shops?lat=${location.lat}&lng=${location.lng}&acceptFirst=true${query}`);
  const ask = (supplierId = 'supplier', file = document, actor = 'client', productType = 'documents', options) => api(actor, 'POST', '/express/ask-price',
    { location, files: Array.isArray(file) ? file : [file], fulfillmentMode: 'pickup', acceptFirst: true, looksRight: true, productType, supplierId }, options);
  return { db, api, settings, shops, ask };
}

function markReview(store) {
  for (const user of store.users) if (['other', 'replacement'].includes(user.id)) user.reviewData = true;
}
const check = (response, status) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};

test('Ask price discovery is opt-in and isolated, and checks approval, visibility and open standing again on send', { skip }, async t => {
  const { db, api, settings, shops, ask } = await setup(t, markReview);
  const defaults = check(await api('admin', 'GET', '/settings'), 200).settings;
  assert.equal(defaults.expressAskPriceVisible, false);
  assert.equal(defaults.expressAskPriceAutoLive, false);
  assert.deepEqual(check(await shops(), 200).shops, []);
  assert.deepEqual(check(await shops('other'), 200).shops.map(row => [row.supplierId, row.askPrice]), [['replacement', true]]);
  assert.equal((await ask()).body.error, 'express_ask_price_unavailable');
  check(await settings({ expressAskPriceVisible: true }, 'ops'), 403);
  check(await settings({ expressAskPriceVisible: 'true' }), 400);
  check(await settings({ expressAskPriceVisible: true }), 200);
  assert.deepEqual(check(await shops(), 200).shops.map(row => [row.supplierId, row.askPrice]), [['supplier', true]]);
  assert.equal((await ask('replacement')).body.error, 'express_ask_price_unavailable');
  assert.equal((await ask('supplier', { ...document, fileId: 'review_art' }, 'other')).body.error, 'express_ask_price_unavailable');
  const postMap = body => api('client', 'POST', '/express/shops', { files: [document], location, acceptFirst: true, fulfillmentMode: 'pickup', ...body });
  assert.deepEqual(check(await postMap({}), 200).shops.map(row => [row.supplierId, row.quote ?? null]), [['supplier', null]]);
  assert.deepEqual(check(await postMap({ acceptFirst: false }), 200).shops, []);

  await db.transaction(async () => {
    const current = await loadStore(db);
    current.supplierProfiles.find(row => row.userId === 'supplier').isClosed = true;
    current.supplierProfiles.find(row => row.userId === 'replacement').mapVisibility = { clients: false, shops: true, riders: true, version: 2 };
    await saveStore(db, current);
  });
  assert.deepEqual(check(await shops(), 200).shops, []);
  assert.deepEqual(check(await shops('other'), 200).shops, []);
  assert.equal((await ask()).body.error, 'express_ask_price_unavailable');
  await db.transaction(async () => {
    const current = await loadStore(db);
    current.supplierProfiles.find(row => row.userId === 'supplier').isClosed = false;
    current.approvalCases.find(row => row.userId === 'supplier').status = 'pending';
    await saveStore(db, current);
  });
  assert.deepEqual(check(await shops(), 200).shops, []);
});

test('Documents start an unpaid minute offer and send the same five-minute price card when automatic publication is enabled', { skip }, async t => {
  const { db, api, settings, shops, ask } = await setup(t, store => {
    markReview(store);
    store.settings.shopMoney = { ...store.settings.shopMoney, acceptanceSeconds: 90 };
  });
  check(await settings({ expressAskPriceAutoLive: true }), 200);
  const file = { ...document, fileId: 'review_art' };
  const options = { key: 'same-ask-price-send' };
  const asked = check(await ask('replacement', file, 'other', 'documents', options), 201).order;
  const retry = check(await ask('replacement', file, 'other', 'documents', options), 201).order;
  assert.equal(retry.id, asked.id);
  assert.equal((await ask('replacement', { ...file, copies: 3 }, 'other', 'documents', options)).body.error, 'idempotency_key_conflict');
  assert.equal(asked.expressOrder.askPrice, true);
  assert.equal(asked.expressOrder.acceptBy, at(60));
  assert.equal(asked.expressOrder.money.totalMinor, null);
  assert.equal(asked.totalMinor, null);
  const path = `/orders/${asked.id}/express`;
  assert.equal((await api('replacement', 'POST', `${path}/accept`, {})).body.error, 'express_ask_price_required');
  check(await api('client', 'GET', `${path}/ask-price`), 403);
  check(await api('supplier', 'GET', `${path}/ask-price`), 403);
  const form = check(await api('replacement', 'GET', `${path}/ask-price`), 200);
  assert.equal(form.product.unit, 'page');
  assert.deepEqual(form.priceGroups[0].unitCounts, { bwMinor: 6, colourMinor: 0 });
  assert.deepEqual(form.priceGroups.map(row => [row.key, row.valuesMinor]), [['documents', { bwMinor: null, colourMinor: null }]]);
  const before = await loadStore(db);
  assert.equal(before.catalogItems.length, 2);
  assert.equal(before.orders[0].supplierSubtotalMinor, 0);
  assert.equal(before.orders[0].payments.initial.status, 'not_submitted');
  assert.equal(before.notifications.find(row => row.type === 'shop_express_offer').expressOffer.askPrice, true);
  assert.equal((await api('replacement', 'POST', `${path}/ask-price`, { pricesMinor: { documents: { bwMinor: 400 } } })).body.error, 'invalid_express_ask_prices');

  const saved = check(await api('replacement', 'POST', `${path}/ask-price`, { pricesMinor: prices }), 200);
  assert.equal(saved.listingStatus, 'live');
  assert.equal(saved.expressOrder.acceptBy, null);
  assert.equal(saved.expressOrder.priceDiscussion.status, 'price_sent');
  await assert.rejects(db.query(`
    UPDATE orders SET data = jsonb_set(jsonb_set(data, '{expressOrder,priceDiscussion,status}', '"pending_review"'),
      '{shopAcceptance,status}', '"withdrawn"') WHERE id = $1
  `, [asked.id]), /invalid Express price discussion transition/);
  assert.equal(saved.expressOrder.priceDiscussion.deadlineAt, at(300));
  const card = saved.expressOrder.priceDiscussion.offer;
  assert.equal(card.source, 'ask_price');
  assert.equal(card.oldPrice, null);
  assert.equal(card.product.unit, 'page');
  assert.equal(card.newPrice.printingMinor, 2400);
  const chat = check(await api('other', 'GET', `/orders/${asked.id}/client-shop-chat`), 200);
  assert.deepEqual(chat.messages.find(row => row.systemEvent === 'price_offer').priceOffer, card);
  assert.equal((await api('replacement', 'POST', `${path}/ask-price`, { pricesMinor: prices })).body.error, 'express_ask_price_closed');

  const agreed = check(await api('other', 'POST', `${path}/price-offer/respond`, { offerId: card.id, decision: 'agree' }), 200);
  assert.equal(agreed.state, 'awaiting_initial_payment');
  assert.equal(agreed.expressOrder.payBy, at(300));
  const after = await loadStore(db);
  const listing = after.catalogItems.find(row => row.id === saved.listings[0].id);
  assert.equal(listing.express, true);
  assert.deepEqual(Object.keys(listing.expressPricing).sort(), ['a4', 'long', 'short']);
  assert.equal(after.orders[0].payoutMilestones[0].amountMinor, 2400);
  assert.equal(after.orderInvoices[0].snapshot.priceAdjustment.source, 'ask_price');
  assert.equal(check(await api('replacement', 'GET', '/me/express-settings'), 200).askPrice.noPricesYet, false);
  assert.equal(check(await shops('other'), 200).shops[0].askPrice, undefined);
  const quoted = check(await api('other', 'POST', '/express/shops', { files: [{ ...document, fileId: 'review_art' }],
    location, acceptFirst: true, fulfillmentMode: 'pickup' }), 200).shops;
  assert.equal(quoted[0].quote.printingMinor, 2400);
});

test('Saving Plans collects only the requested rate, queues normal review and returns control to the client immediately', { skip }, async t => {
  const { api, db, settings, ask } = await setup(t, store => {
    store.settings.expressAskPriceVisible = true;
    store.supplierServices.find(row => row.supplierId === 'supplier').categoryCode = 'specialized_prototyping';
    const item = store.catalogItems.find(row => row.supplierId === 'supplier');
    Object.assign(item, { subcategoryCode: 'blueprint_cad_plotting', express: false, expressPricing: { plans: { whiteprint: { '20x30': { bw: 3000, colour: 5000 } } } } });
  });
  const asked = check(await ask('supplier', plan, 'client', 'plans'), 201).order;
  const path = `/orders/${asked.id}/express`;
  const form = check(await api('supplier', 'GET', `${path}/ask-price`), 200);
  assert.deepEqual(form.priceGroups.map(row => [row.key, row.product.unit, row.valuesMinor]), [['whiteprint:20x30:bw', 'sheet', { sheetMinor: 3000 }]]);
  const values = { 'whiteprint:20x30:bw': { sheetMinor: 3500 } };
  check(await api('supplier', 'POST', `${path}/ask-price`, { pricesMinor: { ...values, ...prices } }), 400);
  const first = check(await api('supplier', 'POST', `${path}/ask-price`, { pricesMinor: values }), 200);
  assert.equal(first.listingStatus, 'pending_review');
  assert.equal(first.expressOrder.priceDiscussion.status, 'pending_review');
  assert.equal(first.expressOrder.priceDiscussion.offer, null);
  const pending = check(await api('ops', 'GET', '/ops/catalog-reviews'), 200).items.find(item => item.id === first.listings[0].id);
  assert.deepEqual(pending.reviewBlockers, []);
  assert.deepEqual(pending.expressPricing, { plans: { whiteprint: { '20x30': { bw: 3500 } } } });
  assert.equal(check(await api('ops', 'GET', '/ops/shops/map-visibility?product=plans&noPricesYet=true'), 200).shops.length, 2);

  check(await settings({ expressAskPriceAutoLive: true }), 200);
  const second = check(await ask('supplier', plan, 'client', 'plans'), 201).order;
  const secondPath = `/orders/${second.id}/express`;
  const updated = check(await api('supplier', 'POST', `${secondPath}/ask-price`, {
    pricesMinor: { 'whiteprint:20x30:bw': { sheetMinor: 3600 } } }), 200);
  assert.equal(updated.listings[0].id, first.listings[0].id);
  // The listing has never been approved, so automatic publication does not
  // publish it: the newer answer replaces its own draft rate and stays in review.
  assert.equal(updated.listingStatus, 'pending_review');
  assert.equal(updated.listings[0].reviewStatus, 'pending');
  assert.equal(updated.expressOrder.priceDiscussion.status, 'pending_review');
  assert.equal(updated.expressOrder.priceDiscussion.offer, null);
  const changes = check(await api('ops', 'GET', '/ops/express/price-changes'), 200).priceChanges;
  const { notifications } = await loadStore(db);
  for (const order of [asked, second]) {
    const { priceDiscussion, reroute } = check(await api('client', 'GET', `/orders/${order.id}`), 200).order.expressOrder;
    assert.equal(priceDiscussion.status, 'pending_review');
    assert.equal(priceDiscussion.offer, null);
    assert.equal(reroute.status, 'discussion_map');
    const row = changes.find(change => change.orderId === order.id);
    assert.equal(row.result, 'pending_review');
    assert.equal(row.newPrintingMinor, null);
    assert.equal(row.chat.messageId, null);
    const notices = notifications.filter(row => row.orderId === order.id);
    assert.ok(notices.some(row => row.userId === 'client' && row.type === 'express_price_pending_review'));
    assert.ok(!notices.some(row => ['express_price_declined', 'express_ask_price_missed'].includes(row.type)));
  }
  const approved = check(await api('ops', 'POST', `/ops/catalog-reviews/${updated.listings[0].id}/decision`,
    { expectedVersion: updated.listings[0].version, status: 'approved' }), 200).item;
  assert.deepEqual(approved.expressPricing, { plans: { whiteprint: { '20x30': { bw: 3600 } } } });
  const shopsIndex = '/ops/shops/map-visibility?product=plans&noPricesYet=true';
  for (const actor of ['ops','admin']) assert.deepEqual(check(await api(actor,'GET',shopsIndex),200).shops.map(row => row.supplierId), ['replacement']);
  for (const actor of ['client','supplier']) check(await api(actor,'GET',shopsIndex),403);
  const revised = check(await api('supplier', 'PATCH', `/me/catalog-items/${updated.listings[0].id}`, {
    expectedVersion: approved.version, expressPricing: { plans: { whiteprint: { '20x30': { bw: 3700 } } } },
  }), 200);
  assert.equal(revised.item.expressPricing.plans.whiteprint['20x30'].bw, 3700);
  assert.equal(revised.item.reviewStatus, 'pending');
});

test('A3 uses separate per-page fields and a reviewed listing publishes through the existing staff decision', { skip }, async t => {
  const { api, ask, shops } = await setup(t, store => { store.settings.expressAskPriceVisible = true; });
  const asked = check(await ask('supplier', { ...document, paper: 'a3' }), 201).order;
  const path = `/orders/${asked.id}/express/ask-price`;
  const form = check(await api('supplier', 'GET', path), 200);
  assert.equal(form.product.code, 'a3');
  assert.equal(form.product.unit, 'page');
  const saved = check(await api('supplier', 'POST', path, { pricesMinor: { a3: { bwMinor: 600, colourMinor: 900 } } }), 200);
  assert.equal(saved.listingStatus, 'pending_review');
  const { id, version } = saved.listings[0];
  const reviewed = check(await api('ops', 'POST', `/ops/catalog-reviews/${id}/decision`, { expectedVersion: version, status: 'approved' }), 200);
  assert.equal(reviewed.item.reviewStatus, 'approved');
  assert.deepEqual(Object.keys(reviewed.item.expressPricing), ['a3']);
  const a3Pin = check(await shops('client', '&paper=a3'), 200).shops.find(row => row.supplierId === 'supplier');
  assert.equal(a3Pin.askPrice, undefined);
  assert.equal(check(await shops(), 200).shops.find(row => row.supplierId === 'supplier').askPrice, true);
  assert.equal(check(await api('client', 'GET', `/orders/${asked.id}`), 200).order.expressOrder.reroute.status, 'discussion_map');
});

async function sweepAt(db, instant) {
  if (!await acceptFirstWorkDue(db, instant)) return false;
  return db.transaction(async () => {
    const current = await loadStore(db);
    const previous = new Set(current.notifications.map(row => row.id));
    if (!sweepAcceptFirst(current, { at: instant, id })) return false;
    await saveStore(db, current);
    await enqueueNotificationPushes(db, current, current.notifications.filter(row => !previous.has(row.id)));
    return true;
  });
}

for (const autoLive of [true, false]) {
  test(`Not now and expiry share the no-deal choices and queue the missed-job push (auto-live ${autoLive})`, { skip }, async t => {
    const { api, db, ask } = await setup(t, store => {
      store.settings.expressAskPriceVisible = true;
      store.settings.expressAskPriceAutoLive = autoLive;
    });
    const first = check(await ask(), 201).order;
    const second = check(await ask('replacement'), 201).order;
    const firstPath = `/orders/${first.id}/express`;
    check(await api('supplier', 'POST', `${firstPath}/ask-price/not-now`, {}), 200);
    const { reroute: choice, priceDiscussion } = check(await api('client', 'GET', `/orders/${first.id}`), 200).order.expressOrder;
    assert.equal(priceDiscussion.status, 'declined');
    assert.equal(priceDiscussion.offer, null);
    assert.equal(choice.status, 'discussion_choice');
    assert.equal(choice.samePriceAvailable, false);
    assert.equal(check(await api('client', 'POST', `${firstPath}/reroute`, { action: 'same_price' }), 200).expressOrder.reroute.status, 'discussion_map');

    assert.equal(await sweepAt(db, at(60)), true);
    const expired = check(await api('client', 'GET', `/orders/${second.id}`), 200).order.expressOrder;
    assert.equal(expired.priceDiscussion.status, 'timed_out');
    assert.equal(expired.priceDiscussion.offer, null);
    const changes = check(await api('ops', 'GET', '/ops/express/price-changes'), 200).priceChanges;
    assert.equal(changes.find(row => row.orderId === first.id).result, 'declined');
    assert.equal(changes.find(row => row.orderId === second.id).result, 'timed_out');
    const current = await loadStore(db);
    assert.equal(current.orders.find(row => row.id === second.id).expressOrder.reroute.status, 'discussion_choice');
    const pushes = current.notifications.filter(row => row.type === 'express_ask_price_missed' && row.appRole === 'supplier');
    assert.deepEqual(pushes.map(row => row.userId).sort(), ['replacement', 'supplier']);
    assert.deepEqual(new Set(pushes.map(row => `${row.title}. ${row.body}`)), new Set(['You missed a job. Set your prices so students can order from you.']));
    const push = pushMessageFor(pushes.find(row => row.userId === 'supplier'), {});
    assert.equal(`${push.title}. ${push.body}`, 'You missed a job. Set your prices so students can order from you.');
    const map = check(await api('client', 'GET', `${firstPath}/reroute/shops`), 200).shops;
    assert.deepEqual(map.map(row => [row.supplierId, row.askPrice]), [['replacement', true]]);
    const next = check(await api('client', 'POST', `${firstPath}/reroute`, { action: 'pick', supplierId: 'replacement', askPrice: true }), 200);
    assert.equal(next.expressOrder.request.requestId, first.id);
    assert.equal(next.expressOrder.askPrice, true);
    const outbox = await db.query("SELECT count(*)::int AS count FROM notification_push_outbox WHERE notification_id = ANY($1::text[])", [pushes.map(row => row.id)]);
    assert.equal(outbox.rows[0].count, 2);
  });

  test(`Ask price publication enforces declared paper, colour and duplex capabilities (auto-live ${autoLive})`, { skip }, async t => {
    const { api, db, ask } = await setup(t, store => {
      store.settings.expressAskPriceVisible = true;
      store.settings.expressAskPriceAutoLive = autoLive;
      const service = store.supplierServices.find(row => row.supplierId === 'supplier');
      Object.assign(service, { categoryCode: 'document_publication', documentCapabilities: { papers: ['a4'], colours: ['bw'], duplex: false } });
      store.catalogItems.find(row => row.supplierId === 'supplier').subcategoryCode = 'document_printing';
      if (!autoLive) store.supplierServiceFileFormats = store.supplierServiceFileFormats.filter(row => row.supplierServiceId !== service.id);
    });
    const asked = check(await ask(), 201).order;
    const result = check(await api('supplier', 'POST', `/orders/${asked.id}/express/ask-price`, { pricesMinor: prices }), 200);
    if (!autoLive) {
      const { id, version } = result.listings[0];
      check(await api('ops', 'POST', `/ops/catalog-reviews/${id}/decision`, { expectedVersion: version, status: 'approved' }), 200);
    }
    const dbStore = await loadStore(db);
    const savedListing = dbStore.catalogItems.find(item => item.id === result.listings[0].id);
    const parent = dbStore.supplierServices.find(service => service.id === savedListing.supplierServiceId);
    if (autoLive) assert.deepEqual(parent.documentCapabilities, { papers: ['a4'], colours: ['bw'], duplex: false });
    else assert.equal(parent.expressAskPriceOnly, true);
    const shopFor = async print => check(await api('client', 'POST', '/express/shops', { files: [print], location,
      acceptFirst: true, fulfillmentMode: 'pickup' }), 200).shops.find(row => row.supplierId === 'supplier');
    assert.equal((await shopFor(document)).quote.printingMinor, 2400);
    const unsupported = [{ colour: 'colour' }, { paper: 'long' }, { sides: 'two' }];
    assert.deepEqual(await Promise.all(unsupported.map(async overrides => (await shopFor({ ...document, ...overrides }))?.selectable)),
      [undefined, undefined, undefined]);
    for (const overrides of unsupported) {
      const request = { ...document, ...overrides };
      assert.equal((await ask('supplier', request)).body.error, 'express_ask_price_unavailable');
      check(await api('client', 'POST', '/express/drafts', { location, files: [request], supplierId: 'supplier',
        fulfillmentMode: 'pickup', acceptFirst: true }), 409);
    }
  });
}

test('A mixed Plans request is not askable while one file is priced; the unpriced size is asked alone and then both quote', { skip }, async t => {
  const { api, ask } = await setup(t, store => {
    store.settings.expressAskPriceVisible = true;
    store.settings.expressAskPriceAutoLive = true;
  });
  const setPlanPrice = async (order, pricesMinor) => check(await api('supplier', 'POST', `/orders/${order.id}/express/ask-price`, { pricesMinor }), 200);
  const first = check(await ask('supplier', plan, 'client', 'plans'), 201).order;
  const single = await setPlanPrice(first, { 'whiteprint:20x30:bw': { sheetMinor: 3500 } });
  const shopFor = async files => check(await api('client', 'POST', '/express/shops', { files, productType: 'plans', location,
    acceptFirst: true, fulfillmentMode: 'pickup' }), 200).shops.find(row => row.supplierId === 'supplier');
  assert.equal((await shopFor([plan])).quote.printingMinor, 21000);
  assert.equal((await shopFor([largerPlan])).askPrice, true);
  assert.equal((await shopFor([plan, largerPlan]))?.askPrice, undefined);
  assert.equal((await ask('supplier', [plan, largerPlan], 'client', 'plans')).body.error, 'express_ask_price_unavailable');
  const larger = check(await ask('supplier', largerPlan, 'client', 'plans'), 201).order;
  const saved = await setPlanPrice(larger, { 'whiteprint:24x36:bw': { sheetMinor: 4000 } });
  assert.notEqual(saved.listings[0].id, single.listings[0].id);
  const priced = await shopFor([plan, largerPlan]);
  assert.equal(priced?.askPrice, undefined);
  assert.equal(priced.quote.printingMinor, 45000);
  assert.equal((await ask('supplier', [plan, largerPlan], 'client', 'plans')).body.error, 'express_ask_price_unavailable');
});

// Hold the domain lock until every writer is waiting in PostgreSQL. Queue order
// lets the expiry test exercise both winners without depending on wall time.
async function queuedWrites(writes) {
  const gate = createDatabase(process.env);
  const pending = [];
  try {
    await gate.transaction(async () => {
      for (const write of writes) {
        pending.push(write());
        for (let poll = 0; ; poll++) {
          const { rowCount } = await gate.query(`SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
          if (rowCount >= pending.length) break;
          assert.ok(poll < 600, `expected ${pending.length} queued mutations, saw ${rowCount}`);
          await delay(25);
        }
      }
    });
    return await Promise.all(pending);
  } finally {
    await Promise.allSettled(pending);
    await gate.close();
  }
}

test('Concurrent clients and a retried send each produce one request, shop offer and push per client', { skip }, async t => {
  const { ask, db } = await setup(t, store => { store.settings.expressAskPriceVisible = true; });
  const options = { key: 'same-key-for-each-client' };
  const sendFirst = () => ask('supplier', document, 'client', 'documents', options);
  const sendSecond = () => ask('supplier', { ...document, fileId: 'review_art' }, 'other', 'documents', options);
  const responses = await queuedWrites([sendFirst, sendSecond, sendFirst]);
  const [first, second, replay] = responses.map(response => check(response, 201).order.id);
  assert.notEqual(first, second);
  assert.equal(first, replay);

  const store = await loadStore(db);
  assert.equal(store.orders.length, 2);
  for (const [orderId, clientId] of [[first, 'client'], [second, 'other']]) {
    const order = store.orders.find(row => row.id === orderId);
    assert.equal(order.clientId, clientId);
    assert.equal(order.supplierId, 'supplier');
    assert.equal(order.expressOrder.requestId, orderId);
    assert.equal(order.expressOrder.priceDiscussion.status, 'awaiting_prices');
    assert.equal(order.shopAcceptance.status, 'pending');
    assert.equal(order.shopAcceptance.deadlineAt, at(60));
    const offers = store.notifications.filter(row => row.orderId === orderId && row.type === 'shop_express_offer');
    assert.deepEqual(offers.map(row => [row.userId, row.expressOffer.askPrice]), [['supplier', true]]);
    const pushes = await db.query('SELECT device_id FROM notification_push_outbox WHERE notification_id=$1', [offers[0].id]);
    assert.deepEqual(pushes.rows, [{ device_id: 'ask_device_supplier' }]);
  }
});

for (const saveFirst of [true, false]) {
  test(`Saving prices races the one-minute expiry with the ${saveFirst ? 'save' : 'sweep'} queued first`, { skip }, async t => {
    const { db, ask } = await setup(t, store => {
      store.settings.expressAskPriceVisible = true;
      store.settings.expressAskPriceAutoLive = true;
    });
    const asked = check(await ask(), 201).order;
    const api = await apiForTest(t, domainClockEnv(at(59)));
    const save = () => api('supplier', 'POST', `/orders/${asked.id}/express/ask-price`, { pricesMinor: prices });
    const expire = () => sweepAt(db, at(60));
    const [response, expired] = saveFirst ? await queuedWrites([save, expire]) : (await queuedWrites([expire, save])).reverse();
    assert.equal(expired, !saveFirst);
    const store = await loadStore(db);
    const order = store.orders.find(row => row.id === asked.id);
    const discussion = order.expressOrder.priceDiscussion;
    const cards = await db.query("SELECT id FROM client_shop_chat_messages WHERE order_id=$1 AND system_event='price_offer'", [asked.id]);
    const savedListings = store.catalogItems.filter(row => row.templateData?.expressAskPrice);
    const notices = type => store.notifications.filter(row => row.orderId === asked.id && row.type === type);
    assert.equal(notices('express_ask_price_missed').filter(row => row.userId === 'supplier').length, saveFirst ? 0 : 1);
    assert.equal(notices('express_price_offer_sent').filter(row => row.userId === 'client').length, saveFirst ? 1 : 0);
    assert.equal(order.payments.initial.status, 'not_submitted');
    if (saveFirst) {
      const saved = check(response, 200);
      assert.equal(saved.listingStatus, 'live');
      assert.deepEqual(savedListings.map(row => row.id), [saved.listings[0].id]);
      assert.equal(savedListings[0].reviewStatus, 'approved');
      assert.deepEqual(savedListings[0].expressPricing.a4, { bw: 400, light: 700, full: 700 });
      assert.equal(order.shopAcceptance.status, 'discussing');
      assert.equal(discussion.status, 'price_sent');
      assert.equal(discussion.deadlineAt, at(359));
      assert.equal(discussion.offer.newPrice.printingMinor, 2400);
      assert.deepEqual(cards.rows, [{ id: discussion.offer.id }]);
    } else {
      assert.equal(check(response, 409).error, 'express_ask_price_closed');
      assert.deepEqual(savedListings, []);
      assert.deepEqual(cards.rows, []);
      assert.equal(order.shopAcceptance.status, 'withdrawn');
      assert.equal(discussion.status, 'timed_out');
      assert.equal(discussion.offer ?? null, null);
      assert.equal(order.expressOrder.reroute.status, 'discussion_choice');
    }
  });
}

test('At the deadline a pending save is refused before the timer commits the timeout and missed-job push', { skip }, async t => {
  const { saveParityApi } = await import('./fixtures/save-parity.js');
  const { db, ask } = await setup(t, store => {
    store.settings.expressAskPriceVisible = true;
    store.settings.expressAskPriceAutoLive = true;
  });
  const asked = check(await ask(), 201).order;
  const before = await loadStore(db);
  assert.equal(await acceptFirstWorkDue(db, at(59)), false);
  assert.equal(await acceptFirstWorkDue(db, at(60)), true);

  // This API's clock is at the deadline and its background timers are held.
  const clockAt = Date.parse(at(60));
  const api = await saveParityApi(t, false, { clockAt });
  const response = await api('supplier', 'POST', `/orders/${asked.id}/express/ask-price`, { pricesMinor: prices });
  assert.equal(check(response, 409).error, 'shop_acceptance_expired');
  const after = await loadStore(db);
  const order = after.orders.find(row => row.id === asked.id);
  const original = before.orders.find(row => row.id === asked.id);
  assert.equal(order.shopAcceptance.status, 'pending');
  assert.equal(order.expressOrder.priceDiscussion.status, 'awaiting_prices');
  assert.deepEqual(order.payments, original.payments);
  assert.deepEqual(order.paymentAllocations, original.paymentAllocations);
  assert.deepEqual(order.payoutMilestones, original.payoutMilestones);
  assert.equal(order.totalMinor, original.totalMinor);
  assert.deepEqual(after.catalogItems, before.catalogItems);
  const cards = await db.query("SELECT 1 FROM client_shop_chat_messages WHERE order_id=$1 AND system_event='price_offer'", [asked.id]);
  assert.equal(cards.rowCount, 0);

  // Run the server's real one-second sweep once, including its normal save and outbox write.
  let output = '';
  await saveParityApi(t, false, { clockAt, timer: 'sweepExpressAcceptFirst', onOutput: chunk => { output += chunk; } });
  const deadline = Date.now() + 10000;
  while (!output.includes('fixture_timer_completed') && Date.now() < deadline) await delay(25);
  assert.ok(output.includes('fixture_timer_completed'), output);

  const expired = await loadStore(db);
  const closed = expired.orders.find(row => row.id === asked.id);
  assert.equal(closed.expressOrder.priceDiscussion.status, 'timed_out');
  assert.equal(closed.expressOrder.reroute.status, 'discussion_choice');
  assert.equal(await acceptFirstWorkDue(db, at(60)), false);
  const missed = expired.notifications.filter(row => row.orderId === asked.id && row.type === 'express_ask_price_missed' && row.userId === 'supplier');
  assert.equal(missed.length, 1);
  const pushes = await db.query('SELECT device_id FROM notification_push_outbox WHERE notification_id=$1', [missed[0].id]);
  assert.deepEqual(pushes.rows, [{ device_id: 'ask_device_supplier' }]);
});

test('Disabling public visibility after a real client asks sends the saved prices to review', { skip }, async t => {
  const { api, ask, db, settings } = await setup(t, store => {
    store.settings.expressAskPriceVisible = true;
    store.settings.expressAskPriceAutoLive = true;
  });
  const asked = check(await ask(), 201).order;
  const changed = check(await settings({ expressAskPriceVisible: false }), 200).settings;
  assert.equal(changed.expressAskPriceVisible, false);
  assert.equal(changed.expressAskPriceAutoLive, true);
  const saved = check(await api('supplier', 'POST', `/orders/${asked.id}/express/ask-price`, { pricesMinor: prices }), 200);
  assert.equal(saved.listingStatus, 'pending_review');
  assert.equal(saved.expressOrder.priceDiscussion.offer, null);
  const current = await loadStore(db);
  const listing = current.catalogItems.find(row => row.id === saved.listings[0].id);
  assert.equal(listing.reviewStatus, 'pending');
  assert.equal(current.orders.find(row => row.id === asked.id).expressOrder.reroute.status, 'discussion_choice');
  const queue = check(await api('ops', 'GET', '/ops/catalog-reviews'), 200).items;
  assert.ok(queue.some(row => row.id === listing.id));
});

test('An agreed Ask price delivery matches normal Express fees, client total and shop earnings', { skip }, async t => {
  const { api: clientApi, db } = await setup(t, store => {
    store.settings.expressAskPriceVisible = true;
    store.settings.expressAskPriceAutoLive = true;
  });
  const request = { location, dropoff: { lat: 7.07, lng: 125.61, label: 'Delivery counter' }, fulfillmentMode: 'delivery',
    supplierId: 'supplier', acceptFirst: true, files: [{ ...document, copies: 6 }] };
  const asked = check(await clientApi('client', 'POST', '/express/ask-price', { ...request, looksRight: true }), 201).order;
  const path = `/orders/${asked.id}/express`;
  const api = await apiForTest(t, domainClockEnv(at(59)));
  const belowMinimum = await api('supplier', 'POST', `${path}/ask-price`, { pricesMinor: { documents: { bwMinor: 200, colourMinor: 700 } } });
  assert.equal(check(belowMinimum, 409).error, 'express_delivery_minimum_not_met');
  const pending = await loadStore(db);
  const open = pending.orders.find(row => row.id === asked.id);
  assert.equal(open.shopAcceptance.status, 'pending');
  assert.equal(open.shopAcceptance.deadlineAt, at(60));
  assert.equal(open.expressOrder.priceDiscussion.offer ?? null, null);
  assert.equal(pending.catalogItems.some(row => row.templateData?.expressAskPrice), false);
  const saved = check(await api('supplier', 'POST', `${path}/ask-price`, { pricesMinor: prices }), 200);
  const card = saved.expressOrder.priceDiscussion.offer;
  const agreed = check(await api('client', 'POST', `${path}/price-offer/respond`, { offerId: card.id, decision: 'agree' }), 200);

  // The newly published listing is now available to the ordinary priced path.
  const draft = check(await api('client', 'POST', '/express/drafts', request), 201);
  const normal = check(await api('client', 'POST', `/me/carts/${draft.cartId}/checkout`,
    { looksRight: true, expressConfirmation: draft.confirmation }), 201).order;
  const money = normal.expressOrder.money;
  // 18 pages at PHP 4 plus 20% is PHP 86.40, rounded up to 86.50 before the PHP 89 nearby fare.
  assert.equal(money.printingMinor, 7200);
  assert.equal(money.gridgoFeeMinor, 1450);
  assert.equal(money.deliveryFeeMinor, 8900);
  assert.equal(money.totalMinor, 17550);
  assert.equal(card.newPrice.printingMinor, money.printingMinor);
  assert.equal(card.newPrice.gridgoFeeMinor, money.gridgoFeeMinor);
  assert.equal(card.deliveryFeeMinor, money.deliveryFeeMinor);
  assert.equal(card.totalMinor, money.totalMinor);
  assert.deepEqual(agreed.expressOrder.money, money);

  const store = await loadStore(db);
  for (const orderId of [normal.id, asked.id]) {
    const order = store.orders.find(row => row.id === orderId);
    assert.equal(order.payments.initial.amountMinor, money.totalMinor);
    assert.equal(order.supplierPlatformPayoutMinor, money.printingMinor);
    assert.deepEqual(order.payoutMilestones.map(row => row.amountMinor), [money.printingMinor]);
    assert.deepEqual(Object.fromEntries(order.paymentAllocations.map(row => [row.component, row.amountMinor])),
      { supplier_principal: money.printingMinor, service_fee: money.gridgoFeeMinor, delivery_pass_through: money.deliveryFeeMinor });
  }
});

const suspension = { suspendedAt: AT, suspendedBy: 'ops', suspendReason: 'Temporary fixture suspension' };

// Replace the shop's fixture line with lines in the given states.
const lineStates = (store, supplierId, states) => {
  const base = store.supplierServices.find(row => row.id === `service_${supplierId}`);
  const lines = states.map(entry => typeof entry === 'string' ? { state: entry } : entry);
  store.supplierServices = store.supplierServices.filter(row => row.supplierId !== supplierId);
  store.supplierServiceFileFormats = store.supplierServiceFileFormats.filter(row => !row.supplierServiceId.startsWith(`service_${supplierId}`));
  store.catalogItems = store.catalogItems.filter(row => row.supplierId !== supplierId);
  store.catalogItemPhotos = store.catalogItemPhotos.filter(row => row.catalogItemId !== `item_${supplierId}`);
  lines.forEach(({ state, categoryCode = base.categoryCode }, index) => {
    const serviceId = `service_${supplierId}_${index}`;
    store.supplierServices.push({ ...base, id: serviceId, state, categoryCode, ...(state === 'suspended' ? suspension : {}) });
    store.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: 'pdf' });
  });
};
const stopRecord = (supplierId, cleared = false) => ({ supplierId, supplierServiceId: `service_${supplierId}_gone`, stoppedAt: AT, stoppedBy: 'ops',
  reason: 'Fixture stop', clearedAt: cleared ? at(60) : null, clearedBy: cleared ? 'ops' : null });

// Discovery and a direct send are observed independently, so a failing pin
// never hides the send. A refused send is a 409 that creates nothing.
async function askOutcome({ db, shops, ask }, product = 'documents') {
  const before = await loadStore(db);
  const pinned = product === 'documents' ? check(await shops(), 200).shops.some(row => row.askPrice && row.supplierId === 'supplier') : null;
  const sent = await ask('supplier', product === 'plans' ? plan : document, 'client', product);
  const after = await loadStore(db);
  const offers = store => store.notifications.filter(row => row.type === 'shop_express_offer').length;
  return { pinned, status: sent.status, error: sent.body.error ?? null,
    created: { orders: after.orders.length - before.orders.length, offers: offers(after) - offers(before) } };
}
const askable = (product = 'documents') => ({ pinned: product === 'documents' ? true : null, status: 201, error: null, created: { orders: 1, offers: 1 } });
const refused = (product = 'documents') => ({ pinned: product === 'documents' ? false : null, status: 409, error: 'express_ask_price_unavailable', created: { orders: 0, offers: 0 } });
const visible = store => { store.settings.expressAskPriceVisible = true; };

// A staff stop is shop-level: any suspended line or uncleared stop record
// takes the whole shop out of Ask price, whatever the product or category.
for (const [label, states, stops, expected, product = 'documents'] of [
  ['every line suspended', ['suspended', 'suspended'], [], refused],
  ['one live and one suspended line', ['live', 'suspended'], [], refused],
  ['a live line and a suspended line in another category', ['live', { state: 'suspended', categoryCode: 'document_publication' }], [], refused],
  ['a live line and a suspended line in another category', ['live', { state: 'suspended', categoryCode: 'document_publication' }], [], refused, 'plans'],
  ['a suspended line and a draft it added itself', ['suspended', 'draft'], [], refused],
  ['a stop that staff have not cleared and only live lines', ['live'], [stopRecord('supplier')], refused],
  ['a stop that staff have not cleared and only live lines', ['live'], [stopRecord('supplier')], refused, 'plans'],
  ['a stop that staff have not cleared and no lines', [], [stopRecord('supplier')], refused],
  // The backfill's unknown-time marker loads and blocks like any other stop.
  ['an unknown-time stop that staff have not cleared', ['live'],
    [{ ...stopRecord('supplier'), stoppedAt: '1970-01-01T00:00:00.000Z', stoppedBy: null, reason: null }], refused],
  ['a stop that staff have cleared', ['live'], [stopRecord('supplier', true)], askable],
  ['a live line while another shop is stopped', ['live'], [stopRecord('replacement')], askable],
  ['no service lines at all', [], [], askable],
  // Neither a shop's own drafts, pending lines nor withdrawals are a staff stop.
  ['only a line awaiting verification', ['pending_verification'], [], askable],
  ['a live line and a draft', ['live', 'draft'], [], askable],
  ['every line withdrawn by the shop itself', ['withdrawn'], [], askable],
]) {
  test(`Ask price pin and send for a shop with ${label}${product === 'documents' ? '' : ` (${product})`}`, { skip }, async t => {
    const context = await setup(t, store => {
      visible(store);
      lineStates(store, 'supplier', states);
      store.supplierServiceStops = stops;
    });
    assert.deepEqual(await askOutcome(context, product), expected(product));
  });
}

const staffStop = (api, serviceId) => api('ops', 'POST', `/supplier-services/${serviceId}/suspend`, { reason: 'Temporary fixture suspension' });
const ownLine = async (db, serviceId) => (await loadStore(db)).supplierServices.find(row => row.id === serviceId);
const deleteLine = async (api, db, serviceId) => check(await api('supplier', 'DELETE', `/me/supplier-services/${serviceId}`,
  { expectedVersion: (await ownLine(db, serviceId)).version || 1 }), 200);
const withoutListings = store => {
  visible(store);
  store.catalogItems = store.catalogItems.filter(row => row.id !== 'item_supplier');
  store.catalogItemPhotos = store.catalogItemPhotos.filter(row => row.catalogItemId !== 'item_supplier');
};
const stopRows = async db => (await db.query('SELECT supplier_id, supplier_service_id, stopped_by, cleared_by FROM supplier_service_stops ORDER BY supplier_id')).rows;
const shopMoves = {
  'deletes the line': (api, db, line) => deleteLine(api, db, line),
  'resubmits the line': async (api, db, line) => check(await api('supplier', 'POST', `/supplier-services/${line}/submit`, {}), 200),
  'resubmits and then deletes the line': async (api, db, line) => {
    check(await api('supplier', 'POST', `/supplier-services/${line}/submit`, {}), 200);
    await deleteLine(api, db, line);
  },
  'withdraws and resubmits the line': async (api, db, line) => {
    check(await api('supplier', 'POST', `/supplier-services/${line}/withdraw`, {}), 200);
    check(await api('supplier', 'POST', `/supplier-services/${line}/submit`, {}), 200);
  },
  'moves the line to another category': async (api, db, line) =>
    check(await api('supplier', 'PATCH', `/supplier-services/${line}`, { categoryCode: 'document_publication' }), 200),
  'adds a new draft line': async api => check(await api('supplier', 'POST', '/me/supplier-services', { categoryCode: 'document_publication', turnaroundHours: 2 }), 201),
};

// The shop's own line routes cannot lift a staff stop, whether staff recorded
// it (this API) or an older API only left the line suspended (a rollout).
for (const [move, run] of Object.entries(shopMoves)) {
  for (const recorded of [true, false]) {
    test(`A ${recorded ? 'recorded' : 'rollout'} staff stop holds when the shop ${move}`, { skip }, async t => {
      const context = await setup(t, store => {
        withoutListings(store);
        if (!recorded) lineStates(store, 'supplier', ['suspended']);
      });
      const { api, db } = context;
      const line = recorded ? 'service_supplier' : 'service_supplier_0';
      if (recorded) check(await staffStop(api, line), 200);
      else assert.deepEqual(await stopRows(db), []);
      await run(api, db, line);
      const rows = await stopRows(db);
      if (rows.length || move !== 'adds a new draft line') {
        assert.deepEqual(rows, [{ supplier_id: 'supplier', supplier_service_id: line, stopped_by: 'ops', cleared_by: null }]);
      }
      assert.deepEqual(await askOutcome(context), refused());
    });
  }
}

test('Staff making a line live again lifts the stop, and a later staff stop holds again', { skip }, async t => {
  const context = await setup(t, withoutListings);
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier'), 200);
  check(await api('supplier', 'POST', '/supplier-services/service_supplier/submit', {}), 200);
  assert.deepEqual(await askOutcome(context), refused());
  check(await api('ops', 'POST', '/supplier-services/service_supplier/verify', {}), 200);
  assert.deepEqual(await stopRows(db), [{ supplier_id: 'supplier', supplier_service_id: 'service_supplier', stopped_by: 'ops', cleared_by: 'ops' }]);
  assert.deepEqual(await askOutcome(context), askable());
  check(await staffStop(api, 'service_supplier'), 200);
  check(await api('supplier', 'POST', '/supplier-services/service_supplier/submit', {}), 200);
  assert.deepEqual(await stopRows(db), [{ supplier_id: 'supplier', supplier_service_id: 'service_supplier', stopped_by: 'ops', cleared_by: null }]);
  assert.deepEqual(await askOutcome(context), refused());
});

for (const [autoLive, shopMove] of [[true, null], [false, null], [true, 'draft'], [true, 'delete'], [false, 'delete']]) {
  test(`An open ask fails closed after a staff stop (auto-live ${autoLive ? 'on' : 'off'}${shopMove ? `, shop then ${shopMove === 'draft' ? 'adds a draft line' : 'deletes the line'}` : ''})`, { skip }, async t => {
    const { api, ask, db } = await setup(t, store => {
      withoutListings(store);
      store.settings.expressAskPriceAutoLive = autoLive;
    });
    const asked = check(await ask(), 201).order;
    check(await staffStop(api, 'service_supplier'), 200);
    if (shopMove === 'draft') check(await api('supplier', 'POST', '/me/supplier-services', { categoryCode: 'marketing_collateral', turnaroundHours: 2 }), 201);
    if (shopMove === 'delete') await deleteLine(api, db, 'service_supplier');
    const saves = async () => Number((await db.query(`SELECT count(*) FROM audit_log WHERE action = 'catalog_item.express_ask_price_saved'`)).rows[0].count);
    const mine = store => ({
      services: store.supplierServices.filter(row => row.supplierId === 'supplier').map(row => [row.id, row.state]),
      listings: store.catalogItems.filter(row => row.supplierId === 'supplier').map(row => [row.id, row.reviewStatus ?? null]),
    });
    const before = await loadStore(db);
    const answer = await api('supplier', 'POST', `/orders/${asked.id}/express/ask-price`, { pricesMinor: prices });
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.error, 'express_shop_unavailable');
    const after = await loadStore(db);
    assert.deepEqual(mine(after), mine(before));
    assert.equal(mine(after).services.some(([, state]) => state === 'live'), false);
    assert.equal(mine(after).listings.length, 0);
    assert.equal(await saves(), 0);
    const discussion = after.orders.find(row => row.id === asked.id).expressOrder.priceDiscussion;
    assert.equal(discussion.status, 'awaiting_prices');
    assert.equal(discussion.offer ?? null, null);
  });
}


// A shop that already sells Express Documents, priced per paper with separate
// light and full colour rates (the way the 5 Dec 2026 production listings are
// held). A3 stays unpriced, so an A3 ask still reaches the shop.
const tieredPricing = {
  a4: { bw: 300, light: 1000, full: 2000 },
  short: { bw: 300, light: 1000, full: 2000 },
  long: { bw: 400, light: 1200, full: 2400 },
};
const pricedDocuments = (autoLive, listing = {}) => store => {
  withoutListings(store);
  store.settings.expressAskPriceAutoLive = autoLive;
  const item = askPriceListing(store, 'supplier', expressPriceSettings('documents'), 'documents', document, { id, at: AT }, true);
  Object.assign(item, { expressPricing: structuredClone(tieredPricing), basePriceMinor: 300, ...listing });
  return item;
};
const documentListings = store => store.catalogItems.filter(row => row.supplierId === 'supplier' && row.subcategoryCode === 'document_printing'
  && row.templateData?.expressAskPrice !== 'a3');
const a3Listing = store => store.catalogItems.find(row => row.supplierId === 'supplier' && row.templateData?.expressAskPrice === 'a3');
const quoteFor = async (api, print) => check(await api('client', 'POST', '/express/shops', { files: [print], location,
  acceptFirst: true, fulfillmentMode: 'pickup' }), 200).shops.find(row => row.supplierId === 'supplier');
const long = { ...document, paper: 'long' };
const a3Ask = { ...document, paper: 'a3' };
const a3Prices = { a3: { bwMinor: 600, colourMinor: 900 } };
const answer = async (api, order, pricesMinor) => check(await api('supplier', 'POST', `/orders/${order.id}/express/ask-price`, { pricesMinor }), 200);
const sqlRows = async db => (await db.query(`SELECT catalog_item_id, paper_size, tier_code, price_minor::bigint AS price
  FROM supplier_catalog_express_prices ORDER BY 1, 2, 3`)).rows;
// A mixed request at a shop that already prices or keys part of it is not
// askable: no pin, a refused send, and nothing written.
async function notAskable({ api, ask, db }, files) {
  const before = { listings: documentListings(await loadStore(db)), rows: await sqlRows(db) };
  assert.equal((await quoteFor(api, files.at(-1)))?.askPrice, true, 'the unpriced part alone stays askable');
  const pins = check(await api('client', 'POST', '/express/shops', { files, location, acceptFirst: true, fulfillmentMode: 'pickup' }), 200).shops;
  assert.equal(pins.find(row => row.supplierId === 'supplier')?.askPrice, undefined);
  assert.equal(check(await ask('supplier', files), 409).error, 'express_ask_price_unavailable');
  const after = await loadStore(db);
  assert.deepEqual({ listings: documentListings(after), rows: await sqlRows(db) }, before);
  assert.equal(after.orders.length, 0);
}

test('Staff see the approved Ask price rates until a colour-only edit passes review', { skip }, async t => {
  const { api, db } = await setup(t, pricedDocuments(false));
  const [listing] = documentListings(await loadStore(db));
  const path = `/ops/catalog/items/${listing.id}`;
  const rates = structuredClone(tieredPricing);
  rates.a4.full = 2500;
  const draft = check(await api('supplier', 'PATCH', `/me/catalog-items/${listing.id}`, {
    expectedVersion: listing.version, expressPricing: rates,
  }), 200).item;
  assert.equal(draft.reviewStatus, 'pending');
  assert.equal(draft.basePriceMinor, listing.basePriceMinor);
  assert.deepEqual(draft.expressPricing, rates);
  assert.deepEqual(check(await api('ops', 'GET', path), 200).item.expressPricing, tieredPricing);
  check(await api('ops', 'POST', `/ops/catalog-reviews/${listing.id}/decision`, {
    expectedVersion: draft.version, status: 'approved',
  }), 200);
  assert.deepEqual(check(await api('admin', 'GET', path), 200).item.expressPricing, rates);
  check(await api('client', 'GET', `/catalog/items/${listing.id}`), 404);
});

test('Only the staff item read adds approved plan rates to a public listing', { skip }, async t => {
  const expressPricing = { plans: { whiteprint: { '20x30': { bw: 3000, colour: 5000 } } } };
  const { api } = await setup(t, store => {
    store.supplierServices.find(row => row.supplierId === 'supplier').categoryCode = 'specialized_prototyping';
    Object.assign(store.catalogItems.find(row => row.id === 'item_supplier'), {
      subcategoryCode: 'blueprint_cad_plotting', express: true, expressPricing,
    });
  });
  const path = '/catalog/items/item_supplier';
  for (const actor of [null, 'client', 'ops']) {
    const published = check(await api(actor, 'GET', path), 200).item;
    assert.equal(Object.hasOwn(published, 'expressPricing'), false);
  }
  assert.deepEqual(check(await api('ops', 'GET', `/ops${path}`), 200).item.expressPricing, expressPricing);
  for (const actor of ['client', 'supplier']) check(await api(actor, 'GET', `/ops${path}`), 403);
});

test('Staff see null while the first Express rates on a live listing await approval', { skip }, async t => {
  const { api } = await setup(t, store => {
    store.supplierServices.find(row => row.supplierId === 'supplier').categoryCode = 'specialized_prototyping';
    store.catalogItems.find(row => row.id === 'item_supplier').subcategoryCode = 'blueprint_cad_plotting';
  });
  const path = '/ops/catalog/items/item_supplier';
  const own = check(await api('supplier', 'GET', '/me/catalog-items/item_supplier'), 200).item;
  assert.equal(Object.hasOwn(own, 'expressPricing'), false);
  assert.equal(check(await api('ops', 'GET', path), 200).item.expressPricing, null);
  const expressPricing = { plans: { whiteprint: { '20x30': { bw: 3000, colour: 5000 } } } };
  const draft = check(await api('supplier', 'PATCH', '/me/catalog-items/item_supplier', {
    expectedVersion: own.version, expressPricing,
  }), 200).item;
  assert.equal(draft.reviewStatus, 'pending');
  assert.deepEqual(draft.expressPricing, expressPricing);
  assert.equal(check(await api('ops', 'GET', path), 200).item.expressPricing, null);
});

for (const autoLive of [true, false]) {
  const mode = `auto-live ${autoLive ? 'on' : 'off'}`;

  test(`An A3 ask at a shop with Documents prices creates its own listing and leaves the Documents rows alone (${mode})`, { skip }, async t => {
    const { api, ask, db } = await setup(t, store => { visible(store); pricedDocuments(autoLive)(store); });
    const before = { listings: documentListings(await loadStore(db)), rows: await sqlRows(db) };
    const saved = await answer(api, check(await ask('supplier', a3Ask), 201).order, a3Prices);
    assert.equal(saved.listingStatus, autoLive ? 'live' : 'pending_review');
    const after = await loadStore(db);
    assert.deepEqual(documentListings(after), before.listings);
    assert.deepEqual((await sqlRows(db)).filter(row => row.catalog_item_id !== a3Listing(after).id), before.rows);
    assert.deepEqual(a3Listing(after).expressPricing, { a3: { bw: 600, light: 900, full: 900 } });
    assert.equal((await quoteFor(api, document)).quote.printingMinor, 1800);
    assert.equal((await quoteFor(api, long)).quote.printingMinor, 2400);
  });

  test(`An answer writes nothing when the request's listing became established after the ask (${mode})`, { skip }, async t => {
    const { api, ask, db, settings } = await setup(t, store => { visible(store); withoutListings(store); store.settings.expressAskPriceAutoLive = true; });
    const first = check(await ask('supplier', a3Ask), 201).order;
    const second = check(await ask('supplier', a3Ask), 201).order;
    assert.equal((await answer(api, first, a3Prices)).listingStatus, 'live');
    if (!autoLive) check(await settings({ expressAskPriceAutoLive: false }), 200);
    const before = await loadStore(db);
    const saved = await answer(api, second, { a3: { bwMinor: 1000, colourMinor: 2000 } });
    assert.equal(saved.listingStatus, 'unchanged');
    assert.deepEqual(saved.listings, []);
    assert.equal(saved.expressOrder.priceDiscussion.offer, null);
    const after = await loadStore(db);
    assert.deepEqual(a3Listing(after), a3Listing(before));
    const added = after.notifications.filter(row => !before.notifications.some(old => old.id === row.id));
    assert.deepEqual(added.filter(row => ['express_ask_price_missed', 'catalog_review_pending', 'catalog_review_decided'].includes(row.type)), []);
    assert.equal(added.find(row => row.userId === 'client' && row.type === 'express_price_declined').title, 'The shop can’t send a price yet');
    const saves = await db.query(`SELECT count(*)::int AS count FROM audit_log WHERE action = 'catalog_item.express_ask_price_saved'`);
    assert.equal(saves.rows[0].count, 1);
  });
}

// Every review round's overwrite came from a mixed request; none is askable.
for (const [label, configure, files] of [
  ['A4 is priced', () => {}, [document, a3Ask]],
  ['Long colour sells at the option price from a partial row', item => { item.expressPricing.long = { bw: 400, light: 1200 }; },
    [{ ...long, colour: 'colour' }, a3Ask]],
  ['Long sells only duplex, at the option price plus the sides modifier', (item, store) => {
    delete item.expressPricing.long;
    const group = { id: 'cog_sides', catalogItemId: item.id, name: 'Sides', kind: 'spec', required: true, sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT };
    store.catalogOptionGroups.push(group);
    store.catalogOptions.push({ id: 'cop_sides', optionGroupId: group.id, label: 'Back-to-back', priceModifierMinor: 100, active: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
  }, [{ ...long, sides: 'two' }, { ...a3Ask, sides: 'two' }]],
  ['a regular untagged listing prices A4 and the Ask price listing has Express off', (item, store) => {
    const regular = structuredClone(item);
    Object.assign(regular, { id: 'item_regular_documents', templateData: null });
    store.catalogItems.push(regular);
    for (const group of store.catalogOptionGroups.filter(row => row.catalogItemId === item.id)) {
      store.catalogOptionGroups.push({ ...group, id: `${group.id}_regular`, catalogItemId: regular.id });
      store.catalogOptions.push(...store.catalogOptions.filter(row => row.optionGroupId === group.id)
        .map(option => ({ ...option, id: `${option.id}_regular`, optionGroupId: `${group.id}_regular` })));
    }
    item.express = false;
  }, [document, a3Ask]],
  ['the Ask price listing has Express off', item => { item.express = false; }, [document, a3Ask]],
]) {
  test(`A mixed request is not askable when ${label}`, { skip }, async t => {
    const context = await setup(t, store => { visible(store); configure(pricedDocuments(true)(store), store); });
    await notAskable(context, files);
  });
}

test('A private Catalogue edit does not make an approved product look new: the mixed request is refused and nothing is duplicated', { skip }, async t => {
  const context = await setup(t, store => { visible(store); pricedDocuments(true)(store); });
  const { api, db } = context;
  const [listing] = documentListings(await loadStore(db));
  const edited = check(await api('supplier', 'PATCH', `/me/catalog-items/${listing.id}`, { expectedVersion: listing.version, pricingUnit: 'per_unit' }), 200).item;
  assert.equal(edited.reviewStatus, 'pending');
  const before = documentListings(await loadStore(db));
  assert.equal(before[0].approvedSnapshot.item.pricingUnit, 'per_page');
  assert.equal((await quoteFor(api, document)).quote.printingMinor, 1800);
  await notAskable(context, [document, a3Ask]);
  assert.deepEqual(documentListings(await loadStore(db)), before);
});

test('An answer updates only the shop\'s own earlier unapproved answer', { skip }, async t => {
  const { api, ask, db } = await setup(t, store => { visible(store); withoutListings(store); });
  const first = await answer(api, check(await ask(), 201).order, { documents: { bwMinor: 400, colourMinor: 700 } });
  assert.equal(first.listingStatus, 'pending_review');
  const saved = await answer(api, check(await ask('supplier', long), 201).order, { documents: { bwMinor: 500, colourMinor: 1500 } });
  assert.equal(saved.listingStatus, 'pending_review');
  assert.deepEqual(saved.listings.map(row => row.id), first.listings.map(row => row.id));
  const [draft] = documentListings(await loadStore(db));
  assert.deepEqual(draft.expressPricing, { a4: { bw: 400, light: 700, full: 700 }, short: { bw: 400, light: 700, full: 700 },
    long: { bw: 500, light: 1500, full: 1500 } });
  assert.equal(draft.approvedSnapshot ?? null, null);
  assert.equal((await quoteFor(api, long)).quote, undefined);
});

test('The file-aware map groups files under the request\'s product type, as the direct send does', { skip }, async t => {
  const { api, ask } = await setup(t, store => { visible(store); withoutListings(store); });
  const files = [{ ...document, productType: 'not_a_product' }];
  const pins = check(await api('client', 'POST', '/express/shops', { files, productType: 'documents', location, acceptFirst: true, fulfillmentMode: 'pickup' }), 200).shops;
  assert.equal(pins.find(row => row.supplierId === 'supplier')?.askPrice, true);
  check(await ask('supplier', files), 201);
});

for (const autoLive of [true, false]) {
  test(`An answer writes nothing when staff approve a regular listing that quotes part of the request after the send (auto-live ${autoLive ? 'on' : 'off'})`, { skip }, async t => {
    // The shop's regular, untagged Documents listing waits for its first review.
    const { api, ask, db } = await setup(t, store => {
      visible(store);
      const regular = Object.assign(pricedDocuments(autoLive)(store), { templateData: null, reviewStatus: 'pending' });
      store.catalogItemPhotos.push({ catalogItemId: regular.id, fileId: 'photo_supplier', sortOrder: 0, createdAt: AT });
    });
    const asked = check(await ask('supplier', [document, a3Ask]), 201).order;
    const [regular] = documentListings(await loadStore(db));
    check(await api('ops', 'POST', `/ops/catalog-reviews/${regular.id}/decision`,
      { expectedVersion: regular.version, status: 'approved', photosUnbranded: true }), 200);
    assert.equal((await quoteFor(api, document)).quote.printingMinor, 1800);
    assert.equal(check(await ask('supplier', [document, a3Ask]), 409).error, 'express_ask_price_unavailable');
    const before = await loadStore(db);
    const rows = await sqlRows(db);
    const saved = await answer(api, asked, { documents: { bwMinor: 500, colourMinor: 700 }, ...a3Prices });
    assert.equal(saved.listingStatus, 'unchanged');
    assert.deepEqual(saved.listings, []);
    assert.equal(saved.expressOrder.priceDiscussion.offer, null);
    const after = await loadStore(db);
    assert.deepEqual(after.catalogItems, before.catalogItems);
    assert.deepEqual(await sqlRows(db), rows);
    assert.equal((await quoteFor(api, document)).quote.printingMinor, 1800);
    const added = after.notifications.filter(row => !before.notifications.some(old => old.id === row.id));
    assert.deepEqual(added.filter(row => ['express_ask_price_missed', 'catalog_review_pending', 'catalog_review_decided'].includes(row.type)), []);
    assert.equal(added.find(row => row.userId === 'client' && row.type === 'express_price_declined').title, 'The shop can’t send a price yet');
  });
}

for (const autoLive of [true, false]) {
  test(`An ask sent before the server kept its selection expires at answer time without writing (auto-live ${autoLive ? 'on' : 'off'})`, { skip }, async t => {
    const { api, ask, db } = await setup(t, store => { visible(store); withoutListings(store); store.settings.expressAskPriceAutoLive = autoLive; });
    // A prepared (version 2) Plans selection and a Documents selection, each
    // stored the way the previous release stored them: without the snapshot.
    const asks = [check(await ask('supplier', plan, 'client', 'plans'), 201).order, check(await ask('supplier', [document, a3Ask]), 201).order];
    await db.transaction(async () => {
      const current = await loadStore(db);
      for (const order of current.orders) delete order.expressOrder.askPriceRequest;
      await saveStore(db, current);
    });
    for (const [order, pricesMinor] of [[asks[0], { 'whiteprint:20x30:bw': { sheetMinor: 3500 } }],
      [asks[1], { documents: { bwMinor: 500, colourMinor: 700 }, ...a3Prices }]]) {
      const before = await loadStore(db);
      const rows = await sqlRows(db);
      const saved = await answer(api, order, pricesMinor);
      assert.equal(saved.listingStatus, 'unchanged');
      assert.deepEqual(saved.listings, []);
      assert.equal(saved.expressOrder.priceDiscussion.offer, null);
      const after = await loadStore(db);
      assert.deepEqual(after.catalogItems, before.catalogItems);
      assert.deepEqual(await sqlRows(db), rows);
      const added = after.notifications.filter(row => !before.notifications.some(old => old.id === row.id));
      assert.equal(added.find(row => row.userId === 'client' && row.orderId === order.id && row.type === 'express_price_declined').title,
        'The shop can’t send a price yet');
    }
  });
}
