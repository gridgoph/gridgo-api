import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadHotReadStore, loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT, id } from './fixtures/reschedule.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { ensureExpressPreview } from '../src/express-print.js';
import { retentionDecision } from '../src/file-retention-policy.js';
import { issueVoucher } from '../src/vouchers.js';

const skip = !process.env.DATABASE_URL;

async function setup(t, { artworkCreatedAt = AT } = {}) {
  const database = createDatabase(process.env);
  t.after(() => database.close());
  await resetDatabase(database, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.expressDeliveryMinimumMinor = 0;
  for (const key of ['orders', 'orderJobs', 'orderLineItems', 'orderLineItemOptions', 'orderInvoices']) store[key] = [];
  store.taxonomy = defaultTaxonomy();
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) Object.assign(item, {
    subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'],
  });
  store.files.push({ fileId: 'express_art', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'client/express.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'express.pdf', size: 100, createdAt: artworkCreatedAt, detected: { pageCount: 4 }, artworkCheck: { status: 'passed' }, references: [] },
  { fileId: 'express_qr', ownerId: 'client', purpose: 'payment_proof', state: 'ready', objectKey: 'client/qr.jpg',
    declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', originalFilename: 'qr.jpg', size: 100, createdAt: AT, references: [] });
  await database.transaction(() => saveStore(database, store));
  // Monday, 08:00 Manila: independent of the host clock and shop opening hours.
  const api = await parityApiForTest(t, false, Date.parse(AT));
  return { database, api };
}

for (const fulfillmentMode of ['pickup', 'delivery']) {
  test(`Express ${fulfillmentMode} draft survives HTTP reads, quote and checkout`, { skip }, async t => {
    const { database, api } = await setup(t);
    const location = { lat: 7.06, lng: 125.6, label: 'Client location' };
    const pages = fulfillmentMode === 'delivery' ? 3 : 4;
    const range = fulfillmentMode === 'delivery' ? '1-3' : null;
    const principalMinor = pages * 2 * 500;
    const note = fulfillmentMode === 'delivery' ? 'Keep each copy together' : '';
    const drafted = await api('client', 'POST', '/express/drafts', {
      supplierId: 'supplier', location, fulfillmentMode,
      ...(fulfillmentMode === 'delivery' ? { dropoff: { lat: 7.07, lng: 125.61, label: 'House' } } : {}),
      files: [{ fileId: 'express_art', copies: 2, colour: 'colour', paper: 'a4', sides: 'two',
        layout: 'fit_to_paper', pageRange: range, note, acceptedWarnings: ['paper_size_mismatch', 'rgb_colour'] }],
    });
    assert.equal(drafted.status, 201, JSON.stringify(drafted.body));
    const cartId = drafted.body.cartId;
    const print = { deliveryMinimumMinor: 0, colour: 'colour', paper: 'a4', paperStock: null, sides: 'two', rateMinor: 500,
      acceptedWarnings: ['paper_size_mismatch', 'rgb_colour'] };
    // Both full mutation loads and the lazy CART_READ graph must retain the same facts.
    for (const loaded of [await loadStore(database), await loadHotReadStore(database, 'clerk_client', `/me/carts/${cartId}`)]) {
      const cart = loaded.carts.find(row => row.id === cartId);
      assert.equal(cart.orderType, 'express');
      assert.deepEqual(cart.expressLocation, location);
      assert.deepEqual(loaded.cartLines.find(row => row.cartId === cartId).expressPrint, print);
    }
    const settings = await api('admin', 'GET', '/settings');
    const changedRates = await api('admin', 'PATCH', '/settings', { expectedVersion: settings.body.version,
      reason: 'Verify draft page-rate lock', expressRates: { bwMinor: 400, colourMinor: 600 } });
    assert.equal(changedRates.status, 200, JSON.stringify(changedRates.body));
    const read = await api('client', 'GET', `/me/carts/${cartId}`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.cart.clientQuote.totalMinor, drafted.body.quote.totalMinor);
    assert.equal(read.body.cart.lines[0].lineSubtotalMinor, principalMinor); // Printed pages × copies × locked PHP 5.
    const lineId = read.body.cart.lines[0].id;
    const edit = await api('client', 'PATCH', `/me/carts/${cartId}/lines/${lineId}`, { quantity: 99 });
    assert.equal(edit.status, 409);
    assert.equal(edit.body.error, 'express_draft_replace_required');
    const voucher = await api('client', 'DELETE', `/me/carts/${cartId}/voucher`);
    assert.equal(voucher.status, 200, JSON.stringify(voucher.body));
    const quote = await api('client', 'GET', `/me/carts/${cartId}/quote`);
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.equal(quote.body.quote.totalMinor, drafted.body.quote.totalMinor);
    assert.equal(quote.body.quote.serviceFeeMinor, undefined);
    const checkout = { looksRight: true, expressConfirmation: drafted.body.confirmation,
      payment: { method: 'qr_manual', reference: `EXPRESS-${fulfillmentMode}`, proofFileId: 'express_qr' } };
    for (const invalid of [{ ...checkout, looksRight: false }, { ...checkout, expressConfirmation: 'stale' }]) {
      const refused = await api('client', 'POST', `/me/carts/${cartId}/checkout`, invalid);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, 'express_preview_required');
    }
    const placed = await api('client', 'POST', `/me/carts/${cartId}/checkout`, checkout);
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const discard = await api('client', 'DELETE', `/express/drafts/${cartId}`);
    assert.equal(discard.status, 409);
    assert.equal(discard.body.error, 'cart_checked_out');
    assert.equal(placed.body.order.orderType, 'express');
    assert.equal(placed.body.order.totalMinor, drafted.body.quote.totalMinor);
    assert.equal(placed.body.order.expressOrder.pickupCode, undefined);
    let loaded = await loadStore(database);
    const order = loaded.orders.find(row => row.id === placed.body.order.id);
    assert.equal(order.orderType, 'express');
    assert.equal(order.supplierSubtotalMinor, principalMinor);
    assert.equal(order.expressOrder.originalSupplierId, 'supplier');
    assert.deepEqual(order.expressOrder.location, location);
    assert.match(order.expressOrder.pickupCode, /^\d{6}$/);
    assert.deepEqual(order.expressOrder.printSettings, [{ fileId: 'express_art', pages: { total: 4, range, printed: pages },
      copies: 2, colour: 'colour', paper: 'a4', paperStock: null, sides: 'two', layout: 'fit_to_paper', note,
      acceptedWarnings: ['paper_size_mismatch', 'rgb_colour'] }]);
    const line = loaded.orderLineItems.find(row => row.orderId === order.id);
    assert.deepEqual(line.expressPrint, print);
    assert.equal(line.effectiveUnitPriceMinor, 500);
    assert.equal(line.lineSubtotalMinor, principalMinor);
    await assert.rejects(database.query(`UPDATE order_line_items SET express_print = jsonb_set(express_print, '{rateMinor}', '999') WHERE id = $1`, [line.id]), /Express line print snapshot is immutable/);
    // Start acceptance through the real payment and Operations artwork handoff.
    const paid = await api('ops', 'POST', `/orders/${order.id}/payments/downpayment/confirm`, {});
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    const assigned = await api('ops', 'POST', `/orders/${order.id}/transition`, { state: 'supplier_assigned' });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    loaded = await loadStore(database);
    const acceptance = loaded.orders.find(row => row.id === order.id).shopAcceptance;
    assert.equal(acceptance.status, 'pending');
    assert.equal(Date.parse(acceptance.deadlineAt) - Date.parse(acceptance.assignedAt), 300000);
    assert.equal((await api('client', 'GET', `/orders/${order.id}`)).body.order.expressOrder.acceptBy, acceptance.deadlineAt);
  });
}

test('only the owner can discard an Express draft and release its file references', { skip }, async t => {
  const { database, api } = await setup(t);
  const input = { fileId: 'express_art', copies: 1, paper: 'a4', colourMode: 'auto', orientation: 'auto',
    sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const fileIds = [input.fileId, 'prepared_art'];
  await database.transaction(async () => {
    const store = await loadStore(database);
    const source = store.files.find(file => file.fileId === input.fileId);
    const { analysis, key } = ensureExpressPreview(store, source, input, 'documents', AT);
    Object.assign(analysis, { status: 'ready', outputFileId: 'prepared_art', completedAt: AT,
      pages: [1, 2, 3, 4].map(page => ({ page, strongColourBps: 0, printColour: 'bw' })) });
    store.files.push({ ...source, fileId: 'prepared_art', objectKey: 'client/prepared.pdf', colourAnalyses: [],
      expressRendering: { key, sourceFileId: source.fileId } });
    for (const item of store.catalogItems) item.expressPricing = { a4: { bw: 200, light: 400, full: 600 } };
    await saveStore(database, store);
  });
  const createDraft = async files => {
    const result = await api('client', 'POST', '/express/drafts', { supplierId: 'supplier',
      location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup', files });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.cartId;
  };
  const original = await createDraft([input, { ...input, copies: 3 }]);
  const replacement = await createDraft([{ ...input, copies: 2 }]);
  assert.notEqual(original, replacement);
  const readCart = async id => (await api('client', 'GET', `/me/carts/${id}`)).body.cart;
  const discard = (user, id) => api(user, 'DELETE', `/express/drafts/${id}`);
  const originalCart = await readCart(original);
  const replacementCart = await readCart(replacement);
  assert.equal(originalCart.lines.length, 2);
  assert.equal(replacementCart.lines.length, 1);
  const regular = await api('client', 'POST', '/me/carts', {});
  for (const [actor, cartId, status, error] of [
    ['other', original, 403, 'forbidden'],
    ['supplier', original, 403, 'membership_required'],
    ['client', regular.body.cart.id, 409, 'express_draft_required'],
    ['client', 'unknown_cart', 404, 'cart_not_found'],
    ['client', 'cart_%', 400, 'invalid_cart_id'],
  ]) {
    const result = await discard(actor, cartId);
    assert.equal(result.status, status);
    assert.equal(result.body.error, error);
  }
  assert.deepEqual(await readCart(original), originalCart);
  const first = await discard('client', original);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body, { cartId: original, state: 'discarded' });
  const discarded = await readCart(original);
  assert.equal(discarded.state, 'discarded');
  assert.deepEqual(discarded.lines, []);
  const retry = await discard('client', original);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, first.body);
  assert.deepEqual(await readCart(original), discarded);
  assert.equal((await discard('other', original)).status, 403);
  assert.deepEqual(await readCart(replacement), replacementCart);
  const checkout = await api('client', 'POST', `/me/carts/${original}/checkout`, {});
  assert.equal(checkout.body.error, 'cart_discarded');

  const afterGrace = '2026-10-07T00:00:00.000Z';
  async function checkFiles(reason, eligible) {
    const store = await loadStore(database);
    for (const fileId of fileIds) {
      const file = store.files.find(row => row.fileId === fileId);
      assert.equal(file.state, 'ready');
      const decision = retentionDecision(store, file, afterGrace);
      assert.equal(decision.reason, reason);
      assert.equal(decision.eligible, eligible);
    }
  }
  await checkFiles('active_cart', false);
  assert.equal((await discard('client', replacement)).status, 200);
  await checkFiles('unused', true);
  for (const fileId of fileIds) {
    // The library permits immediate owner deletion of unattached saved artwork.
    assert.equal((await api('client', 'PATCH', `/me/files/${fileId}`, { saved: true })).status, 200);
    const deleted = await api('client', 'DELETE', `/me/files/${fileId}`);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(deleted.body.file.state, 'deleted');
  }
});

const pickupDraft = {
  supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
  files: [{ fileId: 'express_art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }],
};

test('discard preserves artwork in an Express group before Prepare', { skip }, async t => {
  const { database, api } = await setup(t, { artworkCreatedAt: '2026-10-01T00:00:00Z' });
  const draft = await api('client', 'POST', '/express/drafts', pickupDraft);
  assert.equal(draft.status, 201);
  const group = await api('other', 'POST', '/express/groups', {
    location: pickupDraft.location, fulfillmentMode: 'pickup', timeLimitMinutes: 30,
  });
  assert.equal(group.status, 201);
  const path = `/express/groups/${group.body.group.id}`;
  assert.equal((await api('client', 'POST', `/express/groups/invites/${group.body.inviteToken}/join`)).status, 200);
  assert.equal((await api('client', 'PUT', `${path}/files`, { files: pickupDraft.files })).status, 200);
  assert.equal((await api('client', 'DELETE', `/express/drafts/${draft.body.cartId}`)).status, 200);

  async function checkRetention(eligible) {
    const store = await loadStore(database);
    assert.equal(store.expressGroups[0].cartId, null);
    const file = store.files.find(row => row.fileId === 'express_art');
    assert.equal(retentionDecision(store, file, AT).eligible, eligible);
    const report = await api('admin', 'GET', '/admin/files/retention');
    assert.equal(report.status, 200);
    assert.equal(report.body.byPurpose.artwork ?? 0, eligible ? 1 : 0);
  }
  const saveFile = saved => api('client', 'PATCH', '/me/files/express_art', { saved });
  async function checkProtected() {
    await checkRetention(false);
    assert.equal((await saveFile(true)).status, 200);
    const refused = await api('client', 'DELETE', '/me/files/express_art');
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'file_in_use');
    assert.equal((await saveFile(false)).status, 200);
  }
  await checkProtected();
  assert.equal((await api('other', 'POST', `${path}/close`)).status, 200);
  await checkProtected();
  assert.equal((await api('other', 'POST', `${path}/cancel`)).status, 200);
  await checkRetention(true);
  assert.equal((await saveFile(true)).status, 200);
  assert.equal((await api('client', 'DELETE', '/me/files/express_art')).body.file.state, 'deleted');
});

test('discard releases only its own voucher reservation once', { skip }, async t => {
  const { database, api } = await setup(t);
  const voucherIds = await database.transaction(async () => {
    const store = await loadStore(database);
    const issued = ['FIRST', 'SECOND'].map(code => {
      const campaign = { id: code, code, name: code, mode: 'assigned', status: 'active', valueMinor: 100,
        totalLimit: 10, perAccountLimit: 1, validityDays: 7, createdAt: AT, updatedAt: AT };
      store.voucherCampaigns.push(campaign);
      return issueVoucher(store, campaign, 'client', { id, at: AT }).voucher.id;
    });
    await saveStore(database, store);
    return issued;
  });
  for (const voucherId of voucherIds) {
    const draft = await api('client', 'POST', '/express/drafts', pickupDraft);
    assert.equal(draft.status, 201);
    const selected = await api('client', 'POST', `/me/carts/${draft.body.cartId}/voucher`, { voucherId });
    assert.equal(selected.status, 200, JSON.stringify(selected.body));
  }
  const before = await loadStore(database);
  const [target, other] = voucherIds.map(voucherId =>
    before.voucherReservations.find(row => row.voucherId === voucherId && row.status === 'reserved'));
  assert.ok(target && other);
  assert.notEqual(target.cartId, other.cartId);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await api('client', 'DELETE', `/express/drafts/${target.cartId}`)).status, 200);
    const store = await loadStore(database);
    assert.equal(store.voucherReservations.find(row => row.id === target.id).status, 'released');
    assert.deepEqual(store.voucherReservations.find(row => row.id === other.id), other);
    const releases = store.voucherLedger.filter(row => row.kind === 'released');
    assert.deepEqual(releases.map(row => row.data.reservationId), [target.id]);
  }
});

test('ordinary HTTP cart retains custom page pricing after PostgreSQL round trips', { skip }, async t => {
  const { database, api } = await setup(t);
  const created = await api('client', 'POST', '/me/carts', {});
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const cartId = created.body.cart.id;
  const match = await api('client', 'POST', '/me/matches', { cartId, subcategoryCode: 'document_printing', units: 2,
    measurement: { pages: 4 }, deadline: '2026-10-24T01:00:00.000Z', fulfillmentMode: 'delivery',
    dropoff: { lat: 7.07, lng: 125.61, label: 'House' } });
  assert.equal(match.status, 200, JSON.stringify(match.body));
  assert.ok(match.body.listings.length);
  const added = await api('client', 'POST', `/me/carts/${cartId}/lines`, { selectToken: match.body.listings[0].selectToken,
    matchRequestId: match.body.matchRequestId, quantity: 2, measurement: { pages: 4 }, artworkFileId: 'express_art', printLayout: 'fit_to_paper', optionIds: [] });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const read = await api('client', 'GET', `/me/carts/${cartId}`);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.cart.lines[0].lineSubtotalMinor, 8000); // Ordinary listing: PHP 10 per page.
  assert.deepEqual(read.body.cart.clientQuote, added.body.cart.clientQuote);
  const loaded = await loadStore(database);
  assert.equal(Object.hasOwn(loaded.carts.find(row => row.id === cartId), 'orderType'), false);
  assert.equal(Object.hasOwn(loaded.carts.find(row => row.id === cartId), 'expressLocation'), false);
  assert.equal(Object.hasOwn(loaded.cartLines.find(row => row.cartId === cartId), 'expressPrint'), false);
});

test('Express QR opening is identical on each priced map, draft, cart and checkout refusal', { skip }, async t => {
  const { api, database } = await setup(t);
  const settings = (await api('admin', 'GET', '/settings')).body;
  const changed = await api('admin', 'PATCH', '/settings', { expectedVersion: settings.version,
    reason: 'Test later opening', expressCheckout: { manualQrReviewOpens: '09:15' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const input = { acceptFirst: true, fulfillmentMode: 'pickup', location: { lat: 7.06, lng: 125.6 },
    files: [{ fileId: 'express_art', copies: 7, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] };
  const map = await api('client', 'POST', '/express/shops', input);
  const card = map.body.shops.find(s => s.supplierId === 'supplier');
  const draft = await api('client', 'POST', '/express/drafts', { ...input, supplierId: 'supplier' });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const path = `/me/carts/${draft.body.cartId}`;
  const cart = await api('client', 'GET', path);
  const refresh = await api('client', 'GET', path + '/quote');
  const refused = await api('client', 'POST', path + '/checkout', { looksRight: true, expressConfirmation: draft.body.confirmation });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'express_payment_unavailable');
  for (const view of [card.quote, card.price, draft.body.quote, cart.body.cart.clientQuote, refresh.body.quote, refused.body]) {
    assert.equal(view.qrOpensAt, '2026-10-05T01:15:00.000Z');
    assert.doesNotMatch(JSON.stringify(view), /instantMaxMinor|manualQr|reviewHours|expressCheckout/i);
  }
  assert.equal((await loadStore(database)).orders.length, 0);
  const small = await api('client', 'POST', '/express/shops', { ...input, files: [{ ...input.files[0], copies: 1 }] });
  const repriced = small.body.shops.find(s => s.supplierId === 'supplier');
  assert.ok(repriced.quote.totalMinor < card.quote.totalMinor);
  for (const view of [repriced.quote, repriced.price]) assert.equal(Object.hasOwn(view, 'qrOpensAt'), false);
});
