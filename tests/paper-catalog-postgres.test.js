import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { fixture } from './fixtures/reschedule.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { listingSnapshot } from '../src/catalog-review-state.js';
import { assertFrozenLayout, at, legacyPaperListing, paperFixture } from './fixtures/paper-prices.js';
import { PAPER_PREVIEW } from '../src/paper-eligibility.js';
import { catalogPaperCheck, supportsCatalogPaper, supportsPlanLine } from '../src/paper-catalog.js';
import { assertPaperAcceptance, canPrintPaperOrder } from '../src/paper-express.js';
import { matchShop } from '../src/order-match.js';

function catalog() {
  const store = paperFixture();
  const plans = legacyPaperListing(store, 'plans');
  const documents = legacyPaperListing(store, 'documents');
  const size = store.catalogOptionGroups.find(g => g.catalogItemId === plans.id);
  size.name = 'Format';
  const a1 = store.catalogOptions.find(o => o.optionGroupId === size.id);
  const a0 = { ...a1, id: 'wide', label: 'A0', sortOrder: 1 };
  store.catalogOptions.push(a0);
  const groups = store.catalogOptionGroups.filter(g => g.catalogItemId === documents.id);
  const docIds = groups.map(g => store.catalogOptions.find(o => o.optionGroupId === g.id).id);
  return { store, plans, documents, a1, a0, docIds };
}

test('regular plans include the full 24, 36 and 42 inch bed and reject wider requests', () => {
  const { store, plans } = catalog();
  store[PAPER_PREVIEW] = true;
  for (const width of [24, 36, 42]) {
    store.paperPreferences.supplier = { printerWidthInches: width };
    const fits = size => catalogPaperCheck(store, plans, { structuredSpec: { size } }).supported;
    assert.ok(fits(width === 24 ? '24x36' : width === 36 ? '36x42' : '42x48'));
    const supports = widthMm => supportsCatalogPaper(store, 'supplier', { productType: 'plans', widthMm });
    assert.ok(supports(width * 25.4));
    assert.ok(!supports(width * 25.4 + 0.001));
  }
});

test('regular paper matching checks governed options, dimensions and layout without requiring Express rates', () => {
  const { store, plans, documents, a0, a1, docIds } = catalog();
  store[PAPER_PREVIEW] = true;
  delete plans.expressPricing;
  store.paperPreferences.supplier = { printerWidthInches: 24, trueScale: false, twoSided: false,
    sizes: { documents: { a4: false }, plans: { '20x30': false } } };
  const supports = (item, input) => catalogPaperCheck(store, item, input).supported;
  assert.ok(supports(plans, { optionIds: [a1.id] }));
  assert.ok(!supports(plans, { optionIds: [a0.id] }));
  assert.ok(!supports(plans, { optionIds: [a0.id], structuredSpec: { paper: 'A1' } }));
  for (const size of ['A0', '30 × 40 in', '30 by 40', '40x30', '36x42', '20x30', '800 x 1100 mm']) {
    assert.ok(!supports(plans, { structuredSpec: { size } }), size);
  }
  assert.ok(supports(plans, { structuredSpec: { size: '24x36' } }));
  assert.ok(!supports(plans, { widthFeet: 2.5 }));
  assert.ok(!supports(plans, { structuredSpec: { widthFeet: 1 }, measurement: { width: 30000, unit: 'in' } }));
  assert.ok(!supports(plans, { printLayout: 'actual_size_original_position' }));
  assert.ok(!supports(plans, { structuredSpec: { layout: 'actual_size_centered' } }));
  assert.ok(!supports(documents, { optionIds: docIds, structuredSpec: { paper: 'long' } }));
  assert.ok(!supports(documents, { structuredSpec: { paper: 'long', sides: 'duplex' } }));
  assert.ok(supports(documents, { structuredSpec: { paper: 'long' } }));
  a0.label = '30 by 40';
  assert.ok(!supports(plans, { optionIds: [a0.id] }));
  a0.label = 'Wide';
  assert.ok(supports(plans, { optionIds: [a0.id] }));
  a0.specBinding = { fieldCode: 'paper_size', value: 'A0' };
  assert.ok(!supports(plans, { optionIds: [a0.id] }));
  const flyers = store.catalogItems.find(i => i.subcategoryCode === 'flyers');
  assert.equal(catalogPaperCheck(store, flyers, { structuredSpec: { size: 'A0' } }), null);
  assert.doesNotThrow(() => matchShop(store, { subcategoryCode: 'flyers', now: at, ranking: ['quality','speed','cost','distance'] }));
  delete store[PAPER_PREVIEW];
  assert.equal(catalogPaperCheck(store, plans, { paperPreview: true, optionIds: [a0.id] }), null);
});

test('regular trial catalogue checks matching, quote, edits, checkout and stored assignment without changing released orders',
  { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE');
    const { store, plans, documents, a1, a0, docIds } = catalog();
    store.paperPreferences.supplier = { version: 1, services: { documents: false }, printerWidthInches: 24 };
    for (const fileId of ['proof', 'ordinary-proof']) store.files.push({
      fileId, ownerId: 'client', purpose: 'payment_proof', state: 'ready',
      objectKey: 'private/' + fileId + '.pdf', originalFilename: fileId + '.pdf', size: 100, createdAt: at, references: [],
      declaredContentType: 'application/pdf', detectedContentType: 'application/pdf' });
    await db.transaction(() => saveStore(db, store));
    await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true),('supplier',true)");
    const api = await apiForTest(t, domainClockEnv(at));
    const trial = { headers: { 'X-GRIDGO-Paper-Preview': '1' } };
    const call = async (path, body, status = 200, options = trial, method = body ? 'POST' : 'GET') => {
      const response = await api('client', method, path, body, options);
      assert.equal(response.status, status, path + ' ' + JSON.stringify(response.body));
      return response.body;
    };
    const prefs = async patch => {
      const path = '/me/paper-prices';
      const { version } = (await api('supplier', 'GET', path)).body.paperPrices;
      const response = await api('supplier', 'PATCH', path, { expectedVersion: version, ...patch });
      assert.equal(response.status, 200, JSON.stringify(response.body));
    };
    const match = { subcategoryCode: plans.subcategoryCode, structuredSpec: { size: 'A0' },
      ranking: ['quality', 'speed', 'cost', 'distance'] };
    assert.equal((await call('/me/matches', match, 404)).error, 'match_not_found');
    assert.equal((await call('/me/matches/next', { ...match, excludedSupplierIds: ['replacement'] }, 404)).error, 'match_not_found');
    await call('/me/matches', { ...match, paperPreview: true }, 200, {});
    const line = { catalogItemId: plans.id, optionIds: [a0.id], quantity: 1, artworkFileId: 'plan', printLayout: 'fit_to_paper' };
    const doc = { catalogItemId: documents.id, optionIds: docIds, quantity: 1, measurement: { pages: 3 } };
    assert.equal((await call('/me/catalog-quotes', doc, 409)).error, 'paper_unavailable');
    assert.equal((await api('other', 'POST', '/me/catalog-quotes', doc, trial)).status, 404);
    await call('/me/catalog-quotes', doc, 200, {});
    const original = await call('/me/catalog-quotes', line, 200, {});
    assert.equal((await call('/me/catalog-quotes', line, 409)).error, 'paper_unavailable');
    const delivery = { fulfillmentMode: 'delivery', defaultDropoff: { lat: 7.07, lng: 125.61, label: 'Gate' } };
    const { cart } = await call('/me/carts', delivery, 201);
    const path = '/me/carts/' + cart.id;
    assert.equal((await call(path + '/lines', line, 409)).error, 'paper_unavailable');
    const added = await call(path + '/lines', { ...line, optionIds: [a1.id] }, 201);
    const change = status => call(path + '/lines/' + added.cart.lines[0].id, { optionIds: [a0.id] }, status, trial, 'PATCH');
    assert.equal((await change(409)).error, 'paper_unavailable');
    await prefs({ printerWidthInches: 36 });
    assert.deepEqual(await call('/me/catalog-quotes', line), original);
    await change(200);
    const priced = (await call(path + '/quote')).quote;
    assert.equal(priced.status, 'priced');
    await prefs({ printerWidthInches: 24 });
    const stale = (await call(path + '/quote')).quote;
    assert.equal(stale.status, 'incomplete');
    assert.equal(stale.totalMinor, null);
    assert.equal(stale.reasons[0].code, 'paper_unavailable');
    assert.equal((await call(path)).cart.lines[0].unavailable.code, 'paper_unavailable');
    const payment = { payment: { method: 'qr_manual', proofFileId: 'proof', reference: 'PAPER-CATALOG' } };
    assert.equal((await call(path + '/checkout', payment, 409)).error, 'paper_unavailable');
    assert.equal((await loadStore(db)).orders.length, 0);
    await prefs({ printerWidthInches: 36 });
    const { order } = await call(path + '/checkout', payment, 201);
    assert.equal(order.totalMinor, priced.totalMinor);
    await prefs({ services: { plans: false } });
    const saved = await loadStore(db);
    const placed = saved.orders.find(o => o.id === order.id);
    assert.equal(placed.catalogPaper[0].paper, 'a0');
    assert.equal((await call('/orders/' + order.id, null, 200, {})).order.catalogPaper, undefined);
    assert.throws(() => assertPaperAcceptance(saved, placed, at), { code: 'paper_unavailable' });
    assert.equal(canPrintPaperOrder(saved, { ...placed, catalogPaper: undefined }, 'supplier', at), true);
    saved.paperPreferences.replacement = { printerWidthInches: 24 };
    assert.equal(canPrintPaperOrder(saved, placed, 'replacement', at), false);
    saved.paperPreferences.replacement.printerWidthInches = 36;
    assert.equal(canPrintPaperOrder(saved, placed, 'replacement', at), false, 'no Plans service');
    assert.equal(placed.totalMinor, priced.totalMinor);

    const ordinary = (await call('/me/carts', delivery, 201, {})).cart;
    const released = '/me/carts/' + ordinary.id;
    await call(released + '/lines', { ...line, paperPreview: true }, 201, {});
    const purchase = await call(released + '/checkout', {
      payment: { method: 'qr_manual', proofFileId: 'ordinary-proof', reference: 'ORDINARY-CATALOG' },
    }, 201, {});
    assert.equal(purchase.order.totalMinor, priced.totalMinor);
    assert.equal((await loadStore(db)).orders.find(o => o.id === purchase.order.id).catalogPaper, undefined);
  });

test('regular Plans retain fitted and actual layout choices when selecting a new printer', () => {
  const { store, plans, a1 } = catalog();
  store[PAPER_PREVIEW] = true;
  plans.express = false;
  const check = input => catalogPaperCheck(store, plans, { optionIds: [a1.id], ...input });
  plans.printLayouts = ['actual_size_centered'];
  const actual = check({ printLayout: 'actual_size_centered' });
  assert.equal(actual.supported, true);
  assert.equal(check({ printLayout: 'fit_to_paper' }).supported, false);
  assert.equal(check({ structuredSpec: { trueScale: false } }).supported, false);
  assert.equal(check({ structuredSpec: { trueScale: true }, printLayout: 'fit_to_paper' }).supported, false);
  const accepts = ({ facts }) => canPrintPaperOrder(store, { supplierId: 'other', catalogPaper: facts }, 'supplier', at);
  assert.equal(accepts(actual), true);
  plans.printLayouts = ['fit_to_paper'];
  const fitted = check({ printLayout: 'fit_to_paper' });
  assert.equal(fitted.supported, true);
  assert.equal(accepts(fitted), true);
  assert.equal(accepts(actual), false);
  assert.equal(check({ structuredSpec: { trueScale: true } }).supported, false);
  plans.printLayouts = ['actual_size_original_position'];
  assert.equal(accepts(fitted), false);
  assert.equal(accepts(actual), false);
  assert.equal(check({ structuredSpec: { trueScale: true } }).supported, true);
  plans.printLayouts = [];
  assert.equal(check({}).supported, true);
});

test('regular Plans acceptance uses approved placement on the selected listing and retains scale-only legacy facts', () => {
  const { store, plans, a1 } = catalog();
  store[PAPER_PREVIEW] = true;
  plans.printLayouts = ['actual_size_centered', 'actual_size_original_position'];
  const { facts } = catalogPaperCheck(store, plans, { optionIds: [a1.id], printLayout: 'actual_size_centered' });
  const order = { supplierId: 'supplier', catalogPaper: facts };
  plans.approvedSnapshot = listingSnapshot(store, plans);
  plans.reviewStatus = 'pending';
  plans.printLayouts = ['actual_size_original_position'];
  assertPaperAcceptance(store, order, at);
  plans.approvedSnapshot = null;
  plans.reviewStatus = 'approved';
  assert.throws(() => assertPaperAcceptance(store, order, at), { code: 'paper_unavailable' });
  const legacy = { supplierId: 'supplier', catalogPaper: [{ productType: 'plans', trueScale: true }] };
  assertPaperAcceptance(store, legacy, at);
  plans.printLayouts = ['fit_to_paper'];
  assert.throws(() => assertPaperAcceptance(store, legacy, at), { code: 'paper_unavailable' });
  plans.printLayouts = [];
  assertPaperAcceptance(store, legacy, at);
});

for (const recipient of ['supplier', 'replacement', 'released']) {
  test('regular Plans acceptance after layout change for ' + recipient,
    { skip: !process.env.DATABASE_URL }, async t => {
      const db = createDatabase(process.env);
      t.after(() => db.close());
      await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
      const store = fixture(), order = store.orders[0];
      store.taxonomy = defaultTaxonomy();
      for (const service of store.supplierServices) service.categoryCode = 'specialized_prototyping';
      for (const item of store.catalogItems) {
        item.subcategoryCode = 'blueprint_cad_plotting';
        item.printLayouts = ['actual_size_centered'];
      }
      if (recipient !== 'released') order.catalogPaper = [{ productType: 'plans', paper: 'a1',
        trueScale: true, layout: 'actual_size_centered', sourceLineId: 'line', sourceSupplierId: 'supplier', sourceCatalogItemId: 'item_supplier' }];
      // A second, unrelated listing still offers the exact placement.
      // It cannot excuse the selected listing losing that capability.
      for (const item of [...store.catalogItems]) {
        const id = item.id + '_unrelated';
        store.catalogItems.push({ ...item, id, name: 'Other format' });
        const photo = store.catalogItemPhotos.find(row => row.catalogItemId === item.id);
        const file = store.files.find(row => row.fileId === photo.fileId);
        const fileId = file.fileId + '_unrelated';
        store.files.push({ ...file, fileId, objectKey: 'private/' + fileId });
        store.catalogItemPhotos.push({ ...photo, fileId, catalogItemId: id });
      }
      order.state = 'approved_for_matching';
      store.orderLineItems[0].printLayout = { version: 1, code: 'actual_size_centered' };
      order.timeline = [{ state: order.state, at, by: 'ops' }];
      order.readyBy = '2030-10-10T00:00:00.000Z';
      order.promiseBy = '2030-10-10T01:00:00.000Z';
      store.orderJobs[0].state = 'approved_for_production';
      await db.transaction(() => saveStore(db, store));
      const api = await apiForTest(t, domainClockEnv(at));
      const assign = () => api('ops', 'POST', '/orders/order/transition', { state: 'supplier_assigned' });
      const layouts = (shop, values) => db.query('UPDATE supplier_catalog_items SET print_layouts=$1 WHERE id=$2',
        [values, 'item_' + shop]);
      await layouts('supplier', ['fit_to_paper']);
      if (recipient !== 'released') {
        const blocked = await assign();
        assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
        assert.equal(blocked.body.error, 'paper_unavailable');
        assert.equal(blocked.body.message, 'paper_unavailable');
        assert.equal((await loadStore(db)).orders[0].state, 'approved_for_matching');
        await layouts('supplier', ['actual_size_centered']);
      }
      const assigned = await assign();
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      if (recipient === 'replacement') {
        const cancel = await api('supplier', 'POST', '/orders/order/decline', { reason: 'Printer unavailable' });
        assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
        const { recovery } = (await api('client', 'GET', '/orders/order/shop-recovery')).body;
        const move = await api('client', 'POST', '/orders/order/shop-recovery/accept', { recoveryId: recovery.id });
        assert.equal(move.status, 200, JSON.stringify(move.body));
      }
      const shop = recipient === 'replacement' ? 'replacement' : 'supplier';
      const transition = state => api(shop, 'POST', '/orders/order/transition', { state });
      await layouts(shop, ['fit_to_paper']);
      if (recipient !== 'released') {
        for (const state of ['payment_authorized', 'supplier_accepted']) {
          const blocked = await transition(state);
          assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
          assert.equal(blocked.body.error, 'paper_unavailable');
          assert.equal(blocked.body.message, 'paper_unavailable');
        }
        const saved = await loadStore(db);
        assert.equal(saved.orders[0].shopAcceptance.status, 'pending');
        assert.equal(saved.orders[0].supplierId, shop);
        assert.equal(saved.orders[0].totalMinor, order.totalMinor);
        assert.ok(!saved.notifications.some(n => n.type === 'shop_job_may_start'));
        await assertFrozenLayout(db, order.id);
        await layouts(shop, ['actual_size_centered']);
      }
      const accepted = await transition('payment_authorized');
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.equal((await loadStore(db)).orders[0].totalMinor, order.totalMinor);
    });
}

test('a deadline rematch checks the chosen line even when a sibling and the earlier recovery support the layout', () => {
  const { store, plans } = catalog();
  const layout = 'actual_size_original_position';
  plans.printLayouts = [layout];
  const selection = { lineId: 'first', catalogItemId: plans.id };
  const offer = { supplierId: 'supplier', selections: [selection, { lineId: 'second', catalogItemId: 'changed' }] };
  const order = { supplierId: 'supplier',
    catalogPaper: [{ productType: 'plans', paper: 'a1', layout, sourceLineId: 'second', sourceSupplierId: 'prior' }],
    shopRecovery: { status: 'accepted', proposal: { supplierId: 'supplier', selections: [{ ...selection, lineId: 'second' }] } },
    rescheduleRequest: { resolution: 'rematched', offer } };
  assert.throws(() => assertPaperAcceptance(store, order, at), { code: 'paper_unavailable' });
  offer.selections[1].catalogItemId = plans.id;
  assertPaperAcceptance(store, order, at);
  offer.selections = [selection];
  assert.throws(() => assertPaperAcceptance(store, order, at), { code: 'paper_unavailable' });
});

test('mixed rematches bind older preview placements using immutable lines', () => {
  const { store, plans, documents } = catalog();
  plans.printLayouts = ['actual_size_centered'];
  const selected = { ...plans, id: 'another_plan', printLayouts: ['fit_to_paper'] };
  store.catalogItems.push(selected);
  const line = { orderId: 'order', id: 'first', printLayout: { code: 'actual_size_centered', version: 1 } };
  store.orderLineItems.push(line, { orderId: 'order', id: 'second' });
  const order = { id: 'order', supplierId: 'supplier',
    catalogPaper: [{ productType: 'plans', paper: 'a1', layout: 'actual_size_centered' }],
    rescheduleRequest: { resolution: 'rematched', offer: { supplierId: 'supplier', selections: [
      { lineId: line.id, catalogItemId: selected.id }, { lineId: 'second', catalogItemId: documents.id },
    ] } } };
  assert.throws(() => assertPaperAcceptance(store, order, at), { code: 'paper_unavailable' });
  order.rescheduleRequest.offer.selections[0].catalogItemId = plans.id;
  assertPaperAcceptance(store, order, at);
  line.expressPrint = { dated: true, paperPreview: true, productType: 'plans' };
  order.catalogPaper[0].dated = true;
  assert.equal(supportsPlanLine(order, line, selected), false);
  assert.equal(supportsPlanLine(order, line, plans), true);
  assert.equal(supportsPlanLine({ ...order, catalogPaper: undefined }, line, selected), true);
});
