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
import { clearServiceStop, recordServiceStop } from '../src/service-stops.js';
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
  assert.equal(first.expressOrder.priceDiscussion.offer, null);
  assert.equal(check(await api('client', 'GET', `/orders/${asked.id}`), 200).order.expressOrder.reroute.status, 'discussion_map');
  const pending = check(await api('ops', 'GET', '/ops/catalog-reviews'), 200).items.find(item => item.id === first.listings[0].id);
  assert.deepEqual(pending.reviewBlockers, []);
  assert.deepEqual(pending.expressPricing, { plans: { whiteprint: { '20x30': { bw: 3500 } } } });
  assert.equal(check(await api('ops', 'GET', '/ops/shops/map-visibility?product=plans&noPricesYet=true'), 200).shops.length, 2);
  assert.equal((await loadStore(db)).notifications.some(row => row.orderId === asked.id && row.type === 'express_ask_price_missed'), false);

  check(await settings({ expressAskPriceAutoLive: true }), 200);
  const second = check(await ask('supplier', plan, 'client', 'plans'), 201).order;
  const secondPath = `/orders/${second.id}/express`;
  const updated = check(await api('supplier', 'POST', `${secondPath}/ask-price`, {
    pricesMinor: { 'whiteprint:20x30:bw': { sheetMinor: 3600 } } }), 200);
  assert.equal(updated.listings[0].id, first.listings[0].id);
  assert.equal(updated.expressOrder.priceDiscussion.offer.newPrice.printingMinor, 21600);
  const disagreed = check(await api('client', 'POST', `${secondPath}/price-offer/respond`,
    { offerId: updated.expressOrder.priceDiscussion.offer.id, decision: 'disagree' }), 200);
  assert.equal(disagreed.expressOrder.reroute.status, 'discussion_map');
  const shopsIndex = '/ops/shops/map-visibility?product=plans&noPricesYet=true';
  for (const actor of ['ops','admin']) assert.deepEqual(check(await api(actor,'GET',shopsIndex),200).shops.map(row => row.supplierId), ['replacement']);
  for (const actor of ['client','supplier']) check(await api(actor,'GET',shopsIndex),403);
  const revised = check(await api('supplier', 'PATCH', `/me/catalog-items/${updated.listings[0].id}`, {
    expectedVersion: updated.listings[0].version, expressPricing: { plans: { whiteprint: { '20x30': { bw: 3700 } } } },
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

test('Not now and expiry share the no-deal choices and queue the missed-job push', { skip }, async t => {
  const { api, db, ask } = await setup(t, store => { store.settings.expressAskPriceVisible = true; });
  const first = check(await ask(), 201).order;
  const second = check(await ask('replacement'), 201).order;
  const firstPath = `/orders/${first.id}/express`;
  check(await api('supplier', 'POST', `${firstPath}/ask-price/not-now`, {}), 200);
  const choice = check(await api('client', 'GET', `/orders/${first.id}`), 200).order.expressOrder.reroute;
  assert.equal(choice.status, 'discussion_choice');
  assert.equal(choice.samePriceAvailable, false);
  assert.equal(check(await api('client', 'POST', `${firstPath}/reroute`, { action: 'same_price' }), 200).expressOrder.reroute.status, 'discussion_map');

  assert.equal(await sweepAt(db, at(60)), true);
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


for (const autoLive of [true, false]) {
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

test('A mixed Plans request stays on the map and becomes a quote when separate listings cover every file', { skip }, async t => {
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
  assert.equal((await shopFor([plan, largerPlan]))?.askPrice, true);
  const mixed = check(await ask('supplier', [plan, largerPlan], 'client', 'plans'), 201).order;
  const form = check(await api('supplier', 'GET', `/orders/${mixed.id}/express/ask-price`), 200);
  assert.deepEqual(form.priceGroups.map(group => [group.key, group.valuesMinor.sheetMinor]),
    [['whiteprint:20x30:bw', 3500], ['whiteprint:24x36:bw', null]]);
  const saved = await setPlanPrice(mixed, { 'whiteprint:20x30:bw': { sheetMinor: 3500 }, 'whiteprint:24x36:bw': { sheetMinor: 4000 } });
  assert.equal(saved.listings[0].id, single.listings[0].id);
  assert.notEqual(saved.listings[0].id, saved.listings[1].id);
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

// Replace the shop's fixture line with the given lines. A line may carry
// listings (subcategory codes) to give it a product-family scope.
const lineStates = (store, supplierId, states) => {
  const base = store.supplierServices.find(row => row.id === `service_${supplierId}`);
  const lines = states.map(entry => typeof entry === 'string' ? { state: entry } : entry);
  store.supplierServices = store.supplierServices.filter(row => row.supplierId !== supplierId);
  store.supplierServiceFileFormats = store.supplierServiceFileFormats.filter(row => !row.supplierServiceId.startsWith(`service_${supplierId}`));
  store.catalogItems = store.catalogItems.filter(row => row.supplierId !== supplierId);
  store.catalogItemPhotos = store.catalogItemPhotos.filter(row => row.catalogItemId !== `item_${supplierId}`);
  lines.forEach(({ state, categoryCode = base.categoryCode, listings = [], published = false }, index) => {
    const serviceId = `service_${supplierId}_${index}`;
    store.supplierServices.push({ ...base, id: serviceId, state, categoryCode, ...(state === 'suspended' ? suspension : {}) });
    store.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: 'pdf' });
    listings.forEach((subcategoryCode, position) => store.catalogItems.push({ id: `item_${serviceId}_${position}`, supplierId,
      supplierServiceId: serviceId, subcategoryCode, name: 'Fixture listing', description: '', basePriceMinor: 1000, pricingUnit: 'per_unit',
      turnaroundMode: 'inherit', fileFormatMode: 'inherit', active: true, reviewStatus: published ? 'approved' : 'pending', sortOrder: position, version: 1, createdAt: AT, updatedAt: AT }));
  });
};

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

for (const [label, states, expected, product = 'documents', extra] of [
  ['every line suspended', ['suspended', 'suspended'], refused],
  ['every line suspended or withdrawn', ['suspended', 'withdrawn'], refused],
  ['suspended lines plus a draft it added itself', ['suspended', 'draft'], refused],
  ['one live and one suspended line', ['live', 'suspended'], askable],
  ['no service lines at all', [], askable],
  ['only a line awaiting verification and no staff stop', ['pending_verification'], askable],
  // Staff stopped the document line; another live line must not unlock Documents.
  ['a live line and a suspended document line', ['live', { state: 'suspended', categoryCode: 'document_publication' }], refused],
  // A live line overrides a stop only for the families its published listings name.
  ['a live document line with a published Documents listing and a suspended one', [{ state: 'live', categoryCode: 'document_publication', listings: ['document_printing'], published: true },
    { state: 'suspended', categoryCode: 'document_publication' }], askable],
  ['a live document line with no published listing and a suspended one', [{ state: 'live', categoryCode: 'document_publication' }, { state: 'suspended', categoryCode: 'document_publication' }], refused],
  ['a live Booklets line with an unreviewed Documents listing and a suspended Documents line', [
    { state: 'live', categoryCode: 'document_publication', listings: ['booklets'], published: true },
    { state: 'suspended', categoryCode: 'document_publication', listings: ['document_printing'] }], refused, 'documents', store => {
    store.catalogItems.push({ ...store.catalogItems.find(row => row.id === 'item_service_supplier_0_0'), id: 'item_unreviewed', subcategoryCode: 'document_printing', reviewStatus: 'pending' });
  }],
  // A draft or pending line is not a staff stop, so it never removes a first-use shop.
  ['a live line and a draft scoped to Booklets', ['live', { state: 'draft', categoryCode: 'document_publication', listings: ['booklets'] }], askable],
  ['a live line and a broad draft document line', ['live', { state: 'draft', categoryCode: 'document_publication' }], askable],
  ['a live line and a pending 3D line', ['live', { state: 'pending_verification', categoryCode: 'specialized_prototyping', listings: ['three_d_printing_scale_models'] }], askable, 'plans'],
  // A stop and the live line that may override it are judged on the same product family.
  ['a live Booklets-only line and a suspended Documents line', [{ state: 'live', categoryCode: 'document_publication', listings: ['booklets'], published: true },
    { state: 'suspended', categoryCode: 'document_publication', listings: ['document_printing'] }], refused],
  // With no stop record (an older API's suspension), the shop could have changed
  // the line's listings since, so the suspension covers its whole category.
  ['a live line and an unrecorded suspended Booklets-only line', ['live', { state: 'suspended', categoryCode: 'document_publication', listings: ['booklets'] }], refused],
  ['a live document line with no published listing and a suspended Documents line', [{ state: 'live', categoryCode: 'document_publication' },
    { state: 'suspended', categoryCode: 'document_publication', listings: ['document_printing'] }], refused],
]) {
  test(`Ask price pin and send for a shop with ${label}${product === 'documents' ? '' : ` (${product})`}`, { skip }, async t => {
    const context = await setup(t, store => {
      visible(store);
      lineStates(store, 'supplier', states);
      extra?.(store);
    });
    assert.deepEqual(await askOutcome(context, product), expected(product));
  });
}

// The shop's own line routes cannot erase a staff stop.
const staffStop = (api, serviceId) => api('ops', 'POST', `/supplier-services/${serviceId}/suspend`, { reason: 'Temporary fixture suspension' });
const ownLine = async (db, serviceId) => (await loadStore(db)).supplierServices.find(row => row.id === serviceId);
const deleteLine = async (api, db, serviceId) => check(await api('supplier', 'DELETE', `/me/supplier-services/${serviceId}`,
  { expectedVersion: (await ownLine(db, serviceId)).version || 1 }), 200);
const withoutListings = store => {
  visible(store);
  store.catalogItems = store.catalogItems.filter(row => row.id !== 'item_supplier');
  store.catalogItemPhotos = store.catalogItemPhotos.filter(row => row.catalogItemId !== 'item_supplier');
};

test('A staff stop survives the shop deleting the stopped line', { skip }, async t => {
  const context = await setup(t, withoutListings);
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier'), 200);
  await deleteLine(api, db, 'service_supplier');
  assert.equal((await loadStore(db)).supplierServices.some(row => row.supplierId === 'supplier'), false);
  assert.deepEqual(await askOutcome(context), refused());
});

test('A staff stop survives the shop resubmitting the line and then deleting it', { skip }, async t => {
  const context = await setup(t, withoutListings);
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier'), 200);
  check(await api('supplier', 'POST', '/supplier-services/service_supplier/submit', {}), 200);
  assert.equal((await ownLine(db, 'service_supplier')).state, 'pending_verification');
  assert.deepEqual(await askOutcome(context), refused());
  await deleteLine(api, db, 'service_supplier');
  assert.deepEqual(await askOutcome(context), refused());
});

test('A staff stop keeps its category when the shop moves the stopped line to another category', { skip }, async t => {
  const context = await setup(t, store => {
    visible(store);
    lineStates(store, 'supplier', ['live', { state: 'live', categoryCode: 'document_publication' }]);
  });
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier_1'), 200);
  check(await api('supplier', 'PATCH', '/supplier-services/service_supplier_1', { categoryCode: 'marketing_collateral' }), 200);
  assert.equal((await ownLine(db, 'service_supplier_1')).categoryCode, 'marketing_collateral');
  assert.deepEqual(await askOutcome(context), refused());
});

test('A staff stop of a Booklets-only line keeps its Booklets scope and leaves Documents askable', { skip }, async t => {
  const context = await setup(t, store => {
    visible(store);
    lineStates(store, 'supplier', ['live', { state: 'live', categoryCode: 'document_publication', listings: ['booklets'], published: true }]);
  });
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier_1'), 200);
  assert.deepEqual((await db.query('SELECT id, subcategory_codes FROM supplier_service_stops')).rows,
    [{ id: 'service_supplier_1:document_publication', subcategory_codes: ['booklets'] }]);
  assert.deepEqual(await askOutcome(context), askable());
});

test('A second staff stop after the shop moves the line keeps the first stop', { skip }, async t => {
  const context = await setup(t, store => {
    visible(store);
    lineStates(store, 'supplier', ['live', { state: 'live', categoryCode: 'document_publication' }]);
  });
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier_1'), 200);
  check(await api('supplier', 'POST', '/supplier-services/service_supplier_1/submit', {}), 200);
  check(await api('supplier', 'PATCH', '/supplier-services/service_supplier_1', { categoryCode: 'marketing_collateral' }), 200);
  check(await staffStop(api, 'service_supplier_1'), 200);
  assert.deepEqual((await db.query('SELECT id FROM supplier_service_stops WHERE cleared_at IS NULL ORDER BY id')).rows.map(row => row.id),
    ['service_supplier_1:document_publication', 'service_supplier_1:marketing_collateral']);
  assert.deepEqual(await askOutcome(context), refused());
});

test('A new staff stop after staff made the line live again holds again', { skip }, async t => {
  const context = await setup(t, withoutListings);
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier'), 200);
  check(await api('ops', 'POST', '/supplier-services/service_supplier/verify', {}), 200);
  check(await staffStop(api, 'service_supplier'), 200);
  check(await api('supplier', 'POST', '/supplier-services/service_supplier/submit', {}), 200);
  assert.deepEqual((await db.query('SELECT id, cleared_at FROM supplier_service_stops')).rows,
    [{ id: 'service_supplier:marketing_collateral', cleared_at: null }]);
  assert.deepEqual(await askOutcome(context), refused());
});

// A line an older API suspended without a stop record (during a rollout) is
// captured before the shop's own routes take it out of suspension.
for (const shopMove of ['resubmits', 'withdraws', 'deletes', 'moves']) {
  test(`A suspension without a stop record is kept when the shop ${shopMove} the line`, { skip }, async t => {
    const context = await setup(t, store => {
      visible(store);
      lineStates(store, 'supplier', shopMove === 'moves' ? ['live', { state: 'suspended', categoryCode: 'document_publication' }] : ['suspended']);
    });
    const { api, db } = context;
    const line = shopMove === 'moves' ? 'service_supplier_1' : 'service_supplier_0';
    assert.equal((await db.query('SELECT count(*)::int AS n FROM supplier_service_stops')).rows[0].n, 0);
    if (shopMove === 'resubmits') check(await api('supplier', 'POST', `/supplier-services/${line}/submit`, {}), 200);
    if (shopMove === 'withdraws') check(await api('supplier', 'POST', `/supplier-services/${line}/withdraw`, {}), 200);
    if (shopMove === 'deletes') await deleteLine(api, db, line);
    if (shopMove === 'moves') check(await api('supplier', 'PATCH', `/supplier-services/${line}`, { categoryCode: 'marketing_collateral' }), 200);
    const category = shopMove === 'moves' ? 'document_publication' : 'marketing_collateral';
    // Recorded for the whole category: the line's listings may have changed since.
    assert.deepEqual((await db.query('SELECT id, stopped_by, subcategory_codes FROM supplier_service_stops')).rows,
      [{ id: `${line}:${category}`, stopped_by: 'ops', subcategory_codes: null }]);
    if (shopMove === 'withdraws') check(await api('supplier', 'POST', `/supplier-services/${line}/submit`, {}), 200);
    assert.deepEqual(await askOutcome(context), refused());
  });
}

test('Renewing a stop that still holds widens its scope and never narrows it', () => {
  const store = { taxonomy: defaultTaxonomy(), catalogItems: [], supplierServiceStops: [] };
  const line = { id: 'line', supplierId: 'shop', categoryCode: 'document_publication' };
  store.catalogItems.push({ supplierServiceId: 'line', subcategoryCode: 'document_printing' });
  recordServiceStop(store, line, { at: AT, actorId: 'ops', reason: 'First' });
  store.catalogItems = [{ supplierServiceId: 'line', subcategoryCode: 'booklets' }];
  recordServiceStop(store, line, { at: at(60), actorId: 'ops', reason: 'Second' });
  assert.deepEqual(store.supplierServiceStops.map(row => [row.id, row.subcategoryCodes, row.stoppedAt, row.reason]),
    [['line:document_publication', ['booklets', 'document_printing'], AT, 'First']]);
  store.catalogItems = [];
  recordServiceStop(store, line, { at: at(120), actorId: 'ops', reason: 'Third' });
  assert.equal(store.supplierServiceStops[0].subcategoryCodes, null);
  clearServiceStop(store, line, { at: at(180), actorId: 'ops' });
  recordServiceStop(store, line, { at: at(240), actorId: 'ops', reason: 'After restore' });
  assert.deepEqual(store.supplierServiceStops.map(row => [row.subcategoryCodes, row.stoppedAt, row.reason, row.clearedAt]),
    [[null, at(240), 'After restore', null]]);
});

test('Staff making the stopped line live again clears the stop', { skip }, async t => {
  const context = await setup(t, withoutListings);
  const { api, db } = context;
  check(await staffStop(api, 'service_supplier'), 200);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM supplier_service_stops WHERE cleared_at IS NULL')).rows[0].n, 1);
  check(await api('ops', 'POST', '/supplier-services/service_supplier/verify', {}), 200);
  assert.deepEqual((await db.query('SELECT id, cleared_by FROM supplier_service_stops')).rows,
    [{ id: 'service_supplier:marketing_collateral', cleared_by: 'ops' }]);
  assert.deepEqual(await askOutcome(context), askable());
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
