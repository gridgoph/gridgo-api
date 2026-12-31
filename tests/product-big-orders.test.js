import assert from 'node:assert/strict';
import test from 'node:test';
import { actors, audit, AT, fixture, id } from './fixtures/reschedule.js';
import { defaultAddProductsServices, defaultCategoryAddProducts } from '../src/add-products.js';
import { routeBigOrders } from '../src/big-orders.js';
import { publicOrderFor } from '../src/operational-model.js';
import { prepareFlowLinks, routeOrderFlow } from '../src/order-flow.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { PAPER_PREVIEW } from '../src/paper-eligibility.js';
import { productForm } from '../src/preview-product-pricing.js';
import { routePreviewProducts } from '../src/preview-products.js';
import { loadQuoteRequestRows, quoteRequestRows } from '../src/quote-request-store.js';
import { routeQuoteRequests } from '../src/quote-requests.js';
import { defaultAcceptedFileFormats } from '../src/reference-data.js';
import { defaultTaxonomy } from '../src/taxonomy.js';

const requests = '/me/order-flow/requests';
const readyAt = '2026-10-14T06:00:00.000Z';
const base = { description: 'Made in the shop', photoFileIds: ['photo_supplier'], formatCodes: ['pdf', 'canva_link'],
  productionTime: { mode: 'days', minDays: 2, maxDays: 3 }, prep: 'Include bleed' };
const option = (name, extraMinor = 0, active = true) => ({ id: name.toLowerCase().replaceAll(' ', '_'), name, extraMinor, active });
const forms = {
  shirt: { ...base, name: 'Team shirts', subcategoryCode: 'custom_apparel', supplierServiceId: 'svc_shirts',
    pricing: { mode: 'each', tiers: [{ minQty: 1, priceMinor: 25000 }, { minQty: 50, priceMinor: 20000 }] },
    rush: { productionTime: { mode: 'same_day', hours: 6 }, feeMinor: 30000 },
    groups: [{ name: 'Size', kind: 'spec', options: [option('Large'), option('2XL', 1500)] },
      { name: 'Colour', kind: 'spec', options: [option('White'), option('Navy', 500), option('Red', 0, false)] },
      { name: 'Extras', kind: 'addon', options: [option('Back print', 4000)] }] },
  sticker: { ...base, name: 'Square stickers', subcategoryCode: 'stickers_packaging_labels', supplierServiceId: 'svc_stickers',
    pricing: { mode: 'pack', packQty: 50, priceMinor: 16000 },
    groups: [{ name: 'Cut', kind: 'spec', options: [option('Square'), option('Round', 500)] }] },
  flyer: { ...base, name: 'Quick flyers', subcategoryCode: 'flyers', supplierServiceId: 'service_supplier',
    pricing: { mode: 'table', cells: [{ id: 'a6', size: 'A6', material: 'Matte', priceMinor: 200 }, { id: 'a5', size: 'A5', material: 'Glossy', priceMinor: 300 }] },
    groups: [{ name: 'Sides', kind: 'spec', options: [option('One side'), option('Two sides', 100)] }] },
  ask: { ...base, name: 'Odd shirts', subcategoryCode: 'custom_apparel', supplierServiceId: 'svc_shirts', pricing: { mode: 'ask' },
    groups: [{ name: 'Size', kind: 'spec', options: [option('Large')] }] },
};

/** The approved shop products, with every category service left closed. */
function trial() {
  const store = fixture();
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], taxonomy: defaultTaxonomy(),
    acceptedFileFormats: defaultAcceptedFileFormats(), addProductsServices: defaultAddProductsServices().map(s => ({ ...s, status: 'soon' })) });
  store.files.push({ fileId: 'proof', ownerId: 'client', purpose: 'payment_proof', state: 'ready', objectKey: 'private/proof',
    detectedContentType: 'image/png', originalFilename: 'proof.png', size: 100, createdAt: AT, references: [] });
  const category = code => store.taxonomy.subcategories.find(s => s.code === code).categoryCode;
  for (const row of store.taxonomy.categories) Object.assign(row, defaultCategoryAddProducts()[row.code]);
  Object.assign(store.settings, { hubPickupEnabled: true, designPreview: { enabled: true }, bigOrders: { enabled: false },
    newOrderFlow: { enabled: false }, oneOrderFlow: { enabled: false } });
  for (const [key, code] of [['svc_shirts', 'custom_apparel'], ['svc_stickers', 'stickers_packaging_labels']]) {
    store.supplierServices.push({ ...store.supplierServices[0], id: key, categoryCode: category(code) });
    for (const formatCode of ['pdf', 'canva_link']) store.supplierServiceFileFormats.push({ supplierServiceId: key, formatCode });
  }
  for (const [fileId, ownerId] of [['art', 'client'], ['art2', 'client'], ['foreign', 'other']]) {
    store.files.push({ fileId, ownerId, purpose: 'artwork', state: 'ready', objectKey: 'private/' + fileId, detectedContentType: 'application/pdf',
      originalFilename: fileId + '.pdf', size: 100, createdAt: AT, detected: { pageCount: 1 }, artworkCheck: { status: 'passed' }, references: [] });
  }
  const products = Object.fromEntries(Object.entries(forms).map(([key, form]) => [key, { id: 'prod_' + key, supplierId: 'supplier',
    version: 3, paused: false, approved: productForm({ ...form, categoryCode: category(form.subcategoryCode) }, true) }]));
  const roster = new Set(['client', 'ops']), limits = [];
  const database = { async query(sql, values) {
    if (sql.includes('SELECT s.settings')) return { rows: roster.has(values[0]) ? [{ policy: store.settings.designPreview }] : [] };
    if (sql.includes('SELECT DISTINCT a.user_id')) return { rows: [{ user_id: 'ops' }] };
    if (sql.includes('FROM preview_big_order_limits')) return { rows: limits };
    if (sql.includes('keyHash')) return { rows: store.quoteRequests.filter(q => q.clientId === values[0] && q.askIntent?.keyHash === values[1]) };
    if (sql.includes('FROM quote_requests')) return { rows: values[0].filter(() => values[1]).map(id => ({ id })) };
    if (sql.includes('approved_version=$3')) {
      const rows = Object.values(products).filter(row => row.id === values[0] && row.supplierId === values[1] && row.version === values[2] && !row.paused);
      return { rows: rows.map(row => ({ code: row.approved.subcategoryCode })), rowCount: rows.length };
    }
    if (sql.includes('FROM preview_products')) return { rows: Object.values(products)
      .filter(row => row.id === values[0] && !row.paused).map(({ paused, ...row }) => structuredClone(row)) };
    assert.fail(sql);
  } };
  const call = async (actor, path, body, key = id('key'), req = { method: body ? 'POST' : 'GET', headers: {} }) => {
    req.headers['idempotency-key'] = key;
    const ctx = { database, store, user: actors[actor], id, audit, now: () => AT, url: new URL(path, 'http://api.test'),
      req, readBody: async () => structuredClone(body),
      presign: async key => ({ url: 'https://files.example.invalid/' + key }) };
    return (await routeBigOrders(ctx) || await routeOrderFlow(ctx) || await routePreviewProducts(ctx)
      || await routeQuoteRequests(ctx) || await routeOrderMatch(ctx)).body;
  };
  const offer = async (dealId, change = {}) => {
    if (!store.orderFlowRequests.find(r => r.id === dealId).bigOrder.assignedAdminId) await call('ops', '/ops/big-orders/' + dealId + '/assign', {});
    return call('ops', '/ops/order-flow/requests/' + dealId + '/reply', { expectedVersion: store.orderFlowRequests.find(r => r.id === dealId).version,
      action: 'offer', readyAt, supplierId: 'supplier', addressId: null, fileChecked: true, shopConfirmed: true, ...change });
  };
  const accept = ({ deal }) => call('client', requests + '/' + deal.id + '/reply',
    { expectedVersion: deal.version, action: 'accept', offerId: deal.events.at(-1).id });
  const pay = ({ deal }, method = 'qr') => call('client', requests + '/' + deal.id + '/checkout', { expectedVersion: deal.version, payment: { method } });
  /** Operations records the chosen shop's price and publishes it. */
  const publish = async (requestId, priceMinor = 900000) => {
    const path = '/ops/quote-requests/' + requestId;
    const { reply } = await call('ops', path + '/replies', { supplierId: 'supplier', priceMinor,
      productionTime: { mode: 'days', minDays: 2, maxDays: 3 } });
    return (await call('ops', path + '/publish', { replyIds: [reply.id] })).quoteRequest;
  };
  const ask = async (quantity, change = {}) => (await call('client', '/preview/products/prod_ask/request', { expectedVersion: 3, quantity, optionIds: ['large'],
    use: 'Team event', placement: 'indoor', size: 'Large', referenceFileIds: ['art'], fulfillmentMode: 'pickup', ...change })).quoteRequest;
  const quoted = async quantity => {
    const { id: requestId } = await ask(quantity);
    await publish(requestId);
    return call('client', '/me/quote-requests/' + requestId + '/accept', { option: 'A' });
  };
  const buy = (cart, payment = {}) => call('client', '/me/carts/' + cart.id + '/checkout',
    { payment: { method: 'qr_manual', proofFileId: 'proof', reference: 'ASK-001', ...payment } });
  return { store, products, roster, limits, call, offer, accept, pay, ask, publish, quoted, buy };
}
const send = (product, change = {}) => ({ target: 'admin', product, fileIds: ['art'], need: 'For our event', date: '2026-10-14', ...change });
const shirt = { productId: 'prod_shirt', expectedVersion: 3, quantity: 50, optionIds: ['2xl', 'navy', 'back_print'] };
const sticker = { productId: 'prod_sticker', expectedVersion: 3, quantity: 20, optionIds: ['square'] };
const flyer = { productId: 'prod_flyer', expectedVersion: 3, quantity: 1000, optionIds: ['one_side'], cellId: 'a6' };

test('shirts, packs of stickers and flyers go to Admin at the limit and are ordered exactly as chosen', async () => {
  for (const [product, pieces, serviceId, shopMinor, expected] of [
    [{ ...shirt, rush: true }, 50, 'ap_shirts', 50 * 26000 + 30000, { mode: 'each', quantity: 50, rush: true, choices: ['2XL', 'Navy', 'Back print'] }],
    [sticker, 1000, 'ap_stickers', 20 * 16000, { mode: 'pack', quantity: 20, packQty: 50, choices: ['Square'] }],
    [flyer, 1000, 'ap_flyers', 1000 * 200, { mode: 'table', quantity: 1000, size: 'A6', material: 'Matte', choices: ['One side'] }],
  ]) {
    const { store, call, offer, accept, pay } = trial();
    const step = product.quantity - 1;
    await assert.rejects(call('client', requests, send({ ...product, quantity: step })), { code: 'order_flow_target_changed' });
    assert.equal(store.orderFlowRequests.length, 0);

    const sent = await call('client', requests, send(product, { specialInstructions: 'Fold separately' }));
    const { deal } = sent;
    const check = selection => {
      const { choices, ...rest } = expected;
      for (const [key, value] of Object.entries(rest)) assert.equal(selection[key], value, key);
      assert.deepEqual(selection.choices.map(c => c.name), choices);
      assert.equal(selection.version, 3);
      assert.equal(selection.productId, product.productId);
    };
    check(deal.productSelection);
    assert.deepEqual(deal.bigOrderDecision.triggers.map(t => [t.serviceId, t.orderedQuantity]), [[serviceId, pieces]]);
    assert.equal(store.orders.length + store.catalogItems.filter(i => i.quoteRequestId).length + store.quoteRequests.length, 0);
    assert.deepEqual(store.notifications.map(n => n.userId), ['ops']);
    const { bigOrder } = await call('ops', '/ops/big-orders/' + deal.id);
    check(bigOrder.request.productSelection);
    assert.equal(bigOrder.request.quantity, pieces);
    assert.equal(bigOrder.supplier.id, 'supplier');
    const detail = await call('ops', '/ops/order-flow/requests/' + deal.id);
    assert.equal(detail.request.product.supplierId, 'supplier');
    assert.ok(detail.request.job.files[0].file.downloadUrl);

    // Nothing is agreed until staff send an offer and the client accepts it.
    await assert.rejects(pay(sent), { code: 'agreement_required' });
    const offered = await offer(deal.id);
    await assert.rejects(pay(offered), { code: 'agreement_required' });
    const agreed = await accept(offered);
    assert.deepEqual(agreed.deal.payment.methods, ['qr']);
    assert.doesNotMatch(JSON.stringify([sent, offered, agreed, bigOrder]), /priceMinor|shopPayMinor|extraMinor/);
    await assert.rejects(pay(agreed, 'cash'), { code: 'payment_method_not_allowed' });
    const { orderId } = await pay(agreed);

    const order = store.orders.find(o => o.id === orderId);
    assert.equal(order.supplierSubtotalMinor, shopMinor);
    assert.equal(order.totalMinor, agreed.deal.payment.totalMinor);
    assert.equal(order.supplierId, 'supplier');
    assert.equal(order.promiseBy, readyAt);
    assert.equal(order.state, 'awaiting_initial_payment');
    assert.deepEqual(order.bigOrderDecision, deal.bigOrderDecision);
    assert.equal(order.bigOrder.requestId, deal.id);
    for (const actor of ['client', 'ops', 'supplier']) {
      const [line] = publicOrderFor({ ...order, fileCheck: { status: 'passed' } }, actors[actor], store, { previewStaff: true }).productionItems;
      check(line.productSelection);
      assert.equal(line.specialInstructions, 'Fold separately');
    }
    const line = store.orderLineItems.find(l => l.orderId === orderId);
    assert.equal(line.artworkFileId, 'art');
    // The private listing and its closed request are kept once, for this client only.
    const item = store.catalogItems.find(i => i.id === line.sourceCatalogItemId);
    assert.equal(item.quoteClientId, 'client');
    assert.equal(store.catalogItemFileFormats.filter(f => f.catalogItemId === item.id).length, 2);
    assert.deepEqual(store.quoteRequests.map(q => [q.id, q.status, q.orderId]), [[item.quoteRequestId, 'ordered', orderId]]);
  }
});

test('a staff price replaces only the unit rate, and options and rush stay on top', async () => {
  const { store, call, offer, accept, pay } = trial();
  const { deal } = await call('client', requests, send({ ...shirt, rush: true }));
  await assert.rejects(offer(deal.id, { supplierId: 'replacement' }), { code: 'shop_ineligible' });
  await assert.rejects(offer(deal.id, { shopConfirmed: false }), { code: 'shop_confirmation_required' });
  await assert.rejects(offer(deal.id, { unitMinor: 0 }), { code: 'invalid_shop_price' });
  const { orderId } = await pay(await accept(await offer(deal.id, { unitMinor: 18000 })));
  assert.equal(store.orders.find(o => o.id === orderId).supplierSubtotalMinor, 50 * (18000 + 1500 + 500 + 4000) + 30000);
});

test('repeating a submission resumes it, and a different choice is a different request', async () => {
  const { store, call } = trial();
  const first = await call('client', requests, send(shirt), 'one');
  assert.deepEqual(await call('client', requests, send(shirt), 'one'), first);
  await assert.rejects(call('client', requests, send(shirt, { date: '2026-10-20' }), 'one'), { code: 'idempotency_key_conflict' });
  const again = await call('client', requests, send({ ...shirt, optionIds: ['back_print', '2xl', 'navy'], rush: false }, { date: '2026-10-20' }), 'two');
  assert.equal(again.deal.id, first.deal.id);
  assert.equal(again.deal.date, '2026-10-14');
  assert.equal(store.orderFlowRequests.length, 1);
  const seen = new Set([first.deal.id]);
  for (const [product, change] of [[{ ...shirt, optionIds: ['large', 'navy', 'back_print'] }], [{ ...shirt, rush: true }],
    [{ ...shirt, quantity: 51 }], [shirt, { fileIds: ['art2'] }]]) {
    seen.add((await call('client', requests, send(product, change))).deal.id);
  }
  assert.equal(seen.size, 5);
});

test('changed instructions or a changed need are their own request, as for a category job', async () => {
  const { store, call } = trial();
  const resend = async change => (await call('client', requests, send(shirt, change))).deal.id;
  const first = await resend({ specialInstructions: 'Fold separately' });
  // The same words, spaced or cased differently in the need, and another date are the same job.
  assert.equal(await resend({ specialInstructions: ' Fold separately ', need: ' for  OUR event ', date: '2026-10-20' }), first);
  const ids = new Set([first]);
  for (const change of [{ specialInstructions: 'Pack by tens' }, {}, { specialInstructions: 'Fold separately', need: 'For our reunion' }]) {
    const next = await resend(change);
    ids.add(next);
    assert.equal(await resend(change), next);
  }
  assert.equal(ids.size, 4);
  const saved = store.orderFlowRequests.map(r => [r.need, r.input.specialInstructions ?? '', r.job.specialInstructions ?? '']);
  assert.deepEqual(saved, [['For our event', 'Fold separately', 'Fold separately'], ['For our event', 'Pack by tens', 'Pack by tens'],
    ['For our event', '', ''], ['For our reunion', 'Fold separately', 'Fold separately']]);
  await assert.rejects(call('client', requests, send(shirt, { need: '' })), { code: 'need_required' });
  assert.equal(store.orderFlowRequests.length, 4);
});

test('active product requests stay separate and at shop prices while market prices are on', async () => {
  const { store, call, offer, accept, pay } = trial();
  // As the server leaves the store for an enrolled client. The database stub
  // refuses any market read, so a product request never asks for one.
  store[PAPER_PREVIEW] = true;
  store.marketPolicies = [{ enabled: true, version: 1, shops: new Set(['supplier']), rates: { a4: { bw: 500, light: 1000, full: 1000 } } }];
  const chosen = [[{ ...shirt, rush: true }, 50, 50 * 26000 + 30000], [sticker, 1000, 20 * 16000], [flyer, 1000, 1000 * 200]];
  const deals = [];
  for (const [product] of chosen) deals.push(await call('client', requests, send(product)));
  assert.equal(new Set(deals.map(({ deal }) => deal.id)).size, 3);
  const rows = structuredClone(store.orderFlowRequests);

  // The queue's display ID is not a service, even with the same file and count.
  await assert.rejects(call('client', requests, { target: 'admin', serviceId: 'product_prod_flyer', quantity: 1000, specs: {},
    fileIds: ['art'], need: 'For our event', date: '2026-10-14' }), { code: 'service_unavailable' });
  for (const [index, [product]] of chosen.entries()) {
    assert.equal((await call('client', requests, send(product))).deal.id, deals[index].deal.id);
  }
  // A resumed request records only the new retry key.
  const terms = ({ writes, ...row }) => row;
  assert.deepEqual(store.orderFlowRequests.map(terms), rows.map(terms));

  // Finish in another order than they were sent.
  for (const index of [2, 0, 1]) {
    const [product, pieces, shopMinor] = chosen[index];
    const agreed = await accept(await offer(deals[index].deal.id));
    const row = store.orderFlowRequests.find(r => r.id === deals[index].deal.id);
    assert.deepEqual([row.units, row.product, row.input], [pieces, rows[index].product, rows[index].input]);
    for (const key of ['marketRates', 'paperPreview']) assert.equal(row[key], undefined);
    assert.equal(agreed.deal.priceSource, undefined);
    const { orderId } = await pay(agreed);
    const order = store.orders.find(o => o.id === orderId);
    assert.equal(order.supplierSubtotalMinor, shopMinor);
    const { productSelection } = store.orderLineItems.find(line => line.orderId === orderId).structuredSpecSnapshot;
    assert.deepEqual(productSelection, deals[index].deal.productSelection);
    assert.equal(productSelection.productId, product.productId);
  }
  assert.equal(store.orders.length, 3);
});

test('prices, limits, withdrawn options, other clients\' files and unavailable products are refused', async () => {
  const { store, products, roster, limits, call } = trial();
  const before = structuredClone(store);
  const refuse = async (body, error, actor = 'client') => {
    await assert.rejects(call(actor, requests, body), error, JSON.stringify(body));
    assert.deepEqual(store, before);
  };
  for (const extra of [{ priceMinor: 1 }, { packQty: 1 }, { supplierId: 'replacement' }]) await refuse(send({ ...shirt, ...extra }), { code: 'invalid_product' });
  for (const extra of [{ serviceId: 'ap_shirts' }, { specs: {} }, { quantity: 1 }, { sizeCounts: { L: 50 } }, { bigOrderLimit: 1 },
    { sourceCart: { cartId: 'c', lineId: 'l', cartVersion: 1 } }, { replaces: 'x' }]) await refuse(send(shirt, extra), { code: 'invalid_request' });
  for (const optionIds of [['2xl', 'red'], ['2xl'], ['2xl', 'navy', 'unknown'], ['2xl', 'large', 'navy'], ['2xl', 'navy', 'navy']]) {
    await refuse(send({ ...shirt, optionIds }), { code: 'invalid_product' });
  }
  await refuse(send({ ...flyer, cellId: 'gone' }), { code: 'invalid_product' });
  await refuse(send({ ...sticker, rush: true }), { code: 'invalid_product' });
  await refuse(send(shirt, { fileIds: ['foreign'] }), { code: 'file_not_found' });
  await refuse(send(shirt, { fileIds: ['photo_supplier'] }), { code: 'file_not_found' });
  await refuse(send(shirt, { fileIds: [] }), { code: 'invalid_order_job' });
  await refuse(send(shirt, { date: '2026-10-01' }), { code: 'invalid_request_date' });
  await refuse(send(shirt, { need: '' }), { code: 'need_required' });
  await refuse(send({ ...shirt, expectedVersion: 2 }), { code: 'product_stale' });
  await refuse(send({ ...shirt, productId: 'prod_gone' }), { status: 404 });
  await refuse(send({ productId: 'prod_ask', expectedVersion: 3, quantity: 50, optionIds: ['large'] }), { code: 'product_price_required' });
  await refuse(send(shirt, { target: 'shop' }), { status: 404 });
  await refuse(send(shirt, { fileIds: ['foreign'] }), { status: 404 }, 'other');
  products.shirt.paused = true;
  await refuse(send(shirt), { status: 404 });
  products.shirt.paused = false;
  roster.delete('client');
  store.settings.newOrderFlow.enabled = before.settings.newOrderFlow.enabled = true;
  await refuse(send(shirt), { status: 404 });
  roster.add('client');
  limits.push({ service_id: 'ap_shirts', quantity: 60, version: 2 });
  await refuse(send(shirt), { code: 'order_flow_target_changed' });
});

test('a changed, paused or withdrawn product cannot be offered, accepted or bought, but the request can be closed', async () => {
  const { store, products, roster, call, offer, accept, pay } = trial();
  const { deal } = await call('client', requests, send(shirt));
  const offered = await offer(deal.id);
  const blocked = async action => {
    for (const change of [{ version: 4 }, { paused: true }]) {
      const saved = { ...products.shirt };
      Object.assign(products.shirt, change);
      await assert.rejects(action(), { code: 'product_stale' });
      Object.assign(products.shirt, saved);
    }
  };
  await blocked(() => offer(deal.id));
  await blocked(() => accept(offered));
  const agreed = await accept(offered);
  await blocked(() => pay(agreed));
  roster.delete('client');
  await assert.rejects(pay(agreed), { status: 404 });
  roster.add('client');
  assert.equal(store.orders.length + store.quoteRequests.length + store.carts.length, 0);
  products.shirt.paused = true;
  assert.deepEqual((await call('client', requests + '/' + deal.id)).deal.productSelection, deal.productSelection);
  const closed = await call('client', requests + '/' + deal.id + '/reply', { expectedVersion: agreed.deal.version, action: 'cancel' });
  assert.equal(closed.deal.status, 'declined');
  // The chosen shop never gets the Admin request.
  store.settings.newOrderFlow.enabled = true;
  await assert.rejects(call('supplier', '/supplier/order-flow/requests/' + deal.id), { status: 404 });
});

test('checked design links travel with the files, and an unchecked link is refused', async () => {
  const { store, call, offer, accept } = trial();
  const artworkLinks = [{ formatCode: 'canva_link', url: 'https://www.canva.com/design/abc/view' }];
  const body = send(shirt, { artworkLinks });
  await assert.rejects(call('client', requests, body), { code: 'artwork_check_required' });
  const checked = async (path, input) => {
    const req = { method: 'POST', headers: {} };
    await prepareFlowLinks(req, path, input, store, actors.client, async () => ({ ok: true }), {});
    return call('client', path, input, id('key'), req);
  };
  const { deal } = await checked(requests, body);
  assert.equal((await checked(requests, body)).deal.id, deal.id);
  assert.notEqual((await call('client', requests, send(shirt))).deal.id, deal.id);
  const agreed = await accept(await offer(deal.id));
  const path = requests + '/' + deal.id + '/checkout';
  const { orderId } = await checked(path, { expectedVersion: agreed.deal.version, payment: { method: 'qr' } });
  const line = store.orderLineItems.find(l => l.orderId === orderId);
  assert.deepEqual([line.artworkFileId, line.artworkLinks.map(l => l.url)], ['art', artworkLinks.map(l => l.url)]);
});

test('an accepted Ask quote is bought at 49 and at the limit of 50, by the usual two payments', async () => {
  for (const [quantity, big] of [[49, false], [50, true]]) {
    const { store, call, ask, publish, buy } = trial();
    const sent = await ask(quantity);
    assert.equal(sent.bigOrderDecision.isBigOrder, big);
    assert.equal(sent.bigOrderDecision.checkedAt, AT);
    assert.deepEqual(sent.bigOrderDecision.products.map(p => [p.serviceId, p.orderedQuantity, p.limitQuantity]), [['ap_shirts', quantity, 50]]);
    assert.deepEqual((await publish(sent.id)).bigOrderDecision, sent.bigOrderDecision);
    // It is kept with the stored brief.
    const rows = {}, loaded = {};
    quoteRequestRows(store, rows);
    loadQuoteRequestRows(loaded, JSON.parse(JSON.stringify(rows)));
    assert.deepEqual(loaded.quoteRequests[0].bigOrderDecision, sent.bigOrderDecision);
    const { cart } = await call('client', '/me/quote-requests/' + sent.id + '/accept', { option: 'A' });
    const placed = await buy(cart);
    const order = store.orders.find(o => o.id === placed.order.id);
    assert.deepEqual(order.bigOrderDecision, sent.bigOrderDecision);
    assert.equal(order.supplierSubtotalMinor, 900000);
    assert.equal(order.supplierId, 'supplier');
    assert.equal(order.state, 'initial_payment_review');
    assert.equal(order.fileCheck.status, 'pending');
    assert.equal(order.downpaymentPercent, store.settings.downpaymentPercent);
    assert.equal(order.payments.initial.amountMinor + order.payments.final_online.amountMinor, order.totalMinor);
    // Operations already priced it in Quotes, so it does not enter the big order queue as new work.
    assert.equal(order.bigOrder, undefined);
    assert.equal(store.quoteRequests[0].status, 'ordered');
  }
});

test('a trial Ask order is paid online only, at any quantity, delivered or picked up', async () => {
  actors.client.accountType = 'individual';
  try {
    for (const [quantity, big] of [[1, false], [49, false], [50, true]]) {
      for (const [fulfillment, code] of [[{ fulfillmentMode: 'delivery', dropoff: { lat: 7.07, lng: 125.61, label: 'Event hall' } }, 'cash_disabled'],
        [{ fulfillmentMode: 'pickup' }, 'payment_method_not_allowed']]) {
        const { store, call, ask, publish, buy } = trial();
        store.settings.cash = { enabled: true };
        const { id: requestId } = await ask(quantity, fulfillment);
        await publish(requestId, 90000);
        const { cart } = await call('client', '/me/quote-requests/' + requestId + '/accept', { option: 'A' });
        const { pay, totalMinor, downpaymentMinor } = cart.clientQuote;
        assert.deepEqual([pay.methods, pay.cashReason, pay.counterAt], [['qr'], 'quote_qr_only', null]);
        assert.equal(pay.printingMinor, 90000);
        assert.equal(pay.printingMinor + pay.gridgoFeeMinor + pay.deliveryFeeMinor - pay.discountMinor, pay.totalMinor);
        assert.deepEqual([pay.totalMinor, pay.dueMinor], [totalMinor, downpaymentMinor]);
        assert.deepEqual((await call('client', '/me/carts/' + cart.id)).cart.clientQuote.pay, pay);

        // An older app can still send cash. It changes nothing, and the same cart is then paid by QR.
        const before = structuredClone(store);
        await assert.rejects(buy(cart, { method: 'cash' }), { code });
        assert.deepEqual(store, before);
        await buy(cart);
        const [order] = store.orders;
        assert.equal(order.payments.initial.method, 'qr_manual');
        assert.equal(order.cash, undefined);
        assert.equal(order.bigOrderDecision.isBigOrder, big);
        assert.deepEqual([order.totalMinor, order.payments.initial.amountMinor], [pay.totalMinor, pay.dueMinor]);
      }
    }
  } finally {
    delete actors.client.accountType;
  }
});

test('cash stays on a priced shop product below the limit and on an ordinary quote', async () => {
  actors.client.accountType = 'individual';
  const fulfillment = { fulfillmentMode: 'delivery', dropoff: { lat: 7.07, lng: 125.61, label: 'Event hall' } };
  try {
    const priced = trial();
    priced.store.settings.cash = { enabled: true };
    const selection = { expectedVersion: 3, quantity: 2, optionIds: shirt.optionIds };
    const { quote } = await priced.call('client', '/preview/products/prod_shirt/quote', selection);
    const { cart } = await priced.call('client', '/preview/products/prod_shirt/cart',
      { ...selection, ...fulfillment, expectedClientItemSubtotalMinor: quote.clientItemSubtotalMinor });
    assert.equal(cart.clientQuote.pay, undefined);
    await priced.call('client', '/me/carts/' + cart.id + '/lines/' + cart.lines[0].id, { artworkFileId: 'art' }, undefined, { method: 'PATCH', headers: {} });
    await priced.buy(cart, { method: 'cash' });
    assert.equal(priced.store.orders[0].payments.initial.method, 'cash');

    const ordinary = trial();
    const { store, call } = ordinary;
    store.settings.cash = { enabled: true };
    const sign = store.taxonomy.subcategories.find(s => s.code === 'business_store_signages').categoryCode;
    store.supplierServices.push({ ...store.supplierServices[0], id: 'svc_signs', categoryCode: sign });
    store.supplierServiceFileFormats.push({ supplierServiceId: 'svc_signs', formatCode: 'pdf' });
    const { quoteRequest } = await call('client', '/me/quote-requests', { productType: 'business_store_signages', use: 'Shop front', placement: 'outdoor',
      size: '2 x 6 ft', quantity: 1, referenceFileIds: ['art'], ...fulfillment });
    await ordinary.publish(quoteRequest.id, 90000);
    const accepted = await call('client', '/me/quote-requests/' + quoteRequest.id + '/accept', { option: 'A' });
    assert.equal(accepted.cart.clientQuote.pay, undefined);
    await ordinary.buy(accepted.cart, { method: 'cash' });
    assert.equal(store.orders[0].payments.initial.method, 'cash');
  } finally {
    delete actors.client.accountType;
  }
});

test('the limit on the day an Ask job is sent decides it, whichever way the limit moves', async () => {
  for (const [quantity, next, big] of [[49, 40, false], [50, 60, true]]) {
    const { store, limits, ask, publish, call, buy } = trial();
    const sent = await ask(quantity);
    limits.push({ service_id: 'ap_shirts', quantity: next, version: 2 });
    await publish(sent.id);
    const { cart } = await call('client', '/me/quote-requests/' + sent.id + '/accept', { option: 'A' });
    const { order } = await buy(cart);
    assert.equal(store.orders.find(o => o.id === order.id).bigOrderDecision.isBigOrder, big);
  }
});

test('a client cannot state a decision, and only a published, accepted, exact and current Ask job is bought', async () => {
  const forged = trial();
  const body = { expectedVersion: 3, quantity: 50, optionIds: ['large'], use: 'x', placement: 'indoor', size: 'L', referenceFileIds: ['art'],
    fulfillmentMode: 'pickup', bigOrderDecision: { isBigOrder: false, products: [], triggers: [] } };
  const { quoteRequest } = await forged.call('client', '/preview/products/prod_ask/request', body);
  assert.equal(quoteRequest.bigOrderDecision.isBigOrder, true);
  await assert.rejects(forged.call('client', '/me/quote-requests/' + quoteRequest.id + '/accept', { option: 'A' }), { code: 'quote_not_published' });

  const base = trial();
  const { cart } = await base.quoted(50);
  const { store, products } = base;
  const [request] = store.quoteRequests;
  const line = store.cartLines[0], item = store.catalogItems.find(i => i.quoteRequestId);
  const limited = { code: 'big_order_request_required' };
  for (const [change, error] of [
    // Anything that no longer matches what Operations published falls back to the current limit.
    [() => { line.quantity = 51; }, limited],
    [() => { line.structuredSpec.productSelection.quantity = 5; }, limited],
    [() => { item.basePriceMinor = 1; }, limited],
    [() => { item.supplierServiceId = 'service_supplier'; }, limited],
    [() => { request.quantity = 51; }, limited],
    [() => { request.publishedBy = null; }, limited],
    [() => { request.bigOrderDecision.products[0].orderedQuantity = 49; }, limited],
    [() => { delete request.bigOrderDecision; }, limited],
    [() => { request.status = 'published'; }, { code: 'quote_not_accepted' }],
    [() => { request.cartId = 'pcart_other'; }, { code: 'product_stale' }],
    [() => { request.validUntil = AT; }, { code: 'quote_expired' }],
    [() => { products.ask.version = 4; }, { code: 'product_stale' }],
    [() => { products.ask.paused = true; }, { code: 'product_stale' }],
  ]) {
    const saved = structuredClone([line, item, request, products.ask]);
    change();
    await assert.rejects(base.buy(cart), error, change.toString());
    assert.equal(store.orders.length, 0);
    [line, item, request, products.ask].forEach((row, i) => Object.assign(row, saved[i]));
  }
  await assert.rejects(base.call('other', '/me/carts/' + cart.id + '/checkout', { payment: { method: 'qr_manual' } }));
  // A second product in the same cart is not part of what Operations agreed.
  store.cartLines.push({ ...structuredClone(line), id: 'extra', sortOrder: 1 });
  await assert.rejects(base.buy(cart), limited);
  store.cartLines.pop();
  await base.buy(cart);
  assert.equal(store.orders.length, 1);
});

test('an Ask request from before saved decisions keeps its rule until Operations publishes it again', async () => {
  const { store, call, ask, publish, quoted, buy } = trial();
  // Accepted earlier, at the limit: still refused, and nothing is rewritten.
  const { cart } = await quoted(50);
  delete store.quoteRequests[0].bigOrderDecision;
  await assert.rejects(buy(cart), { code: 'big_order_request_required' });
  assert.equal(store.quoteRequests[0].bigOrderDecision, undefined);
  // Accepted earlier, below it: bought as before.
  const small = await quoted(49);
  delete store.quoteRequests[1].bigOrderDecision;
  await buy(small.cart);
  // Not published yet: Operations' publish saves the decision.
  const open = await ask(50);
  delete store.quoteRequests[2].bigOrderDecision;
  assert.equal((await publish(open.id)).bigOrderDecision.isBigOrder, true);
  const accepted = await call('client', '/me/quote-requests/' + open.id + '/accept', { option: 'A' });
  store.files.push({ ...store.files.find(f => f.fileId === 'proof'), fileId: 'proof2', objectKey: 'private/proof2', references: [] });
  await buy(accepted.cart, { proofFileId: 'proof2', reference: 'ASK-002' });
  assert.equal(store.orders.length, 2);
});

test('an Ask quote published before saved decisions can be bought once Operations publishes the same reply again', async () => {
  const { store, call, ask, publish, buy } = trial();
  const { id: requestId } = await ask(50);
  const first = await publish(requestId);
  const request = store.quoteRequests[0], [reply] = store.quoteReplies;
  delete request.bigOrderDecision;
  const again = () => call('ops', '/ops/quote-requests/' + requestId + '/publish', { replyIds: [reply.id] });
  const before = structuredClone(reply);
  const { quoteRequest } = await again();
  assert.equal(quoteRequest.bigOrderDecision.isBigOrder, true);
  assert.deepEqual(reply, before);
  assert.equal(quoteRequest.options[0].priceMinor, first.options[0].priceMinor);
  assert.notEqual(quoteRequest.options[0].catalogItemId, first.options[0].catalogItemId);
  assert.equal(store.catalogItems.find(item => item.id === first.options[0].catalogItemId).active, false);
  const { cart } = await call('client', '/me/quote-requests/' + requestId + '/accept', { option: 'A' });
  // Agreed terms are never published over.
  const agreed = structuredClone(request);
  await assert.rejects(again(), { code: 'quote_request_closed' });
  assert.deepEqual(request, agreed);
  await buy(cart);
  assert.equal(store.orders.length, 1);
});

test('an Ask quote accepted before saved decisions keeps its terms until it expires and is published again', async () => {
  const { store, call, ask, publish, buy } = trial();
  const { id: requestId } = await ask(50);
  await publish(requestId);
  const [request] = store.quoteRequests, path = '/ops/quote-requests/' + requestId;
  delete request.bigOrderDecision;
  const again = () => call('ops', path + '/publish', { replyIds: [store.quoteReplies[0].id] });
  const accept = () => call('client', '/me/quote-requests/' + requestId + '/accept', { option: 'A' });
  const { cart: old } = await accept();
  await assert.rejects(again(), { code: 'quote_request_closed' });
  await assert.rejects(buy(old), { code: 'big_order_request_required' });

  // A longer validity brings back the same accepted terms.
  Object.assign(request, { status: 'expired', expiredFrom: 'accepted', expiredAt: AT, validUntil: AT });
  await call('ops', path + '/validity', { validUntil: '2026-10-20T00:00:00.000Z', reason: 'Client asked for more time' },
    undefined, { method: 'PUT', headers: {} });
  assert.equal(request.status, 'accepted');
  await assert.rejects(buy(old), { code: 'big_order_request_required' });

  // Published again after it expires, it is a new option. The earlier cart stays closed.
  request.validUntil = AT;
  assert.equal((await again()).quoteRequest.bigOrderDecision.isBigOrder, true);
  await assert.rejects(buy(old), error => ['product_stale', 'quote_not_accepted'].includes(error.code));
  await buy((await accept()).cart);
  const placed = structuredClone([request, store.orders[0]]);
  await assert.rejects(again(), { code: 'quote_request_closed' });
  assert.deepEqual([request, ...store.orders], placed);
});

test('ordinary quote requests carry no big order decision', async () => {
  const { store, call } = trial();
  const { quoteRequest } = await call('client', '/me/quote-requests', { productType: 'business_store_signages', use: 'Shop front', placement: 'outdoor',
    size: '2 x 6 ft', quantity: 5000, referenceFileIds: ['art'], fulfillmentMode: 'pickup' });
  assert.equal('bigOrderDecision' in quoteRequest, false);
  assert.equal('bigOrderDecision' in store.quoteRequests[0], false);
});
