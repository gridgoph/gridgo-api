import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase, DOMAIN_MUTATION_LOCK } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { directOrderDecision } from '../src/big-orders.js';
import { previewServices } from '../src/big-order-preview.js';

import { PAPER_PREVIEW } from '../src/paper-eligibility.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { acceptFirstWorkDue, sweepAcceptFirst } from '../src/express-accept-first.js';
import { shopMoneyBalances } from '../src/shop-money.js';
import { verificationSummary } from '../src/supplier-verification.js';
import { analysisKey } from '../src/colour-analysis.js';
import { expressPrintRequest } from '../src/express-print.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const resetTables = 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE';

test.after(async () => {
  if (skip) return;
  // The next suite may supply its own taxonomy IDs for the same category codes.
  const db = createDatabase(process.env);
  try { await resetDatabase(db, resetTables); } finally { await db.close(); }
});
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();

async function setup(t, { startAt = AT, productType = 'documents', paper = 'a4', paperBySupplier = {}, basePriceMinor = 300, copies = 1, configure, initialFile, initialFiles, askPrice = false, shareFile = false, additionalSuppliers = [] } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, resetTables);
  const store = fixture({ additionalSuppliers });
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  const plans = productType === 'plans';
  for (const service of store.supplierServices) service.categoryCode = plans ? 'specialized_prototyping' : 'document_publication';
  for (const item of store.catalogItems) {
    Object.assign(item, { subcategoryCode: plans ? 'blueprint_cad_plotting' : 'document_printing', express: true,
      pricingUnit: plans ? 'per_unit' : 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor });
    const listedPaper = paperBySupplier[item.supplierId] ?? (plans || paper === 'a3' ? paper : null);
    if (listedPaper) {
      const size = listedPaper.toUpperCase();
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
  for (const name of ['new_art', 'third_art', 'fourth_art']) {
    store.files.push({ ...structuredClone(store.files.find(row => row.fileId === 'discussion_art')),
      fileId: name, objectKey: 'client/' + name + '.pdf', originalFilename: name + '.pdf' });
  }
  store.settings.expressFileReplacementEnabled = true;
  store.settings.expressFileReplacementScopedReadsEnabled = true;
  store.settings.expressFileReplacementDirectUrlsDrainUntil = at(-1);
  store.files.push({ ...structuredClone(store.files.find(row => row.fileId === 'discussion_art')),
    fileId: 'review_payment', purpose: 'payment_proof', objectKey: 'client/review-payment.jpg' });
  configure?.(store);
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => startAt });
  const input = { acceptFirst: true, productType, supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
    files: initialFiles ?? [initialFile ?? file('discussion_art', undefined, paper, copies)] };
  let placed;
  if (askPrice) placed = await call('/express/ask-price', { ...input, looksRight: true });
  else {
    const draft = await call('/express/drafts', input);
    placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
  }
  let independentOrder;
  if (shareFile) {
    const draft = await call('/express/drafts', input);
    independentOrder = (await call(`/me/carts/${draft.body.cartId}/checkout`, {
      looksRight: true, expressConfirmation: draft.body.confirmation,
    })).body.order.id;
  }
  await db.transaction(() => saveStore(db, store));
  const orderId = placed.body.order.id;
  const path = `/orders/${orderId}`;
  let storageReady = false;
  const api = await apiForTest(t, { ...domainClockEnv(startAt), MINIO_DOWNLOAD_URL_TTL_SECONDS: '300' }, {
    onOutput(text) { if (text.includes('MinIO ready:')) storageReady = true; },
    storageHandler(req, res) {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': 100, ETag: '"fixture"', 'Content-Type': 'application/pdf' }).end();
    } else res.writeHead(404).end();
  } });
  const lineId = (await loadStore(db)).orderLineItems.find(line => line.orderId === orderId).id;
  async function waitForStorage() {
    for (let probe = 0; probe < 200 && !storageReady; probe++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(storageReady, 'the fixture storage server should be ready');
  }
  return { db, api, orderId, path, lineId, waitForStorage, independentOrder, post: (actor, action, body = {}) => api(actor, 'POST', `${path}/express/${action}`, body) };
}

const staffContext = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } };
const addStaff = store => store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
// Fresh owner order read and separately signed-in staff job-list read of the same held job.
async function shopViews(api, path, orderId) {
  const owner = (await api('supplier', 'GET', path)).body.order;
  const staff = (await api('other', 'GET', '/jobs', null, staffContext)).body.jobs.find(job => job.id === orderId);
  return [owner, staff];
}
// Collects committed realtime frames; take() returns who was pinged for this order since the last take.
async function realtimeFrames(t) {
  const { default: pg } = await import('pg');
  const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const frames = [];
  await listener.connect();
  await listener.query('LISTEN gridgo_realtime_v1');
  listener.on('notification', message => frames.push(JSON.parse(message.payload)));
  t.after(() => listener.end());
  // Waits (bounded) until `until` holds for the frames seen since the last call.
  return async (orderId, until = () => true) => {
    const hits = [];
    const pinged = resource => new Set(hits.filter(frame => frame.payload.resource === resource).map(frame => frame.userId));
    const deadline = Date.now() + 15000;
    do {
      await delay(100);
      hits.push(...frames.splice(0).filter(frame => frame.kind === 'invalidate' && frame.payload.id === orderId));
    } while (!until(pinged) && Date.now() < deadline);
    return pinged;
  };
}
function assertShopTeamPinged(pinged, label) {
  for (const resource of ['orders', 'jobs']) {
    const ids = pinged(resource);
    assert.ok(ids.has('supplier'), `${label}: owner ${resource}`);
    assert.ok(ids.has('other'), `${label}: staff ${resource}`);
    assert.ok(!ids.has('rider'), `${label}: removed member ${resource}`);
  }
}

const file = (fileId, pageRange, paper = 'a4', copies = 1) =>
  ({ fileId, copies, colour: 'bw', paper, sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [], pageRange });
const replace = (lineItemId, print) => ({ lineItemId, file: print });

test('the rollout defaults off and released clients can pay without acknowledging', { skip }, async t => {
  const { post, lineId, api } = await setup(t, { configure: store => {
    delete store.settings.expressFileReplacementEnabled;
    store.settings.expressFileReplacementAcknowledgementRequired = true;
    store.settings.cash = { ...store.settings.cash, enabled: true };
    store.supplierProfiles.find(profile => profile.userId === 'supplier').counterCashEnabled = true;
  } });
  assert.equal((await post('client', 'file-replacement', replace(lineId, file('new_art', '1')))).body.error,
    'express_file_replacement_disabled');
  assert.equal((await post('supplier', 'accept')).status, 200);
  const options = (await api('client', 'GET', '/settings')).body.settings;
  assert.equal(options.expressFileReplacementEnabled, false);
  assert.equal((await post('client', 'pay', { method: 'qr_ph' })).body.error, 'payment_reference_required');
});

test('unpaid replacement re-sends to the same shop with a fresh one-minute deadline', { skip }, async t => {
  const { db, lineId, api, orderId, waitForStorage } = await setup(t, { configure: addStaff });
  for (const job of await shopViews(api, '/orders/' + orderId, orderId)) assert.equal(job.expressOrder.fileReplacementResend, false);
  const { rows: [before] } = await db.query('SELECT data->\'shopAcceptance\' AS offer FROM orders WHERE id=$1', [orderId]);
  assert.equal(before.offer.deadlineAt, at(60));
  await waitForStorage();
  const oldUrl = await api('supplier', 'GET', '/files/discussion_art/download-url');
  assert.equal(oldUrl.status, 200, JSON.stringify(oldUrl.body));
  assert.equal(oldUrl.body.expiresInSeconds, 10);
  const url = '/orders/' + orderId + '/express/file-replacement';
  const body = replace(lineId, file('new_art', '1-2'));
  const key = 'unpaid-file-replacement';
  const sent = await api('client', 'POST', url, body, { key });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.previousOrderId, orderId);
  const retry = await api('client', 'POST', url, body, { key });
  assert.equal(retry.body.orderId, sent.body.orderId);
  const conflict = await api('client', 'POST', url, replace(lineId, file('third_art', '1')), { key });
  assert.equal(conflict.body.error, 'idempotency_key_conflict');
  assert.equal(sent.body.expressOrder.currentSupplierId, 'supplier');
  assert.equal(sent.body.expressOrder.acceptBy, at(60));
  assert.equal(sent.body.expressOrder.printSettings[0].fileId, 'new_art');
  // The shop app needs this work-only disposition to present the re-sent file and its unpaid outcome.
  for (const job of await shopViews(api, '/orders/' + sent.body.orderId, sent.body.orderId)) {
    assert.equal(job.expressOrder.fileReplacementResend, true);
    assert.equal(job.expressOrder.printSettings[0].fileId, 'new_art');
  }
  assert.equal((await api('client', 'GET', '/orders/' + sent.body.orderId)).body.order.expressOrder.fileReplacementResend, undefined);
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
  assert.equal((await api('supplier', 'GET', '/files/discussion_art/download-url')).status, 403);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 200);
  assert.equal((await api('supplier', 'POST', '/orders/' + sent.body.orderId + '/express/accept', {})).status, 200);
});

for (const productType of ['documents', 'plans']) {
  test(productType + ' keeps paid checkout and payout for lower and equal quotes', { skip }, async t => {
    const { db, api, post, lineId, path, orderId } = await setup(t, { productType, paper: productType === 'plans' ? 'a1' : 'a4',
      configure: store => {
        store.settings.expressFileReplacementAcknowledgementRequired = true;
        store.files.push({ ...structuredClone(store.files[0]), fileId: 'replace_payment', ownerId: 'client',
          purpose: 'payment_proof', state: 'ready', objectKey: 'client/payment.jpg', references: [] });
      } });
    const paper = productType === 'plans' ? 'a1' : 'a4';
    assert.equal((await post('supplier', 'accept')).status, 200);
    const pay = { method: 'qr_ph', proofFileId: 'replace_payment', reference: 'REPLACE-TEST' };
    assert.equal((await post('client', 'pay', pay)).body.error, 'express_file_replacement_acknowledgement_required');
    const submitted = await post('client', 'pay', { ...pay, fileReplacementAcknowledged: true });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal(submitted.body.expressOrder.fileReplacement.acknowledgedAt, AT);
    assert.equal((await post('client', 'file-replacement', replace(lineId, file('new_art', '1-2', paper)))).body.error,
      'express_file_replacement_not_available');
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
    assert.equal((await api('ops', 'POST', path + '/payments/initial/confirm', {})).status, 200);
    const originalStore = await loadStore(db);
    const original = originalStore.orders.find(row => row.id === orderId);
    const originalInvoice = (await api('client', 'GET', path + '/invoice')).body.invoice;

    const higherFile = replace(lineId, file('new_art', '1-12', paper, 2));
    const higherPreview = await post('client', 'file-replacement/preview', higherFile);
    assert.equal(higherPreview.status, 200, JSON.stringify(higherPreview.body));
    assert.equal(higherPreview.body.preview.canSend, true);
    assert.ok(higherPreview.body.preview.differenceMinor > 0);
    const higher = await post('client', 'file-replacement', higherFile);
    assert.equal(higher.body.error, 'express_file_replacement_quote_changed');
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
    const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-2', paper)));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const pending = sent.body.expressOrder.fileReplacement.pending;
    assert.equal(pending.answerBy, at(60));
    assert.equal(pending.product.unit, productType === 'plans' ? 'sheet' : 'page');
    assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 200);
    assert.equal((await api('supplier', 'POST', path + '/transition', { state: 'production' })).body.error,
      'express_file_replacement_pending');
    assert.equal((await post('replacement', 'file-replacement/respond', { id: pending.id, decision: 'accept' })).status, 403);
    assert.equal((await post('supplier', 'file-replacement/respond', { id: pending.id, decision: 'accept' })).status, 200);
    assert.equal((await api('supplier', 'GET', path)).body.order.productionItems[0].artworkFileId, 'new_art');
    const invoice = (await api('client', 'GET', path + '/invoice')).body.invoice;
    assert.equal(invoice.totalMinor, originalInvoice.totalMinor);
    assert.equal(invoice.lines[0].documentPages.printed, 12);
    assert.equal(invoice.expressFileReplacements[0].newUnitCount, 2);
    const finalStore = await loadStore(db);
    const after = finalStore.orders.find(row => row.id === orderId);
    assert.equal(finalStore.refundRequests.length, 0);
    assert.equal((await db.query('SELECT 1 FROM credit_ledger LIMIT 1')).rowCount, 0);
    for (const key of ['totalMinor', 'serviceFeeMinor', 'supplierSubtotalMinor', 'payments', 'payoutMilestones']) {
      assert.deepEqual(after[key], original[key]);
    }
    const equalQuote = replace(lineId, file('third_art', '1-12', paper));
    const { preview } = (await post('client', 'file-replacement/preview', equalQuote)).body;
    assert.deepEqual([preview.quotedTotalMinor, preview.paidTotalMinor, preview.differenceMinor], [4350, 4350, 0]);
    const second = await post('client', 'file-replacement', equalQuote);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal((await post('supplier', 'file-replacement/respond', { id: second.body.expressOrder.fileReplacement.pending.id, decision: 'accept' })).status, 200);
    assert.equal((await post('client', 'file-replacement', replace(lineId, file('fourth_art', '1', paper)))).body.error,
      'express_file_replacement_limit');
    assert.equal((await api('supplier', 'POST', path + '/transition', { state: 'production' })).status, 200);
    assert.equal((await post('client', 'file-replacement', replace(lineId, file('fourth_art', '1', paper)))).body.error,
      'express_file_replacement_locked');
    for (const actor of ['ops', 'admin']) {
      const log = await api(actor, 'GET', '/ops/express/file-replacements');
      assert.equal(log.status, 200, JSON.stringify(log.body));
      assert.equal(log.body.fileReplacements.length, 2);
      assert.equal(log.body.fileReplacements[0].differencePaidMinor, 0);
      assert.equal(log.body.fileReplacements[0].shopAnswer, 'accepted');
    }
    assert.equal((await api('client', 'GET', '/ops/express/file-replacements')).status, 403);
  });
}

for (const paid of [false, true]) {
  test(`preview replacement keeps requested stock through ${paid ? 'refund' : 'unpriced'} rerouting`, { skip }, async t => {
    const { db, api, post, path, lineId, orderId } = await setup(t, {
      additionalSuppliers: ['premium'],
      configure: store => {
        store[PAPER_PREVIEW] = true;
        for (const user of store.users) {
          if (['client', 'supplier', 'replacement', 'premium', 'ops'].includes(user.id)) user.reviewData = true;
        }
        for (const item of store.catalogItems) {
          const optionGroupId = 'stock_' + item.id;
          store.catalogOptionGroups.push({ id: optionGroupId, catalogItemId: item.id, name: 'Paper stock', kind: 'spec',
            required: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
          const offersPremium = item.supplierId === 'premium' || (paid && item.supplierId === 'supplier');
          for (const [sortOrder, label] of (offersPremium ? ['Plain', 'Premium'] : ['Plain']).entries()) {
            store.catalogOptions.push({ id: optionGroupId + sortOrder, optionGroupId, label, active: true,
              priceModifierMinor: 0, sortOrder, version: 1, createdAt: AT, updatedAt: AT });
          }
        }
      },
    });
    if (paid) await payOrder(api, path);
    const input = stock => replace(lineId, { ...file('new_art', '1-2'), paperStock: stock });
    assert.equal((await post('client', 'file-replacement/preview', input({}))).body.error, 'invalid_express_print');
    const request = input('Premium');
    const preview = await post('client', 'file-replacement/preview', request);
    assert.equal(preview.body.preview.quoteStatus, paid ? 'priced' : 'no_shop_price');
    const sent = await post('client', 'file-replacement', { ...request, confirmNoShopPrice: !paid });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    if (paid) {
      const { id } = sent.body.expressOrder.fileReplacement.pending;
      const refused = await post('supplier', 'file-replacement/respond', { id, decision: 'decline' });
      assert.equal(refused.status, 200, JSON.stringify(refused.body));
      const { refund } = (await api('client', 'GET', path)).body.order.expressOrder.fileReplacement;
      const reconciled = await post('ops', 'file-replacement/reconcile', { id, amountMinor: refund.amountMinor });
      assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    }
    const stored = (await loadStore(db)).orders.find(row => row.id === orderId).expressOrder;
    assert.equal(stored.printSettings[0].paperStock, 'Plain');
    assert.equal(stored.fileReplacements[0].requestFile.paperStock, 'Premium');
    if (stored.reroute.status === 'discussion_choice') {
      assert.equal((await post('client', 'reroute', { action: 'find_shop' })).status, 200);
    }
    const map = await api('client', 'GET', path + '/express/reroute/shops');
    assert.equal(map.status, 200, JSON.stringify(map.body));
    assert.deepEqual(map.body.shops.map(shop => shop.supplierId), ['premium']);
    const expectedTotalMinor = map.body.shops[0].quote.totalMinor;
    const pick = supplierId => post('client', 'reroute', { action: 'pick', supplierId, expectedTotalMinor });
    assert.equal((await pick('replacement')).status, 409);
    const moved = await pick('premium');
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const next = (await loadStore(db)).orders.find(row => row.id === moved.body.orderId);
    assert.equal(next.expressOrder.printSettings[0].paperStock, 'Premium');
    assert.equal(next.expressOrder.printSettings[0].fileId, 'new_art');
  });
}

test('paid replacement timeout revokes artwork and opens a refund for the original QR collection', { skip }, async t => {
  const { db, api, post, lineId, orderId, path } = await setup(t);
  await payOrder(api, path);
  const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-2')));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const pending = sent.body.expressOrder.fileReplacement.pending;
  assert.equal(pending.answerBy, at(60));
  assert.equal(await acceptFirstWorkDue(db, at(60)), true);
  await db.transaction(async () => {
    const store = await loadStore(db);
    assert.equal(sweepAcceptFirst(store, { at: at(60), id }), true);
    await saveStore(db, store);
  });
  const order = (await api('client', 'GET', '/orders/' + orderId)).body.order;
  assert.equal(order.expressOrder.fileReplacement.latest.shopAnswer, 'timed_out');
  assert.equal(order.expressOrder.fileReplacement.refund.amountMinor, 4350);
  assert.equal(order.expressOrder.reroute.status, 'replacement_refund_pending');
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  assert.equal(order.expressOrder.printSettings[0].fileId, 'discussion_art');
});

test('an unpaid replacement rejected by the Plans shop opens the existing map', { skip }, async t => {
  const { post, api, lineId } = await setup(t, { productType: 'plans', paper: 'a1' });
  const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-2', 'a1')));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const path = '/orders/' + sent.body.orderId + '/express/';
  const declined = await api('supplier', 'POST', path + 'decline', { reason: 'Unavailable' });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  const view = await api('client', 'GET', '/orders/' + sent.body.orderId);
  assert.equal(view.body.order.expressOrder.reroute.status, 'discussion_map');
  assert.equal((await api('client', 'GET', path + 'reroute/shops')).status, 200);
});

for (const paid of [false, true]) {
  test(`switching off a paper after placement allows ${paid ? 'paid refund' : 'unpaid reroute'} recovery`, { skip }, async t => {
    const { post, api, path, lineId, db, orderId } = await setup(t, {
      configure: store => { store[PAPER_PREVIEW] = true; },
    });
    if (paid) await payOrder(api, path);
    const before = (await loadStore(db)).orders.find(order => order.id === orderId);
    assert.equal(before.expressOrder.paperPreview, true);
    await db.query('UPDATE supplier_profiles SET paper_preferences=$1 WHERE user_id=$2',
      [{ sizes: { documents: { a4: false } } }, 'supplier']);
    const input = replace(lineId, file('new_art', '1-2'));
    const preview = await post('client', 'file-replacement/preview', input);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.preview.quoteStatus, 'no_shop_price');
    const refused = await post('client', 'file-replacement', input);
    assert.equal(refused.body.error, 'express_file_replacement_no_shop_price');
    const confirmed = await post('client', 'file-replacement', { ...input, confirmNoShopPrice: true });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    if (paid) assert.equal(confirmed.body.expressOrder.fileReplacement.refund.amountMinor, before.payments.initial.amountMinor);
    else {
      assert.equal(confirmed.body.expressOrder.reroute.status, 'discussion_choice');
      const next = await post('client', 'reroute', { action: 'find_shop' });
      assert.equal(next.status, 200, JSON.stringify(next.body));
      assert.equal(next.body.expressOrder.reroute.status, 'discussion_map');
      assert.equal((await api('ops', 'GET', path + '/refund-requests')).body.refunds.length, 0);
    }
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  });
}

for (const paid of [false, true]) {
  test(`a blocked untouched file prevents a ${paid ? 'paid top-up' : 'resend'} and allows confirmed recovery`, { skip }, async t => {
    const { post, api, db, orderId, path } = await setup(t, {
      initialFiles: [file('discussion_art', '1', 'long'), file('third_art', '1')],
      configure: store => { store[PAPER_PREVIEW] = true; },
    });
    if (paid) await payOrder(api, path);
    const before = await loadStore(db);
    const order = before.orders.find(row => row.id === orderId);
    const line = index => before.orderLineItems.find(row => row.orderId === orderId && row.sortOrder === index).id;
    const input = replace(line(1), file('new_art', '1-12'));
    const preview = async body => {
      const result = await post('client', 'file-replacement/preview', body);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.preview;
    };
    const offered = await preview(input);
    assert.equal(offered.quoteStatus, 'priced');
    if (paid) assert.equal(offered.requiresPayment, true);
    const toggle = enabled => db.query('UPDATE supplier_profiles SET paper_preferences=$1 WHERE user_id=$2',
      [{ sizes: { documents: { long: enabled } } }, 'supplier']);
    await toggle(false);
    const blocked = await preview(input);
    assert.equal(blocked.quoteStatus, 'no_shop_price');
    assert.equal(blocked.canSend, false);
    assert.equal(blocked.requiresPayment, undefined);
    assert.equal((await preview(replace(line(0), file('new_art', '1')))).quoteStatus, 'priced',
      'a newly supported file may replace the disabled one');
    const refused = await post('client', 'file-replacement', { ...input, expectedTotalMinor: offered.quotedTotalMinor });
    assert.equal(refused.body.error, 'express_file_replacement_no_shop_price');
    const confirm = () => post('client', 'file-replacement', { ...input, confirmNoShopPrice: true });
    await toggle(true);
    assert.equal((await confirm()).body.error, 'express_file_replacement_quote_changed');
    await toggle(false);
    const confirmed = await confirm();
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const saved = await loadStore(db);
    assert.equal(saved.orderChanges.length, 0);
    assert.equal(saved.orders.length, 1);
    assert.equal(saved.orders[0].expressOrder.fileReplacements[0].shopAnswer, 'no_shop_price');
    assert.deepEqual(saved.orders[0].expressOrder.printSettings, order.expressOrder.printSettings);
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
    if (paid) {
      assert.equal(confirmed.body.expressOrder.fileReplacement.refund.amountMinor, order.payments.initial.amountMinor);
    } else {
      assert.equal((await post('client', 'reroute', { action: 'find_shop' })).status, 200);
      const map = await api('client', 'GET', path + '/express/reroute/shops');
      assert.equal(map.status, 200, JSON.stringify(map.body));
      const shop = map.body.shops.find(row => row.supplierId === 'replacement');
      const moved = await post('client', 'reroute', { action: 'pick', supplierId: shop.supplierId,
        expectedTotalMinor: shop.quote.totalMinor });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      const next = (await loadStore(db)).orders.find(row => row.id === moved.body.orderId);
      assert.deepEqual(next.expressOrder.printSettings.map(print => [print.fileId, print.paper]),
        [['discussion_art', 'long'], ['new_art', 'a4']]);
    }
  });
}

test('paid replacement eligibility follows an accepted file instead of its superseded original', { skip }, async t => {
  const { post, api, path, db, orderId } = await setup(t, {
    initialFiles: [file('discussion_art', '1'), file('third_art', '1')],
    configure: store => { store[PAPER_PREVIEW] = true; },
  });
  await payOrder(api, path);
  const lines = (await loadStore(db)).orderLineItems.filter(row => row.orderId === orderId);
  const line = position => lines.find(row => row.sortOrder === position).id;
  const first = await post('client', 'file-replacement', replace(line(0), file('new_art', '1', 'long')));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const id = first.body.expressOrder.fileReplacement.pending.id;
  assert.equal((await post('supplier', 'file-replacement/respond', { id, decision: 'accept' })).status, 200);
  await db.query('UPDATE supplier_profiles SET paper_preferences=$1 WHERE user_id=$2',
    [{ sizes: { documents: { long: false } } }, 'supplier']);
  const preview = async position => (await post('client', 'file-replacement/preview',
    replace(line(position), file('fourth_art', '1')))).body.preview;
  assert.equal((await preview(1)).quoteStatus, 'no_shop_price');
  assert.equal((await preview(0)).quoteStatus, 'priced');
});

test('confirming an unpriced unpaid replacement opens the map without creating a refund', { skip }, async t => {
  const { post, api, lineId, path } = await setup(t, { productType: 'plans', paper: 'a1' });
  const input = replace(lineId, file('new_art', '1-2', 'a0'));
  const preview = await post('client', 'file-replacement/preview', input);
  assert.equal(preview.body.preview.quoteStatus, 'no_shop_price');
  const confirmed = await post('client', 'file-replacement', { ...input, confirmNoShopPrice: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.expressOrder.reroute.status, 'discussion_map');
  assert.equal((await api('ops', 'GET', path + '/refund-requests')).body.refunds.length, 0);
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
});

for (const { productType, paper, newPaper, review } of [
  { productType: 'plans', paper: 'a1', newPaper: 'a0' },
  { productType: 'documents', paper: 'a4', newPaper: 'long' },
  { productType: 'plans', paper: 'a1', newPaper: 'a0', review: true },
]) {
  test(`unpriced ${review ? 'review ' : ''}${productType} replacement during Pay reroutes the proposed file`, { skip }, async t => {
    const { post, api, lineId, path } = await setup(t, {
      productType, paper, paperBySupplier: { supplier: paper, replacement: newPaper },
      configure: store => {
        if (review) {
          for (const user of store.users) {
            if (['client', 'supplier', 'replacement'].includes(user.id)) user.reviewData = true;
          }
        }
      },
    });
    const accepted = await post('supplier', 'accept');
    assert.equal(accepted.body.state, 'awaiting_initial_payment');
    assert.equal(accepted.body.expressOrder.payBy, at(300));
    const input = replace(lineId, file('new_art', '1-2', newPaper));
    const preview = await post('client', 'file-replacement/preview', input);
    assert.equal(preview.body.preview.quoteStatus, 'no_shop_price');
    const confirmed = await post('client', 'file-replacement', { ...input, confirmNoShopPrice: true });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.state, 'supplier_assigned');
    const held = (await api('client', 'GET', path)).body.order;
    assert.equal(held.expressOrder.payBy, null);
    assert.equal(held.expressOrder.payment.options, null);
    assert.equal(held.payments.initial.status, 'not_submitted');
    assert.equal(held.payments.initial.simulated, review);
    assert.equal((await post('client', 'pay', { method: 'qr_ph' })).body.error, 'express_payment_not_due');
    if (productType === 'documents') {
      assert.equal(held.expressOrder.reroute.status, 'discussion_choice');
      assert.deepEqual(held.expressOrder.reroute.options, ['same_price', 'find_shop', 'cancel']);
      const choice = await post('client', 'reroute', { action: 'find_shop' });
      assert.equal(choice.body.expressOrder.reroute.status, 'discussion_map');
    } else {
      assert.equal(held.expressOrder.reroute.status, 'discussion_map');
    }
    const map = await api('client', 'GET', path + '/express/reroute/shops');
    assert.equal(map.status, 200, JSON.stringify(map.body));
    assert.deepEqual(map.body.shops.map(shop => shop.supplierId), ['replacement']);
    const [shop] = map.body.shops;
    const moved = await post('client', 'reroute', { action: 'pick', supplierId: shop.supplierId, expectedTotalMinor: shop.quote.totalMinor });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const nextPath = '/orders/' + moved.body.orderId;
    assert.equal((await api('replacement', 'POST', nextPath + '/express/accept', {})).body.state, 'awaiting_initial_payment');
    const next = (await api('client', 'GET', nextPath)).body.order;
    const [print] = next.expressOrder.printSettings;
    assert.deepEqual([print.fileId, print.paper, print.pages.printed], ['new_art', newPaper, 2]);
    assert.equal(next.payments.initial.status, 'not_submitted');
    assert.equal(next.payments.initial.simulated, review);
  });
}

test('an accepted Express request can be replaced before the original QR payment is submitted', { skip }, async t => {
  const { post, api, lineId, path } = await setup(t);
  assert.equal((await post('supplier', 'accept')).body.state, 'awaiting_initial_payment');
  const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-2')));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, 'supplier_assigned');
  assert.equal(sent.body.expressOrder.acceptBy, at(60));
  assert.equal(sent.body.expressOrder.payment.status, 'not_submitted');
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
  assert.equal((await api('ops', 'GET', path + '/refund-requests')).body.refunds.length, 0);
});

function rawRedirect(api, actor, path) {
  return api(actor, 'GET', path, undefined, {
    sendRequest: (origin, headers) => fetch(origin + path, { headers, redirect: 'manual' }),
  });
}
const scopedFile = (path, fileId, action) => `${path}/express/artwork/${fileId}/${action}`;

test('Express shop preview reads and retries share the ten-second cap before replacement', { skip }, async t => {
  const { api, waitForStorage } = await setup(t, { copies: 12, configure: store => {
    const original = store.files.find(row => row.fileId === 'discussion_art');
    Object.assign(original, { objectKey: 'client/discussion.png', originalFilename: 'discussion.png',
      declaredContentType: 'image/png', detectedContentType: 'image/png', detected: { pageCount: 1 } });
    store.acceptedFileFormats.push({ code: 'png', displayName: 'PNG', inputKind: 'file',
      extensions: ['png'], mimeTypes: ['image/png'], active: true });
    store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier', formatCode: 'png' });
  } });
  await waitForStorage();
  for (const [method, subpath] of [['GET', 'preview-url'], ['POST', 'preview']]) {
    const path = '/files/discussion_art/' + subpath;
    const body = method === 'POST' ? {} : undefined;
    const allowed = await api('supplier', method, path, body);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.expiresInSeconds, 10);
    assert.equal((await api('replacement', method, path, body)).status, 403);
  }
});

test('a cached order-scoped download and preview immediately refuse the replaced file', { skip }, async t => {
  const { api, path, orderId, lineId, post, waitForStorage, independentOrder } = await setup(t, { shareFile: true, configure: store => {
      for (const fileId of ['discussion_art', 'new_art']) {
      store.files.find(row => row.fileId === fileId).preview = { status: 'ready', size: 100 };
    }
  } });
  await waitForStorage();
  const orderView = (await api('supplier', 'GET', path)).body.order;
  assert.equal(orderView.productionItems[0].artworkAttachments[0].downloadUrl, undefined);
  const views = orderView.expressOrder.artworkReads;
  assert.deepEqual(views, [{ fileId: 'discussion_art', downloadPath: scopedFile(path, 'discussion_art', 'download'),
    previewPath: scopedFile(path, 'discussion_art', 'preview') }]);
  for (const path of [views[0].downloadPath, views[0].previewPath]) {
    const before = await rawRedirect(api, 'supplier', path);
    assert.equal(before.status, 307, await before.text());
    assert.equal(new URL(before.headers.get('location')).searchParams.get('X-Amz-Expires'), '10');
    assert.equal(before.headers.get('cache-control'), 'private, no-store, max-age=0');
    assert.equal((await rawRedirect(api, 'replacement', path)).status, 403);
  }
  await payOrder(api, path);
  const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-2')));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.orderId, orderId);
  for (const path of [views[0].downloadPath, views[0].previewPath]) assert.equal((await rawRedirect(api, 'supplier', path)).status, 403);
  assert.equal((await rawRedirect(api, 'supplier', scopedFile(path, 'new_art', 'download'))).status, 307);
  for (const action of ['download', 'preview']) {
    assert.equal((await rawRedirect(api, 'supplier', scopedFile('/orders/' + independentOrder, 'discussion_art', action))).status, 307);
  }
  for (const actor of ['client', 'ops']) {
    const direct = await api(actor, 'GET', '/files/discussion_art/download-url');
    assert.equal(direct.status, 200);
    assert.equal(direct.body.expiresInSeconds, 300);
  }
  const pending = sent.body.expressOrder.fileReplacement.pending;
  assert.equal((await post('supplier', 'file-replacement/respond', { id: pending.id, decision: 'accept' })).status, 200);
  const beforePrinting = (await api('supplier', 'GET', path)).body.order.expressOrder.artworkReads;
  assert.equal((await api('supplier', 'POST', path + '/transition', { state: 'production' })).status, 200);
  const printing = (await api('supplier', 'GET', path)).body.order;
  assert.deepEqual(printing.expressOrder.artworkReads, beforePrinting);
  assert.equal(printing.productionItems[0].artworkAttachments[0].downloadUrl, undefined);
  for (const readPath of [beforePrinting[0].downloadPath, beforePrinting[0].previewPath]) {
    assert.equal((await rawRedirect(api, 'supplier', readPath)).status, 307);
  }
  for (const path of [views[0].downloadPath, views[0].previewPath]) assert.equal((await rawRedirect(api, 'supplier', path)).status, 403);
  assert.equal((await post('client', 'file-replacement', replace(lineId, file('third_art', '1')))).body.error, 'express_file_replacement_locked');
});

async function payOrder(api, path) {
  assert.equal((await api('supplier', 'POST', path + '/express/accept', {})).status, 200);
  assert.equal((await api('client', 'POST', path + '/express/pay',
    { method: 'qr_ph', proofFileId: 'review_payment', reference: 'REVIEW-REPLACEMENT' })).status, 200);
  assert.equal((await api('ops', 'POST', path + '/payments/initial/confirm', {})).status, 200);
}

for (const example of [
  { productType: 'documents', paper: 'a4', unit: 'page', rate: 55, oldRange: '1-11', copies: 1,
    oldTotal: 1150, newTotal: 1200, principal: 55, fee: -5 },
  { productType: 'plans', paper: 'a1', unit: 'sheet', rate: 300, oldRange: '1-12', copies: 2,
    oldTotal: 4350, newTotal: 8650, principal: 3600, fee: 700 },
]) {
  test(example.productType + ' verifies the exact QR difference before revealing the new file', { skip }, async t => {
    const { api, path, lineId, orderId, db, post } = await setup(t, {
      productType: example.productType, paper: example.paper, basePriceMinor: example.rate,
      initialFile: file('discussion_art', example.oldRange, example.paper),
      configure: store => {
        const proof = store.files.find(row => row.fileId === 'review_payment');
        store.files.push({ ...structuredClone(proof), fileId: 'topup_payment', objectKey: 'client/topup.jpg' });
        store.files.push({ ...structuredClone(proof), fileId: 'unreadable_topup', objectKey: 'client/unreadable-topup.jpg' });
        store.files.push({ ...structuredClone(proof), fileId: 'shop_transfer_receipt', ownerId: 'ops',
          purpose: 'payout_receipt', objectKey: 'ops/shop-transfer.jpg' });
        addStaff(store);
      },
    });
    await payOrder(api, path);
    const lower = await post('client', 'file-replacement', replace(lineId, file('third_art', '1-2', example.paper)));
    assert.equal(lower.status, 200, JSON.stringify(lower.body));
    const lowerOffer = lower.body.expressOrder.fileReplacement.pending;
    assert.equal(lowerOffer.differencePaidMinor, 0);
    assert.equal((await post('supplier', 'file-replacement/respond', { id: lowerOffer.id, decision: 'accept' })).status, 200);
    const input = replace(lineId, file('new_art', '1-12', example.paper, example.copies));
    const difference = example.newTotal - example.oldTotal;
    const { preview } = (await post('client', 'file-replacement/preview', input)).body;
    assert.equal(preview.product.unit, example.unit);
    assert.equal(preview.paidTotalMinor, example.oldTotal);
    assert.equal(preview.quotedTotalMinor, example.newTotal);
    assert.equal(preview.differenceMinor, difference);
    assert.equal(preview.canSend, true);
    assert.equal((await settingsPatch(api, { expressFileReplacementAcknowledgementRequired: true })).status, 200);
    assert.equal((await post('client', 'file-replacement', { ...input, expectedTotalMinor: example.newTotal })).body.error,
      'express_file_replacement_acknowledgement_required');
    const opening = await post('client', 'file-replacement', {
      ...input, expectedTotalMinor: example.newTotal, fileReplacementAcknowledged: true,
    });
    assert.equal(opening.status, 200, JSON.stringify(opening.body));
    const payment = opening.body.expressOrder.fileReplacement.payment;
    assert.equal(opening.body.expressOrder.fileReplacement.acknowledgedAt, AT);
    assert.equal(payment.payBy, at(300));
    assert.equal(payment.amountMinor, difference);
    assert.equal(payment.simulated, undefined);
    const payPath = path + '/change-requests/' + payment.changeId + '/payment';
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
    assert.equal((await api('supplier', 'GET', '/files/third_art')).status, 403);
    assert.equal((await api('supplier', 'POST', path + '/transition', { state: 'production' })).body.error,
      'express_file_replacement_pending');
    const firstProof = await api('client', 'POST', payPath, {
      expectedVersion: payment.version, reference: 'REPLACEMENT-UNREADABLE', proofFileId: 'unreadable_topup',
    });
    assert.equal(firstProof.status, 200, JSON.stringify(firstProof.body));
    const rejected = await api('ops', 'POST', payPath + '/reject', {
      expectedVersion: firstProof.body.changeRequest.version, reason: 'Receipt unreadable',
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    // A timely rejection gives the shop back the client's remaining receipt deadline.
    for (const job of await shopViews(api, path, orderId)) {
      assert.deepEqual(job.expressOrder.fileReplacement.workHold, { reason: 'awaiting_client_top_up', deadlineAt: at(300) });
    }
    const submitted = await api('client', 'POST', payPath, {
      expectedVersion: rejected.body.changeRequest.version, reference: 'REPLACEMENT-DIFFERENCE', proofFileId: 'topup_payment',
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const underReview = (await api('supplier', 'GET', path)).body.order.expressOrder;
    assert.deepEqual(underReview.fileReplacement.workHold, { reason: 'awaiting_client_top_up', deadlineAt: null });
    assert.equal(underReview.fileReplacement.payment, undefined);
    assert.deepEqual(underReview.artworkReads, []);
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
    const confirmation = { expectedVersion: submitted.body.changeRequest.version, amountMinor: difference, reason: 'Verified settled QR transfer',
      simulated: true, confirmationSource: 'review_data' }; // Client-supplied labels cannot change collection scope.
    assert.equal((await api('ops', 'POST', payPath + '/confirm', { ...confirmation, amountMinor: difference + 1 })).body.error,
      'change_payment_mismatch');
    const verified = await api('ops', 'POST', payPath + '/confirm', confirmation);
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    const offered = (await api('supplier', 'GET', path)).body.order.expressOrder;
    assert.equal(offered.fileReplacement.workHold, undefined);
    assert.equal(offered.fileReplacement.pending.printSettings.fileId, 'new_art');
    // Verified payment ends the hold, but production waits for the shop's review of the new file.
    for (const state of ['production', 'ready_for_dispatch']) {
      const refused = await api('supplier', 'POST', path + '/transition', { state });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error, 'express_file_replacement_pending');
    }
    const { pending } = (await api('client', 'GET', path)).body.order.expressOrder.fileReplacement;
    assert.equal(pending.answerBy, at(60));
    assert.equal(pending.differencePaidMinor, difference);
    assert.equal((await api('supplier', 'GET', '/files/third_art')).status, 403);
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 200);
    assert.equal((await post('supplier', 'file-replacement/respond', { id: pending.id, decision: 'accept' })).status, 200);
    const store = await loadStore(db);
    const collection = store.orderChangePayments.find(row => row.orderId === orderId);
    assert.deepEqual([collection.principalMinor, collection.feeMinor, collection.amountMinor], [example.principal, example.fee, difference]);
    const { invoice } = (await api('client', 'GET', path + '/invoice')).body;
    assert.equal(invoice.totalMinor, example.oldTotal);
    assert.equal(invoice.totalIncludingSupplementsMinor, example.newTotal);
    assert.equal(invoice.expressFileReplacements[1].differencePaidMinor, difference);
    const expectedPayout = example.productType === 'plans' ? 7200 : 660;
    const expectedFee = example.newTotal - expectedPayout;
    const { order: staffOrder } = (await api('ops', 'GET', path)).body;
    assert.equal(staffOrder.supplierSettlement.totalSupplierEarningsMinor, expectedPayout);
    assert.equal(staffOrder.platformRevenue.netServiceFeeMinor, expectedFee);
    const ready = await api('supplier', 'POST', path + '/transition', { state: 'ready_for_dispatch' });
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    const { order: clientOrder } = (await api('client', 'GET', path)).body;
    assert.equal(clientOrder.supplierEarningsMinor, undefined);
    const handed = await post('supplier', 'pickup', { code: clientOrder.expressOrder.pickupCode });
    assert.equal(handed.status, 200, JSON.stringify(handed.body));
    const released = await api('ops', 'POST', path + '/milestones/delivered/release', {
      amountMinor: expectedPayout, reference: 'REPLACEMENT-SHOP-PAYOUT', receiptFileId: 'shop_transfer_receipt',
    });
    assert.equal(released.status, 200, JSON.stringify(released.body));
    const paid = await loadStore(db);
    assert.equal(paid.orders.find(row => row.id === orderId).payoutMilestones[0].amountMinor
      + paid.orderChangePayouts.find(row => row.orderId === orderId).amountMinor, expectedPayout);
  });
}

async function markAccount(api, userId, reviewData) {
  const { user } = (await api('admin', 'GET', '/users/' + userId)).body;
  const result = await api('admin', 'PATCH', '/users/' + userId + '/review-data', {
    expectedVersion: user.version, reason: 'Exercise historical review scope', reviewData,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
}

async function sweepAtDeadline(db, deadline) {
  await db.transaction(async () => {
    const store = await loadStore(db);
    assert.equal(sweepAcceptFirst(store, { at: deadline, id }), true);
    await saveStore(db, store);
  });
}

async function reviewReplacementJourney(t, shopAnswer) {
  const { api, path, db, lineId, orderId, post } = await setup(t, {
    productType: 'plans', paper: 'a1', additionalSuppliers: ['live_shop'], configure: store => {
      for (const user of store.users) {
        if (['client', 'supplier', 'replacement', 'ops'].includes(user.id)) user.reviewData = true;
      }
      store.files.push({ ...structuredClone(store.files.find(f => f.fileId === 'review_payment')),
        fileId: 'review_difference', objectKey: 'client/review-difference.jpg' });
      store.files.push({ ...structuredClone(store.files.find(f => f.fileId === 'review_payment')),
        fileId: 'first_sample', objectKey: 'client/first-sample.jpg' });
    },
  });
  await payOrder(api, path);
  const opening = await post('client', 'file-replacement', {
    ...replace(lineId, file('new_art', '1-12', 'a1', 2)), expectedTotalMinor: 8650,
  });
  assert.equal(opening.status, 200, JSON.stringify(opening.body));
  const { payment } = opening.body.expressOrder.fileReplacement;
  assert.equal(payment.simulated, true);
  assert.equal(payment.amountMinor, 4300);
  const payPath = path + '/change-requests/' + payment.changeId + '/payment';
  const firstSample = await api('client', 'POST', payPath, {
    expectedVersion: payment.version, reference: 'FIRST-SAMPLE', proofFileId: 'first_sample',
  });
  assert.equal(firstSample.status, 200);
  const rejected = await api('ops', 'POST', payPath + '/reject', {
    expectedVersion: firstSample.body.changeRequest.version, reason: 'Sample receipt unreadable',
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.changeRequest.status, 'pending_payment');
  assert.equal(rejected.body.changeRequest.paymentHistory[0].simulated, true);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  const submitted = await api('client', 'POST', payPath, {
    expectedVersion: rejected.body.changeRequest.version, reference: 'SAMPLE-DIFFERENCE', proofFileId: 'review_difference',
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  const changePath = path + '/change-requests/' + payment.changeId;
  assert.equal((await api('supplier', 'GET', changePath)).status, 404);
  const awaiting = await api('ops', 'GET', changePath);
  assert.equal(awaiting.body.changeRequest.payment.simulated, true);
  assert.equal(awaiting.body.changeRequest.status, 'pending_confirmation');
  const confirm = { expectedVersion: submitted.body.changeRequest.version, amountMinor: 4300, reason: 'Verified sample proof' };
  assert.equal((await api('client', 'POST', payPath + '/confirm', confirm)).status, 403);
  assert.equal((await api('ops', 'POST', payPath + '/confirm', { ...confirm, amountMinor: 4299 })).body.error, 'change_payment_mismatch');
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  const verified = await api('ops', 'POST', payPath + '/confirm', confirm, { key: 'confirm-review-topup' });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.deepEqual((await api('ops', 'POST', payPath + '/confirm', confirm, { key: 'confirm-review-topup' })).body, verified.body);
  const view = (await api('client', 'GET', path)).body.order.expressOrder.fileReplacement;
  assert.equal(view.payment.confirmationSource, 'review_data');
  assert.equal(view.pending.differencePaidMinor, 4300);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 200);
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
  const staffOrder = (await api('ops', 'GET', path)).body.order;
  assert.equal(staffOrder.supplierSettlement.totalSupplierEarningsMinor, 0);
  assert.equal(staffOrder.platformRevenue.collectedMinor, 0);
  const invoice = (await api('client', 'GET', path + '/invoice')).body.invoice;
  assert.equal(invoice.totalIncludingSupplementsMinor, 8650);
  assert.equal(invoice.expressReplacementPayments[0].simulated, true);

  if (shopAnswer === 'declined') {
    const decline = await post('supplier', 'file-replacement/respond', { id: view.pending.id, decision: 'decline' });
    assert.equal(decline.status, 200, JSON.stringify(decline.body));
  } else {
    await sweepAtDeadline(db, view.pending.answerBy);
  }
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  const { refund, latest } = (await api('client', 'GET', path)).body.order.expressOrder.fileReplacement;
  assert.equal(latest.shopAnswer, shopAnswer);
  const realRefund = await api('admin', 'POST', path + '/refund-requests', { kind: 'cancellation', reason: 'Check money fence' });
  assert.equal(realRefund.body.error, 'refund_payment_not_verified');
  const realPayout = await api('admin', 'POST', path + '/milestones/delivered/release', {});
  assert.equal(realPayout.body.error, 'review_data_money_forbidden');
  assert.deepEqual(refund, { id: view.pending.id, simulated: true, status: 'owed', amountMinor: 8650 });
  assert.equal((await post('client', 'reroute', { action: 'find_shop' })).body.error, 'express_file_replacement_refund_pending');
  const action = 'file-replacement/reconcile';
  const terms = { id: refund.id, amountMinor: 8650 };
  assert.equal((await post('client', action, terms)).status, 403);
  assert.equal((await post('ops', action, { ...terms, amountMinor: 4300 })).status, 409);
  const reconciled = await post('ops', action, terms);
  assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
  assert.equal(reconciled.body.expressOrder.fileReplacement.refund.status, 'paid');
  assert.equal(reconciled.body.expressOrder.reroute.status, 'discussion_map');
  assert.equal((await post('ops', action, terms)).status, 200);
  await markAccount(api, 'client', false);
  assert.deepEqual((await api('client', 'GET', path + '/express/reroute/shops')).body.shops, []);
  assert.equal((await post('client', 'reroute', { action: 'pick', supplierId: 'replacement', expectedTotalMinor: 8650 })).status, 409);
  await markAccount(api, 'client', true);
  const moved = await post('client', 'reroute', { action: 'pick', supplierId: 'replacement', expectedTotalMinor: 8650 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.expressOrder.payment.status, 'not_submitted');

  await markAccount(api, 'client', false);
  const liveMarket = await api('client', 'POST', '/express/shops', { productType: 'plans', acceptFirst: true,
    location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup', files: [file('new_art', '1-12', 'a1', 2)] });
  assert.equal(liveMarket.status, 200, JSON.stringify(liveMarket.body));
  assert.ok(liveMarket.body.shops.some(shop => shop.supplierId === 'live_shop' && shop.selectable && shop.quote.totalMinor === 8650));
  const successorPath = '/orders/' + moved.body.orderId;
  if (shopAnswer === 'declined') {
    const refused = await api('replacement', 'POST', successorPath + '/express/decline', { reason: 'Cannot take job' });
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
  } else {
    const successor = (await loadStore(db)).orders.find(row => row.id === moved.body.orderId);
    await sweepAtDeadline(db, successor.shopAcceptance.deadlineAt);
  }
  const pickLive = await api('client', 'POST', successorPath + '/express/reroute', {
    action: 'pick', supplierId: 'live_shop', expectedTotalMinor: 8650,
  });
  assert.equal(pickLive.body.error, 'express_shop_unavailable');
  const store = await loadStore(db);
  assert.deepEqual(store.orders.map(row => row.id).sort(), [orderId, moved.body.orderId].sort());
  assert.ok(store.orders.every(row => row.reviewData && row.expressOrder.requestId === orderId));
  assert.equal(store.orders.find(row => row.id === moved.body.orderId).shopAcceptance.status, shopAnswer);
  const order = store.orders.find(row => row.id === orderId);
  assert.equal(store.auditLog.filter(row => row.orderId === orderId && row.action === 'express.file_replacement_refund_reconciled').length, 1);
  assert.equal(order.payments.initial.confirmationSource, 'review_data');
  assert.equal(order.state, 'cancelled');
  assert.ok(order.payoutMilestones.every(stage => stage.status !== 'released'));
  for (const table of ['shopMoneyLedger', 'supplierVerificationLedger']) {
    assert.ok(store[table].every(entry => ![orderId, moved.body.orderId].includes(entry.orderId)), table);
  }
  for (const table of ['orderChanges', 'orderChangePayments', 'orderChangePayouts', 'refundRequests', 'refundSettlements',
    'refundAttempts', 'refundPayments', 'refundSupplierPayouts']) assert.equal(store[table].length, 0, table);
}

for (const answer of ['declined', 'timed_out']) {
  test('review Plans replacement and its successor stay simulated when ' + answer, { skip }, t => reviewReplacementJourney(t, answer));
}

test('cash-enabled review successor refuses counter cash and legacy cash pickup without booking a receivable', { skip }, async t => {
  const { api, db, path, lineId, post } = await setup(t, { productType: 'plans', paper: 'a1', configure: store => {
    for (const user of store.users) if (['client', 'supplier', 'replacement'].includes(user.id)) user.reviewData = true;
    store.settings.cash = { ...store.settings.cash, enabled: true };
    store.settings.shopMoney = { ...store.settings.shopMoney, weeklyNettingEnabled: false };
    store.shopMoneyEvents.push({ id: 'replacement-cash-policy', key: 'policy:replacement:1', kind: 'policy',
      supplierId: 'replacement', at: AT, data: { counterCashEnabled: true, version: 1 } });
  } });
  await payOrder(api, path);
  const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-12', 'a1')));
  const { pending } = sent.body.expressOrder.fileReplacement;
  assert.equal((await post('supplier', 'file-replacement/respond', { id: pending.id, decision: 'decline' })).status, 200);
  assert.equal((await post('ops', 'file-replacement/reconcile', { id: pending.id, amountMinor: 4350 })).status, 200);
  const moved = await post('client', 'reroute', { action: 'pick', supplierId: 'replacement', expectedTotalMinor: 4350 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const successorId = moved.body.orderId, successorPath = '/orders/' + successorId;
  assert.equal((await api('replacement', 'POST', successorPath + '/express/accept', {})).status, 200);

  const options = async () => (await api('client', 'GET', successorPath)).body.order.expressOrder.payment.options;
  const offered = await options();
  assert.equal(offered.defaultMethod, 'qr_ph');
  assert.deepEqual(offered.methods.find(method => method.method === 'cash_at_pickup'), {
    method: 'cash_at_pickup', available: false, reason: 'review_data_money_forbidden',
  });
  // Previously saved options and a later account mark change must not authorize cash.
  await db.transaction(async () => {
    const store = await loadStore(db);
    const savedOptions = store.orders.find(order => order.id === successorId).expressOrder.paymentOptions;
    savedOptions.defaultMethod = 'cash_at_pickup';
    Object.assign(savedOptions.methods.find(method => method.method === 'cash_at_pickup'), { available: true, reason: null });
    await saveStore(db, store);
  });
  await markAccount(api, 'client', false);
  assert.deepEqual(await options(), offered);
  const selection = await api('client', 'POST', successorPath + '/express/pay', { method: 'cash_at_pickup' });
  assert.equal(selection.status, 409, JSON.stringify(selection.body));
  assert.equal(selection.body.error, 'review_data_money_forbidden');

  // An older build may already have released the job after the client selected counter cash.
  await db.transaction(async () => {
    const store = await loadStore(db);
    const order = store.orders.find(row => row.id === successorId);
    assert.equal(order.state, 'awaiting_initial_payment');
    order.state = 'ready_for_dispatch';
    order.paymentMethod = 'counter_cash';
    order.paymentStatus = 'cash_due';
    order.expressOrder.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: AT };
    Object.assign(order.payments.initial, { method: 'cash', submittedAt: AT });
    await saveStore(db, store);
  });
  const before = await loadStore(db);
  const code = before.orders.find(order => order.id === successorId).expressOrder.pickupCode;
  for (const body of [{ code }, { code, cashReceived: true }, { code, cashReceived: true }]) {
    const result = await api('replacement', 'POST', successorPath + '/express/pickup', body);
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error, 'review_data_money_forbidden');
  }
  const after = await loadStore(db);
  const order = after.orders.find(row => row.id === successorId);
  assert.equal(order.state, 'ready_for_dispatch');
  assert.equal(order.payments.initial.status, 'not_submitted');
  assert.equal(order.expressOrder.pickedUpAt, undefined);
  assert.ok(!after.shopMoneyEvents.some(event => event.kind === 'counter_cash' && event.data.orderId === successorId));
  assert.equal(shopMoneyBalances(after, 'replacement', AT).owingMinor, shopMoneyBalances(before, 'replacement', AT).owingMinor);
  assert.equal(verificationSummary(after, 'replacement', AT).recoveryDueMinor, verificationSummary(before, 'replacement', AT).recoveryDueMinor);
});

test('switching to Test Operations preserves private live command keys', { skip }, async t => {
  const { api, path, db, lineId, post } = await setup(t, { configure: store => {
    for (const user of store.users) if (['client', 'supplier'].includes(user.id)) user.reviewData = true;
    store.orders.push({ ...fixture().orders[0], clientId: 'other', supplierId: 'replacement' });
    const receipt = store.files.find(f => f.fileId === 'review_payment');
    for (const [fileId, ownerId] of [['live_sample', 'other'], ['review_sample', 'client']]) {
      store.files.push({ ...structuredClone(receipt), fileId, ownerId, objectKey: ownerId + '/' + fileId });
    }
  } });
  const proposed = await api('replacement', 'POST', '/orders/order/change-requests', {
    proposedSpec: 'Add staples', extraPrincipalMinor: 1000, reason: 'Live change',
  });
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
  const liveChange = '/orders/order/change-requests/' + proposed.body.changeRequest.id;
  assert.equal((await api('other', 'POST', liveChange + '/answer', { expectedVersion: 1, answer: 'accept' })).status, 200);
  assert.equal((await api('other', 'POST', liveChange + '/payment', {
    expectedVersion: 2, reference: 'LIVE-REFERENCE', proofFileId: 'live_sample',
  })).status, 200);
  const key = 'operations-proof-decision';
  const liveDecision = await api('ops', 'POST', liveChange + '/payment/reject', {
    expectedVersion: 3, reason: 'Live proof unreadable',
  }, { key });
  assert.equal(liveDecision.status, 200, JSON.stringify(liveDecision.body));

  await markAccount(api, 'ops', true);
  assert.equal((await api('ops', 'POST', liveChange + '/payment/confirm', {})).body.error, 'order_not_found');
  await payOrder(api, path);
  const ordinary = await api('supplier', 'POST', path + '/change-requests', {
    lineItemId: lineId, proposedSpec: 'Add a staple', reason: 'Ordinary change on a marked order',
  });
  assert.equal(ordinary.status, 201, JSON.stringify(ordinary.body));
  const ordinaryPath = path + '/change-requests/' + ordinary.body.changeRequest.id;
  assert.equal((await api('ops', 'POST', ordinaryPath + '/payment/reject', {})).body.error, 'test_operations_forbidden');
  assert.equal((await api('client', 'POST', ordinaryPath + '/answer', { expectedVersion: 1, answer: 'decline' })).status, 200);
  const opening = await post('client', 'file-replacement', {
    ...replace(lineId, file('new_art', '1-12', 'a4', 2)), expectedTotalMinor: 8650,
  });
  assert.equal(opening.status, 200, JSON.stringify(opening.body));
  const { changeId, version, amountMinor } = opening.body.expressOrder.fileReplacement.payment;
  const reviewPay = path + '/change-requests/' + changeId + '/payment';
  const proof = await api('client', 'POST', reviewPay, { expectedVersion: version, reference: 'REVIEW-SAMPLE', proofFileId: 'review_sample' });
  assert.equal(proof.status, 200);
  const confirmation = { expectedVersion: proof.body.changeRequest.version, amountMinor, reason: 'Checked sample' };
  const conflict = await api('ops', 'POST', reviewPay + '/confirm', confirmation, { key });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error, 'change_request_idempotency_conflict');
  assert.equal(conflict.body.changeRequest, undefined);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  assert.equal((await api('ops', 'POST', reviewPay + '/confirm', confirmation, { key: 'review-only-decision' })).status, 200);
  const store = await loadStore(db);
  assert.deepEqual(store.refundCommands.filter(row => row.actorId === 'ops' && row.requestKey === key)
    .map(row => row.response.body), [liveDecision.body]);
});

test('a refused paid Plans replacement refunds both collections before opening the shop map', { skip }, async t => {
  const { api, path, lineId, post } = await setup(t, {
    productType: 'plans', paper: 'a1',
    configure: store => {
      const template = store.files.find(row => row.fileId === 'review_payment');
      for (const [fileId, ownerId, purpose] of [
        ['topup_payment', 'client', 'payment_proof'], ['client_refund_qr', 'client', 'refund_qr'],
        ['replacement_refund_receipt', 'ops', 'refund_receipt'],
      ]) store.files.push({ ...structuredClone(template), fileId, ownerId, purpose, objectKey: `files/${fileId}.jpg` });
    },
  });
  await payOrder(api, path);
  const start = await post('client', 'file-replacement', {
    ...replace(lineId, file('new_art', '1-12', 'a1', 2)), expectedTotalMinor: 8650,
  });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const payment = start.body.expressOrder.fileReplacement.payment;
  const payPath = path + '/change-requests/' + payment.changeId + '/payment';
  const submitted = await api('client', 'POST', payPath, {
    expectedVersion: payment.version, reference: 'PLANS-DIFFERENCE', proofFileId: 'topup_payment',
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const verified = await api('ops', 'POST', payPath + '/confirm', {
    expectedVersion: submitted.body.changeRequest.version, amountMinor: 4300, reason: 'Verified settled QR transfer',
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const { pending } = (await api('client', 'GET', path)).body.order.expressOrder.fileReplacement;
  const declined = await post('supplier', 'file-replacement/respond', { id: pending.id, decision: 'decline' });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  assert.equal((await post('client', 'reroute', { action: 'find_shop' })).body.error, 'express_file_replacement_refund_pending');
  const bypass = await post('ops', 'file-replacement/reconcile', { id: pending.id, amountMinor: 8650, simulated: true });
  assert.equal(bypass.status, 409);
  assert.equal((await post('client', 'reroute', { action: 'find_shop' })).body.error, 'express_file_replacement_refund_pending');
  const requests = await api('ops', 'GET', path + '/refund-requests');
  const [request] = requests.body.refunds;
  assert.equal(request.status, 'requested');
  const refundPath = '/refund-requests/' + request.id;
  const destination = await api('client', 'PATCH', refundPath + '/destination', {
    expectedVersion: request.version, qrFileId: 'client_refund_qr', provider: 'other', accountName: 'Test client', ownershipConfirmed: true,
  });
  assert.equal(destination.status, 200, JSON.stringify(destination.body));
  const reviewed = await api('ops', 'POST', refundPath + '/review', {
    expectedVersion: destination.body.refund.version, destinationVerified: true, substantiated: true, reason: 'Checked destination ownership',
  });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const terms = { expectedVersion: reviewed.body.refund.version, totalMinor: 8650, shopEntitlementMinor: 0, riderEntitlementMinor: 0,
    workStopped: true, shopAgreement: 'No work performed', deliveryEvidence: 'Pickup order', reason: 'Shop refused the replacement file' };
  const settled = await api('ops', 'POST', refundPath + '/settle', terms);
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.equal(settled.body.refund.settlement.principalMinor, 7200);
  assert.equal(settled.body.refund.settlement.feeMinor, 1450);
  assert.equal((await api('client', 'GET', path + '/express/reroute/shops')).body.error, 'express_file_replacement_refund_pending');
  const reserved = await api('ops', 'POST', refundPath + '/payment-attempts', {
    expectedVersion: settled.body.refund.version, destinationRevision: settled.body.refund.destination.revision,
    destinationVerified: true, provider: 'other', sourceWallet: 'ops-test', reason: 'Paying verified refund',
  });
  assert.equal(reserved.status, 200, JSON.stringify(reserved.body));
  const refunded = await api('ops', 'POST', refundPath + '/payments', {
    expectedVersion: reserved.body.refund.version, amountMinor: 8650, attemptId: reserved.body.refund.attempt.id,
    receiptFileId: 'replacement_refund_receipt', reference: 'PLANS-RETURN', paidAt: AT, reason: 'Transfer recorded',
  });
  assert.equal(refunded.status, 200, JSON.stringify(refunded.body));
  const { expressOrder } = (await api('client', 'GET', path)).body.order;
  assert.equal(expressOrder.reroute.status, 'discussion_map');
  const map = await api('client', 'GET', path + '/express/reroute/shops');
  assert.equal(map.status, 200, JSON.stringify(map.body));
  const candidate = map.body.shops.find(row => row.supplierId === 'replacement');
  assert.equal(candidate.quote.totalMinor, 8650);
  const moved = await post('client', 'reroute', { action: 'pick', supplierId: candidate.supplierId, expectedTotalMinor: 8650 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.expressOrder.money.printedPages, 24);
  assert.equal(moved.body.expressOrder.payment.status, 'not_submitted');
  // A paid-refund successor has replacement history but is not a same-shop re-send.
  const successor = await api('replacement', 'GET', '/orders/' + moved.body.orderId);
  assert.equal(successor.status, 200, JSON.stringify(successor.body));
  assert.equal(successor.body.order.expressOrder.fileReplacementResend, false);
});

test('an unpriced Plans replacement records exactly the verified original payment as owed', { skip }, async t => {
  const { api, path, lineId, post } = await setup(t, { productType: 'plans', paper: 'a1' });
  await payOrder(api, path);
  const input = replace(lineId, file('new_art', '1-3', 'a0'));
  const preview = await post('client', 'file-replacement/preview', input);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.preview.quoteStatus, 'no_shop_price');
  assert.equal(preview.body.preview.newUnitCount, 3);
  assert.equal((await api('ops', 'GET', path + '/refund-requests')).body.refunds.length, 0);
  const sent = await post('client', 'file-replacement', { ...input, confirmNoShopPrice: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.expressOrder.fileReplacement.latest.shopAnswer, 'no_shop_price');
  assert.equal(sent.body.expressOrder.fileReplacement.refund.amountMinor, 4350);
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
});

test('an unsubmitted QR top-up can be cancelled or expires at five minutes without sending artwork', { skip }, async t => {
  const { api, db, path, lineId, post, orderId } = await setup(t, { configure: store => {
    addStaff(store);
    store.shopMemberships.push({ shopId: 'supplier', userId: 'rider', role: 'staff', status: 'removed', createdAt: AT, updatedAt: AT });
  } });
  await payOrder(api, path);
  const pinged = await realtimeFrames(t);
  const input = { ...replace(lineId, file('new_art', '1-12', 'a4', 2)), expectedTotalMinor: 8650 };
  const first = await post('client', 'file-replacement', input);
  assertShopTeamPinged(await pinged(orderId), 'hold opened');
  for (const job of await shopViews(api, path, orderId)) {
    assert.deepEqual(job.expressOrder.fileReplacement.workHold, { reason: 'awaiting_client_top_up', deadlineAt: at(300) });
    assert.equal(job.expressOrder.fileReplacement.pending, null);
    assert.equal(job.expressOrder.fileReplacement.latest, null);
    assert.equal(job.expressOrder.fileReplacement.payment, undefined);
    assert.deepEqual(job.expressOrder.printSettings, []);
    assert.deepEqual(job.expressOrder.artworkReads, []);
    assert.deepEqual(job.artworkFileIds, []);
    assert.deepEqual(job.productionItems, []);
    assert.equal(job.transitionReadiness.ready_for_dispatch.allowed, false);
  }
  const download = scopedFile(path, 'discussion_art', 'download');
  assert.equal((await rawRedirect(api, 'supplier', download)).status, 403);
  assert.equal((await api('supplier', 'POST', path + '/transition', { state: 'ready_for_dispatch' })).body.error,
    'express_file_replacement_pending');
  assert.equal((await post('supplier', 'file-replacement/respond', {
    id: first.body.expressOrder.fileReplacement.payment.id, decision: 'decline',
  })).body.error, 'express_file_replacement_not_pending');
  await pinged(orderId);
  const cancelled = await post('client', 'file-replacement/cancel-payment', { id: first.body.expressOrder.fileReplacement.payment.id });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assertShopTeamPinged(await pinged(orderId), 'hold cancelled');
  assert.equal(cancelled.body.expressOrder.fileReplacement.changesLeft, 2);
  assert.equal(cancelled.body.expressOrder.fileReplacement.latest.shopAnswer, 'payment_cancelled');
  const resumed = (await api('supplier', 'GET', path)).body.order.expressOrder;
  assert.equal(resumed.fileReplacement?.workHold, undefined);
  assert.equal(resumed.artworkReads[0].downloadPath, download);
  assert.equal(resumed.printSettings[0].fileId, 'discussion_art');
  const opened = await post('client', 'file-replacement', input);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assertShopTeamPinged(await pinged(orderId), 'hold reopened');
  const payPath = path + '/change-requests/' + opened.body.expressOrder.fileReplacement.payment.changeId + '/payment';
  const expiredApi = await apiForTest(t, domainClockEnv(at(300)));
  const lateSubmission = await expiredApi('client', 'POST', payPath, {
    expectedVersion: 1, reference: 'LATE-TOPUP', proofFileId: 'review_payment',
  });
  assert.equal(lateSubmission.status, 409);
  assert.ok(['express_payment_expired', 'change_payment_unavailable'].includes(lateSubmission.body.error));
  // The late API's own sweep timer is the only sweeper: wait for its committed expiry pings.
  const teamPinged = pinged => ['orders', 'jobs'].every(resource => ['supplier', 'other'].every(user => pinged(resource).has(user)));
  assertShopTeamPinged(await pinged(orderId, teamPinged), 'hold expired');
  for (const job of await shopViews(api, path, orderId)) {
    assert.equal(job.expressOrder.fileReplacement?.workHold, undefined);
    assert.equal(job.expressOrder.printSettings[0].fileId, 'discussion_art');
  }
  const { order } = (await api('client', 'GET', path)).body;
  assert.equal(order.expressOrder.fileReplacement.latest.shopAnswer, 'payment_expired');
  assert.equal(order.expressOrder.fileReplacement.changesLeft, 2);
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 200);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  const store = await loadStore(db);
  assert.equal(store.orderChangePayments.filter(row => row.orderId === orderId).length, 0);
  assert.equal(store.refundRequests.length, 0);
});

async function openStream(t, api, user, headers = {}) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const res = await api(user, 'GET', '/notifications/stream', null, { headers, stream: true, signal: abort.signal });
  assert.equal(res.status, 200);
  let text = '';
  const reader = res.body.getReader();
  (async () => { try { for (;;) { const r = await reader.read(); if (r.done) break; text += new TextDecoder().decode(r.value); } } catch {} })();
  return () => text;
}
const shopStream = shopId => ({ 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': shopId });
const frameCount = (text, resource, orderId) => text.split(`{"resource":"${resource}","id":"${orderId}"}`).length - 1;

test('top-up hold pings reach only active members of the assigned shop on that shop\'s stream', { skip }, async t => {
  const { api, db, path, lineId, post, orderId } = await setup(t, { configure: store => {
    addStaff(store);
    for (const userId of ['other', 'supplier']) {
      store.shopMemberships.push({ shopId: 'replacement', userId, role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
    }
    store.shopMemberships.push({ shopId: 'supplier', userId: 'rider', role: 'staff', status: 'removed', createdAt: AT, updatedAt: AT });
  } });
  await payOrder(api, path);
  const streams = {
    ownerAssigned: await openStream(t, api, 'supplier', shopStream('supplier')),
    ownerOtherShop: await openStream(t, api, 'supplier', shopStream('replacement')),
    staffAssigned: await openStream(t, api, 'other', shopStream('supplier')),
    staffOtherShop: await openStream(t, api, 'other', shopStream('replacement')),
    staffNoShop: await openStream(t, api, 'other'),
  };
  const pinged = await realtimeFrames(t);
  const input = { ...replace(lineId, file('new_art', '1-12', 'a4', 2)), expectedTotalMinor: 8650 };
  const first = await post('client', 'file-replacement', input);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assertShopTeamPinged(await pinged(orderId, p => p('orders').has('other') && p('jobs').has('other')), 'hold opened');
  for (const resource of ['orders', 'jobs']) {
    for (const name of ['ownerAssigned', 'staffAssigned']) {
      for (let n = 0; n < 200 && !frameCount(streams[name](), resource, orderId); n++) await delay(50);
    }
  }
  await delay(300);
  for (const resource of ['orders', 'jobs']) {
    // One hint per resource in the selected assigned shop: no unscoped duplicate for the primary owner.
    assert.equal(frameCount(streams.ownerAssigned(), resource, orderId), 1, 'owner assigned shop ' + resource);
    assert.equal(frameCount(streams.staffAssigned(), resource, orderId), 1, 'staff assigned shop ' + resource);
  }
  // No hold refresh on another shop's context; the owner's generic order-change payouts hint is unchanged.
  for (const resource of ['orders', 'jobs']) assert.equal(frameCount(streams.ownerOtherShop(), resource, orderId), 0, 'owner other shop ' + resource);
  for (const name of ['staffOtherShop', 'staffNoShop']) {
    assert.equal(streams[name]().includes(orderId), false, name + ' gets no order ID: ' + streams[name]());
  }
  const cancelled = await post('client', 'file-replacement/cancel-payment', { id: first.body.expressOrder.fileReplacement.payment.id });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  await pinged(orderId, p => p('jobs').has('other'));
  // The shop's primary account is removed from its own shop; the order stays with the shop.
  await db.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at) VALUES('supplier','supplier','owner','removed',$1,$1)
    ON CONFLICT (shop_id,user_id) DO UPDATE SET status='removed'`, [AT]);
  const reopened = await post('client', 'file-replacement', input);
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  const frames = await pinged(orderId, p => p('orders').has('other') && p('jobs').has('other'));
  for (const resource of ['orders', 'jobs']) {
    assert.ok(frames(resource).has('other'), 'active staff ' + resource);
    assert.ok(!frames(resource).has('rider'), 'removed staff ' + resource);
    assert.ok(!frames(resource).has('supplier'), 'removed primary owner ' + resource);
  }
});

async function settingsPatch(api, patch) {
  const settings = (await api('admin', 'GET', '/settings')).body;
  return api('admin', 'PATCH', '/settings', { expectedVersion: settings.version, reason: 'Replacement rollout test', ...patch });
}

test('rollout requires the legacy URLs to drain and switch-off keeps an outstanding offer reviewable', { skip }, async t => {
  const { api, path, lineId } = await setup(t, { configure: store => {
    store.settings.expressFileReplacementEnabled = false;
    store.settings.expressFileReplacementScopedReadsEnabled = false;
    delete store.settings.expressFileReplacementDirectUrlsDrainUntil;
  } });
  assert.equal((await settingsPatch(api, { expressFileReplacementEnabled: true })).body.error, 'express_file_replacement_scoped_reads_required');
  const prepared = await settingsPatch(api, { expressFileReplacementScopedReadsEnabled: true });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal(prepared.body.settings.expressFileReplacementDirectUrlsDrainUntil, at(900));
  assert.equal((await settingsPatch(api, { expressFileReplacementEnabled: true })).body.error, 'express_file_replacement_direct_urls_draining');

  await payOrder(api, path);
  const later = await apiForTest(t, domainClockEnv(at(900)));
  assert.equal((await settingsPatch(later, { expressFileReplacementEnabled: true })).status, 200);
  // Keep the offer and the lifecycle sweep on the same clock after the drain.
  const post = (actor, action, data) => later(actor, 'POST', path + '/express/' + action, data);
  const { body, status } = await post('client', 'file-replacement', replace(lineId, file('new_art', '1')));
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal((await settingsPatch(later, { expressFileReplacementEnabled: false })).status, 200);
  const pending = body.expressOrder.fileReplacement.pending;
  assert.equal((await post('supplier', 'file-replacement/respond', { id: pending.id, decision: 'accept' })).status, 200);
  assert.equal((await post('client', 'file-replacement', replace(lineId, file('third_art', '1')))).body.error, 'express_file_replacement_disabled');
  assert.equal((await later('supplier', 'GET', path)).body.order.expressOrder.printSettings[0].fileId, 'new_art');
});

async function overlapWrites(db, callbacks) {
  let completed;
  let mostWaiting = 0;
  try {
    await db.transaction(async () => {
      completed = Promise.all(callbacks.map(call => call()));
      for (let attempt = 0; attempt < 600; attempt++) {
        const { rowCount } = await db.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND objid::bigint=(hashtext($1)::bigint & 4294967295)`, [DOMAIN_MUTATION_LOCK]);
        mostWaiting = Math.max(mostWaiting, rowCount);
        if (rowCount >= callbacks.length) return;
        await delay(25);
      }
      assert.fail(`expected both API writes at the same PostgreSQL advisory lock, observed ${mostWaiting}`);
    });
  } catch (error) {
    await completed?.catch(() => {});
    throw error;
  }
  return completed;
}

async function checkoutFacts(db, orderId) {
  const store = await loadStore(db);
  const { totalMinor, payments, paymentAllocations, payoutMilestones, serviceFeeMinor, supplierSubtotalMinor } =
    store.orders.find(row => row.id === orderId);
  return { totalMinor, payments, paymentAllocations, payoutMilestones, serviceFeeMinor, supplierSubtotalMinor,
    invoice: store.orderInvoices.find(row => row.orderId === orderId).snapshot };
}

test('Printing and replacement from different API processes serialize at the advisory lock', { skip }, async t => {
  const { api, db, orderId, path, lineId, post, waitForStorage } = await setup(t);
  const otherApi = await apiForTest(t, domainClockEnv(AT));
  await payOrder(api, path);
  const before = await checkoutFacts(db, orderId);
  const [sent, printing] = await overlapWrites(db, [
    () => post('client', 'file-replacement', replace(lineId, file('new_art', '1'))),
    () => otherApi('supplier', 'POST', path + '/transition', { state: 'production' }),
  ]);
  assert.deepEqual([sent.status, printing.status].sort(), [200, 409]);
  const { order } = (await api('supplier', 'GET', path)).body;
  if (sent.status === 200) {
    assert.equal(order.state, 'payment_authorized');
    assert.equal(order.expressOrder.fileReplacement.pending.printSettings.fileId, 'new_art');
    assert.equal(printing.body.error, 'express_file_replacement_pending');
  } else {
    assert.equal(order.state, 'production');
    assert.equal(order.expressOrder.printSettings[0].fileId, 'discussion_art');
    assert.equal(sent.body.error, 'express_file_replacement_locked');
    await waitForStorage();
    assert.equal((await rawRedirect(api, 'supplier', scopedFile(path, 'discussion_art', 'download'))).status, 307);
  }
  assert.deepEqual(await checkoutFacts(db, orderId), before);
});

test('two overlapping sends cannot spend the last replacement slot twice', { skip }, async t => {
  const { api, db, orderId, path, lineId, post } = await setup(t);
  const otherApi = await apiForTest(t, domainClockEnv(AT));
  await payOrder(api, path);
  const first = await post('client', 'file-replacement', replace(lineId, file('new_art', '1')));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal((await post('supplier', 'file-replacement/respond',
    { id: first.body.expressOrder.fileReplacement.pending.id, decision: 'accept' })).status, 200);
  const before = await checkoutFacts(db, orderId);
  const route = path + '/express/file-replacement';
  const results = await overlapWrites(db, [
    () => api('client', 'POST', route, replace(lineId, file('third_art', '1'))),
    () => otherApi('client', 'POST', route, replace(lineId, file('fourth_art', '1'))),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(results.find(result => result.status === 409).body.error, 'express_file_replacement_limit');
  const store = await loadStore(db);
  assert.equal(store.orders.find(row => row.id === orderId).expressOrder.fileReplacements.length, 2);
  assert.equal(store.auditLog.filter(row => row.orderId === orderId && row.action === 'express.file_replacement_sent').length, 2);
  assert.equal(store.notifications.filter(row => row.orderId === orderId && row.userId === 'supplier'
    && row.type === 'express_file_replacement_sent').length, 2);
  assert.deepEqual(await checkoutFacts(db, orderId), before);
});

test('identical concurrent idempotency keys send just one unpaid successor across processes', { skip }, async t => {
  const { api, db, orderId, path, lineId } = await setup(t);
  const otherApi = await apiForTest(t, domainClockEnv(AT));
  const startingReads = await Promise.all([api('client', 'GET', path), otherApi('client', 'GET', path)]);
  assert.ok(startingReads.every(result => result.status === 200));
  const route = path + '/express/file-replacement';
  const request = replace(lineId, file('new_art', '1'));
  const options = { key: 'overlapping-unpaid-resend' };
  const results = await overlapWrites(db, [
    () => api('client', 'POST', route, request, options),
    () => otherApi('client', 'POST', route, request, options),
  ]);
  for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(results[0].body.orderId, results[1].body.orderId);
  const store = await loadStore(db);
  const requests = store.orders.filter(row => row.expressOrder?.requestId === orderId);
  assert.equal(requests.length, 2);
  assert.equal(requests.find(row => row.id === orderId).expressOrder.fileReplacements.length, 1);
  assert.equal(store.auditLog.filter(row => row.orderId === orderId && row.action === 'express.file_replacement_sent').length, 1);
  assert.equal(store.notifications.filter(row => row.orderId === results[0].body.orderId && row.userId === 'supplier'
    && row.type === 'express_file_replacement_sent').length, 1);
  assert.ok(requests.every(row => row.payments.initial.status === 'not_submitted'));
});

function prepareFixture(store, input, pages) {
  const source = store.files.find(row => row.fileId === input.fileId);
  const request = expressPrintRequest(store.settings, input, 'documents');
  const key = analysisKey(request);
  const outputFileId = input.fileId + '_prepared';
  source.colourAnalyses = [{ request, key, status: 'ready', outputFileId, requestedAt: AT, completedAt: AT,
    pages: pages.map((page, index) => ({ page, outputPage: index + 1, strongColourBps: 0, printColour: 'bw' })) }];
  store.files.push({ ...structuredClone(source), fileId: outputFileId, objectKey: `private/${outputFileId}.pdf`,
    detected: { pageCount: pages.length }, colourAnalyses: [], expressRendering: { key, sourceFileId: source.fileId, request },
    preview: { status: 'ready', size: 100 } });
}

test('a prepared V2 A3 change replaces only the effective output and an unpaid refusal goes to the map', { skip }, async t => {
  const preparedSettings = { printVersion: 2, orientation: 'portrait', colourMode: 'all_bw' };
  const original = { ...file('discussion_art', '1-2', 'a3'), ...preparedSettings };
  const candidate = { ...file('new_art', '2', 'a3'), ...preparedSettings };
  const { api, path, post, lineId, waitForStorage } = await setup(t, { paper: 'a3', initialFile: original, configure: store => {
    prepareFixture(store, original, [1, 2]);
    prepareFixture(store, candidate, [2]);
  } });
  await waitForStorage();
  const before = await api('supplier', 'GET', path);
  assert.equal(before.body.order.expressOrder.printSettings[0].fileId, 'discussion_art_prepared');
  const cached = scopedFile(path, 'discussion_art_prepared', 'preview') + '?page=1';
  assert.equal((await rawRedirect(api, 'supplier', cached)).status, 307);
  const sent = await post('client', 'file-replacement', replace(lineId, candidate));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.expressOrder.product.code, 'a3');
  assert.equal(sent.body.expressOrder.printSettings[0].fileId, 'new_art_prepared');
  const next = '/orders/' + sent.body.orderId;
  assert.equal((await rawRedirect(api, 'supplier', cached)).status, 403);
  assert.equal((await rawRedirect(api, 'supplier', scopedFile(next, 'new_art', 'download'))).status, 403);
  assert.equal((await rawRedirect(api, 'supplier', scopedFile(next, 'new_art_prepared', 'download'))).status, 307);
  assert.equal((await api('supplier', 'POST', next + '/express/decline', { reason: 'Unavailable' })).status, 200);
  assert.equal((await api('client', 'GET', next)).body.order.expressOrder.reroute.status, 'discussion_map');
});

test('replacing a pending Ask price file keeps the same shop and restarts pricing without a charge', { skip }, async t => {
  const { api, path, lineId, post } = await setup(t, { askPrice: true, configure: store => {
    store.settings.expressAskPriceVisible = true;
    store.settings.expressAskPriceAutoLive = true;
    for (const listing of store.catalogItems) listing.express = false;
  } });
  const body = replace(lineId, file('new_art', '1-2'));
  const preview = await post('client', 'file-replacement/preview', body);
  assert.equal(preview.body.preview.quoteStatus, 'awaiting_shop');
  const resent = await post('client', 'file-replacement', body);
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.equal(resent.body.expressOrder.currentSupplierId, 'supplier');
  assert.equal(resent.body.expressOrder.acceptBy, at(60));
  assert.equal(resent.body.expressOrder.priceDiscussion.status, 'awaiting_prices');
  const next = '/orders/' + resent.body.orderId;
  const old = await api('client', 'GET', path);
  assert.equal(old.body.order.expressOrder.request.nextOrderId, resent.body.orderId);
  const prices = await api('supplier', 'POST', next + '/express/ask-price', { pricesMinor: { documents: { bwMinor: 400, colourMinor: 700 } } });
  assert.equal(prices.status, 200, JSON.stringify(prices.body));
  assert.equal(prices.body.expressOrder.priceDiscussion.status, 'price_sent');
});

for (const askPrice of [false, true]) test('unpaid preview replacement uses the saved limit before superseding ' +
  (askPrice ? 'Ask price' : 'a listed price'), { skip }, async t => {
  const { db, post, lineId, orderId } = await setup(t, { askPrice, configure(store) {
    if (!askPrice) return;
    store.settings.expressAskPriceVisible = true;
    store.settings.expressAskPriceAutoLive = true;
    for (const listing of store.catalogItems) listing.express = false;
  } });
  // The limit at send was 20. There is no current enrollment or override.
  const policy = { services: previewServices([{ service_id: 'ap_document_printing', quantity: 20, version: 3 }]) };
  const saved = directOrderDecision(policy, [{ express: 'documents', quantity: 12 }], AT);
  await db.transaction(async () => {
    const store = await loadStore(db);
    store.orders[0].bigOrderDecision = saved;
    await saveStore(db, store);
  });
  const over = replace(lineId, file('new_art', '1-10', 'a4', 2));
  for (const action of ['file-replacement/preview', 'file-replacement']) {
    const refused = await post('client', action, over);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'big_order_request_required');
    assert.deepEqual(refused.body.triggers[0], { ...saved.products[0], orderedQuantity: 20 });
  }
  const before = await loadStore(db);
  assert.equal(before.orders.length, 1);
  assert.equal(before.orders[0].state, 'supplier_assigned');
  assert.equal(before.orders[0].expressOrder.fileReplacements, undefined);
  const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-9', 'a4', 2)));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const after = await loadStore(db);
  assert.deepEqual(after.orders.find(o => o.id === orderId).bigOrderDecision, saved);
  assert.deepEqual(after.orders.find(o => o.id === sent.body.orderId).bigOrderDecision.products,
    [{ ...saved.products[0], orderedQuantity: 18 }]);
});

for (const mode of ['verified', 'simulated', 'released']) {
  test(mode + ' multi-file top-up rechecks stored paper terms before dispatch and records the difference once', { skip }, async t => {
    const { post, api, db, orderId, path } = await setup(t, {
      initialFiles: [file('discussion_art', '1', 'long'), file('third_art', '1')],
      configure: store => {
        if (mode !== 'released') store[PAPER_PREVIEW] = true;
        if (mode === 'simulated') {
          for (const user of store.users) {
            if (['client', 'supplier', 'replacement', 'ops'].includes(user.id)) user.reviewData = true;
          }
        }
        store.files.push({ ...structuredClone(store.files.find(entry => entry.fileId === 'review_payment')),
          fileId: 'topup_payment', objectKey: 'client/difference.jpg' });
      },
    });
    await payOrder(api, path);
    const before = await loadStore(db);
    const order = before.orders.find(row => row.id === orderId);
    const line = before.orderLineItems.find(row => row.orderId === orderId && row.sortOrder === 1);
    const input = replace(line.id, file('new_art', '1-12'));
    const { preview } = (await post('client', 'file-replacement/preview', input)).body;
    assert.equal(preview.requiresPayment, true);
    const opening = await post('client', 'file-replacement', { ...input, expectedTotalMinor: preview.quotedTotalMinor,
      fileReplacementAcknowledged: true });
    assert.equal(opening.status, 200, JSON.stringify(opening.body));
    const { payment } = opening.body.expressOrder.fileReplacement;
    assert.equal(payment.amountMinor, preview.differenceMinor);
    const payPath = path + '/change-requests/' + payment.changeId + '/payment';
    const proof = await api('client', 'POST', payPath, { expectedVersion: payment.version,
      reference: 'SECOND-LINE-DIFFERENCE', proofFileId: 'topup_payment' });
    assert.equal(proof.status, 200, JSON.stringify(proof.body));
    const toggle = (supplierId, long) => db.query('UPDATE supplier_profiles SET paper_preferences=$1 WHERE user_id=$2',
      [{ sizes: { documents: { long } } }, supplierId]);
    await toggle('supplier', false);
    const terms = { expectedVersion: proof.body.changeRequest.version, amountMinor: payment.amountMinor, reason: 'Verified transfer' };
    const confirm = (body, key) => api('ops', 'POST', payPath + '/confirm', body, { key });
    assert.equal((await confirm({ ...terms, amountMinor: terms.amountMinor - 1 }, 'wrong-amount')).body.error, 'change_payment_mismatch');
    const verified = await confirm(terms, 'confirm-once');
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.changeRequest.status, 'applied');
    assert.deepEqual((await confirm(terms, 'confirm-once')).body, verified.body);
    assert.equal((await confirm(terms, 'second-confirm')).status, 409);
    const saved = await loadStore(db);
    const current = saved.orders.find(row => row.id === orderId);
    const [row] = current.expressOrder.fileReplacements;
    assert.ok(row.payment.confirmedAt);
    assert.equal(row.payment.amountMinor, payment.amountMinor);
    assert.deepEqual(saved.orderChangePayments.map(entry => entry.amountMinor), mode === 'simulated' ? [] : [payment.amountMinor]);
    assert.deepEqual(current.expressOrder.printSettings, order.expressOrder.printSettings);
    if (mode === 'released') {
      assert.equal(row.shopAnswer, 'pending');
      assert.ok(row.sentAt && row.answerBy);
      assert.equal((await post('supplier', 'file-replacement/respond', { id: row.id, decision: 'accept' })).status, 200);
      return;
    }
    assert.equal(row.shopAnswer, 'no_shop_price');
    assert.ok(!row.sentAt && !row.answerBy && !current.expressOrder.fileReplacementAnswerBy);
    assert.equal(current.shopAcceptance.status, 'withdrawn');
    assert.equal(current.expressOrder.reroute.status, 'replacement_refund_pending');
    assert.ok(!saved.notifications.some(n => n.orderId === orderId && n.type === 'express_file_replacement_sent'));
    assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
    const refund = current.expressOrder.fileReplacementRefund;
    assert.equal(refund.amountMinor, order.payments.initial.amountMinor + payment.amountMinor);
    assert.equal(refund.amountMinor, preview.quotedTotalMinor);
    assert.equal((await post('client', 'reroute', { action: 'find_shop' })).body.error, 'express_file_replacement_refund_pending');
    if (mode === 'verified') {
      assert.deepEqual(saved.refundRequests.map(entry => [entry.id, entry.status]), [[refund.requestId, 'requested']]);
      return;
    }
    assert.equal(saved.refundRequests.length, 0);
    const reconciled = await post('ops', 'file-replacement/reconcile', { id: row.id, amountMinor: refund.amountMinor });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    assert.equal(reconciled.body.expressOrder.reroute.status, 'discussion_choice');
    assert.equal((await post('client', 'reroute', { action: 'find_shop' })).status, 200);
    const candidates = async () => {
      const response = await api('client', 'GET', path + '/express/reroute/shops');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.shops;
    };
    await toggle('replacement', false);
    assert.ok(!(await candidates()).some(shop => shop.supplierId === 'replacement' && shop.selectable));
    await toggle('replacement', true);
    const shop = (await candidates()).find(entry => entry.supplierId === 'replacement');
    const moved = await post('client', 'reroute', { action: 'pick', supplierId: 'replacement', expectedTotalMinor: shop.quote.totalMinor });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const next = (await loadStore(db)).orders.find(entry => entry.id === moved.body.orderId);
    assert.equal(next.expressOrder.paperPreview, true);
    assert.deepEqual(next.expressOrder.printSettings.map(print => [print.fileId, print.paper]),
      [['discussion_art', 'long'], ['new_art', 'a4']]);
  });
}
