import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { acceptFirstWorkDue, sweepAcceptFirst } from '../src/express-accept-first.js';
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

async function setup(t, { startAt = AT, productType = 'documents', paper = 'a4', basePriceMinor = 300, copies = 1, configure } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, resetTables);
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
  for (const name of ['new_art', 'third_art', 'fourth_art']) {
    store.files.push({ ...structuredClone(store.files.find(row => row.fileId === 'discussion_art')),
      fileId: name, objectKey: 'client/' + name + '.pdf', originalFilename: name + '.pdf' });
  }
  store.settings.expressFileReplacementEnabled = true;
  configure?.(store);
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => startAt });
  const draft = await call('/express/drafts', { acceptFirst: true, productType, supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
    files: [{ fileId: 'discussion_art', copies, colour: 'bw', paper, sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
  const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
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
  return { db, api, orderId, path, lineId, waitForStorage, post: (actor, action, body = {}) => api(actor, 'POST', `${path}/express/${action}`, body) };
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
  const { db, lineId, api, orderId, waitForStorage } = await setup(t);
  const { rows: [before] } = await db.query('SELECT data->\'shopAcceptance\' AS offer FROM orders WHERE id=$1', [orderId]);
  assert.equal(before.offer.deadlineAt, at(60));
  await waitForStorage();
  const oldUrl = await api('supplier', 'GET', '/files/discussion_art/download-url');
  assert.equal(oldUrl.status, 200, JSON.stringify(oldUrl.body));
  assert.equal(oldUrl.body.expiresInSeconds, 60);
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
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 403);
  assert.equal((await api('supplier', 'GET', '/files/discussion_art/download-url')).status, 403);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 200);
  assert.equal((await api('supplier', 'POST', '/orders/' + sent.body.orderId + '/express/accept', {})).status, 200);
});

for (const productType of ['documents', 'plans']) {
  test(productType + ' keeps paid checkout and payout and refuses increases and printing races', { skip }, async t => {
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
    assert.equal(higherPreview.body.preview.canSend, false);
    assert.ok(higherPreview.body.preview.differenceMinor > 0);
    const higher = await post('client', 'file-replacement', higherFile);
    assert.equal(higher.body.error, 'express_file_replacement_payment_unavailable');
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
    const second = await post('client', 'file-replacement', replace(lineId, file('third_art', '1-2', paper)));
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

test('paid replacement timeout ends the offer and restores original access without changing payment', { skip }, async t => {
  const { db, api, post, lineId, orderId } = await setup(t);
  assert.equal((await post('supplier', 'accept')).status, 200);
  await db.transaction(async () => {
    const store = await loadStore(db);
    const order = store.orders.find(row => row.id === orderId);
    Object.assign(order.payments.initial, { status: 'confirmed', confirmedAt: AT, confirmedBy: 'ops' });
    order.state = 'payment_authorized';
    await saveStore(db, store);
  });
  const sent = await post('client', 'file-replacement', replace(lineId, file('new_art', '1-2')));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const pending = sent.body.expressOrder.fileReplacement.pending;
  const declined = await post('supplier', 'file-replacement/respond', { id: pending.id, decision: 'decline' });
  assert.equal(declined.body.error, 'express_file_replacement_declined_keep_original');
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 200);
  assert.equal((await api('supplier', 'GET', '/files/new_art')).status, 403);
  const next = await post('client', 'file-replacement', replace(lineId, file('third_art', '1-2')));
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(await acceptFirstWorkDue(db, at(60)), true);
  await db.transaction(async () => {
    const store = await loadStore(db);
    assert.equal(sweepAcceptFirst(store, { at: at(60), id }), true);
    await saveStore(db, store);
  });
  const order = (await api('client', 'GET', '/orders/' + orderId)).body.order;
  assert.equal(order.expressOrder.fileReplacement.latest.error, 'express_file_replacement_expired_keep_original');
  assert.equal(order.expressOrder.printSettings[0].fileId, 'discussion_art');
  assert.equal((await api('supplier', 'GET', '/files/discussion_art')).status, 200);
  assert.equal((await api('supplier', 'GET', '/files/third_art')).status, 403);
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
