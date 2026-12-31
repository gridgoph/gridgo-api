import assert from 'node:assert/strict';
import test from 'node:test';
import { actors, audit, AT, fixture, id } from './fixtures/reschedule.js';
import { defaultAddProductsServices, defaultCategoryAddProducts, liveCategoryCode } from '../src/add-products.js';
import { approvalSnapshotSha256 } from '../src/approval-proof.js';
import { previewServices } from '../src/big-order-preview.js';
import { directOrderDecision, previewDecision, routeBigOrders } from '../src/big-orders.js';
import { routeSupplierCatalog } from '../src/catalog-routes.js';
import { restrictPaymentOptions } from '../src/express-checkout-rules.js';
import { resendExpressReplacement } from '../src/express-accept-first.js';
import { customListingChoice, customOptionChoice } from '../src/one-order-preview.js';
import { publicOrderFor } from '../src/operational-model.js';
import { prepareFlowLinks, routeOrderFlow } from '../src/order-flow.js';
import { cartLineUnpreservedOptions, prepareJob, priceJob, structuredSpecFromCartLine } from '../src/order-flow-catalog.js';
import { checkoutBasket, createExpressDraft, quotedExpressPrinters, routeOrderMatch } from '../src/order-match-routes.js';
import { defaultProductTemplates } from '../src/product-template-data.js';
import { defaultAcceptedFileFormats } from '../src/reference-data.js';
import { defaultTaxonomy } from '../src/taxonomy.js';

test('preview decisions count printed units inclusively and keep both sides of every threshold', () => {
  const policy = { services: previewServices([]) };
  for (const [serviceId, limit] of Object.entries({
    ap_business_cards: 500, ap_flyers: 1000, ap_brochures: 1000, ap_stickers: 1000,
    ap_shirts: 50, ap_document_printing: 1000, ap_plans: 100,
  })) {
    const small = directOrderDecision(policy, [{ serviceId, quantity: limit - 1 }], AT);
    assert.equal(small.isBigOrder, false);
    assert.equal(small.products[0].limitQuantity, limit);
    assert.equal(small.checkedAt, AT);
    assert.throws(() => directOrderDecision(policy, [{ serviceId, quantity: limit }], AT),
      { code: 'big_order_request_required', status: 409 });
  }
  const entries = [
    { item: { subcategoryCode: 'business_cards', pricingUnit: 'per_package', packageQty: 100 }, line: { quantity: 4 } },
    { serviceId: 'ap_business_cards', quantity: 100 },
    { line: { expressPrint: { productType: 'documents' }, documentPages: { printed: 125 }, quantity: 8 } },
    { line: { expressPrint: { productType: 'plans' }, documentPages: { printed: 4 }, quantity: 25 } },
  ];
  const decision = previewDecision(policy, entries, AT);
  assert.deepEqual(decision.triggers.map(t => t.orderedQuantity), [500, 1000, 100]);
  assert.equal(directOrderDecision(null, entries, AT), null);
  assert.deepEqual(previewDecision(policy, [{ serviceId: 'ap_id_photos', quantity: 2000 }]).products, []);
  const options = { methods: [{ method: 'cash_at_pickup', available: true }, { method: 'qr_ph', available: true }] };
  assert.equal(restrictPaymentOptions({ bigOrderDecision: decision }, options).defaultMethod, 'qr_ph');
  assert.equal(restrictPaymentOptions({ bigOrder: {} }, options), options);
});

async function trial(optionKeys = ['a6.one_side']) {
  const store = fixture();
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], taxonomy: defaultTaxonomy(),
    acceptedFileFormats: defaultAcceptedFileFormats(), productTemplates: defaultProductTemplates(),
    addProductsServices: defaultAddProductsServices() });
  for (const category of store.taxonomy.categories) Object.assign(category, defaultCategoryAddProducts()[category.code]);
  Object.assign(store.settings, { hubPickupEnabled: true, addProducts: { enabled: true, autoApprove: false },
    designPreview: { enabled: true }, bigOrders: { enabled: false }, newOrderFlow: { enabled: false }, oneOrderFlow: { enabled: false } });
  store.files.push({ fileId: 'art', ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'private/art.pdf',
    detectedContentType: 'application/pdf', originalFilename: 'sample.pdf', size: 100, createdAt: AT,
    detected: { pageCount: 4 }, artworkCheck: { status: 'passed' }, references: [] });
  const roster = new Set(['client', 'ops']);
  const limits = [];
  const database = { async query(sql, values) {
    if (sql.includes('SELECT s.settings')) return { rows: roster.has(values[0]) ? [{ policy: store.settings.designPreview }] : [] };
    if (sql.includes('SELECT DISTINCT a.user_id')) return { rows: [{ user_id: 'ops' }] };
    if (sql.includes('FROM preview_big_order_limits')) return { rows: limits };
    assert.fail(sql);
  } };
  const call = async (actor, path, body, key = id('key')) => {
    const ctx = { database, store, user: actors[actor], id, audit, now: () => AT,
      url: new URL(path, 'http://api.test'), req: { method: body ? 'POST' : 'GET', headers: { 'idempotency-key': key } },
      readBody: async () => structuredClone(body) };
    return (await routeBigOrders(ctx) || await routeOrderFlow(ctx) || await routeSupplierCatalog(ctx)).body;
  };
  const { item } = await call('supplier', '/me/template-products', { addProductsServiceId: 'ap_flyers',
    readyTime: '2_3_days', unit: { code: 'pack', packQty: 100 }, prices: optionKeys.map((optionKey, i) => ({ optionKey, priceMinor: 30000 + 4000 * i })) });
  await call('ops', '/ops/catalog-reviews/' + item.id + '/decision', { expectedVersion: item.version, status: 'approved' });
  return { call, store, roster, limits, database };
}

test('preview intake deduplicates fresh keys and takes one original decision through offer and checkout', async () => {
  const { call, store, roster, limits } = await trial();
  const base = '/me/order-flow/requests';
  const job = { target: 'admin', serviceId: 'ap_flyers', specs: { box: 'a6.one_side' }, quantity: 1000,
    fileIds: ['art'], need: 'Event prints', date: '2026-10-14' };
  await assert.rejects(call('client', base, { ...job, date: '2026-02-31' }), { code: 'invalid_request_date' });
  await assert.rejects(call('client', base, { ...job, quantity: 900 }), { code: 'order_flow_target_changed' });
  await assert.rejects(call('other', base, job), { status: 404 });
  roster.add('other');
  await assert.rejects(call('other', base, job), { code: 'file_not_found' });
  const { deal } = await call('client', base, job, 'first');
  const path = base + '/' + deal.id;
  assert.equal(deal.bigOrderDecision.isBigOrder, true);
  assert.equal(deal.date, job.date);
  assert.equal((await call('client', base, { ...job, date: '2026-10-17' }, 'second')).deal.id, deal.id);
  await assert.rejects(call('client', base, job, 'second'), { code: 'idempotency_key_conflict' });
  assert.equal((await call('client', path + '?include=request')).request.date, job.date);
  assert.equal(store.orderFlowRequests.length, 1);
  assert.equal(store.orders.length, 0);
  assert.deepEqual(store.notifications.filter(n => n.orderFlowRequestId === deal.id).map(n => n.userId), ['ops']);
  await assert.rejects(call('other', path), { status: 404 });
  const queue = '/ops/big-orders';
  const assign = queue + '/' + deal.id + '/assign';
  assert.deepEqual((await call('ops', queue + '?tab=requests')).tabs, { requests: 1, in_progress: 0, done: 0 });
  await assert.rejects(call('ops', assign, { assigneeId: 'admin' }), { code: 'invalid_big_order_assignee' });
  await assert.rejects(call('admin', queue), { status: 404 });
  await call('ops', assign, { expectedVersion: 1 });
  limits.push({ service_id: 'ap_flyers', quantity: 1100, version: 2 });
  assert.equal((await call('client', '/me/big-order-limits/check', job)).isBigOrder, false);
  const offer = await call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  });
  const agreed = await call('client', path + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  assert.deepEqual(agreed.deal.payment.methods, ['qr']);
  await assert.rejects(call('client', path + '/checkout', { expectedVersion: 3, payment: { method: 'cash' } }),
    { code: 'payment_method_not_allowed' });
  const { orderId } = await call('client', path + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } });
  assert.equal((await call('ops', queue + '?tab=in_progress')).items[0].orderId, orderId);
  const order = store.orders[0];
  assert.deepEqual(order.bigOrderDecision, deal.bigOrderDecision);
  assert.equal(order.bigOrderDecision.products[0].limitQuantity, 1000);
  assert.equal(order.payoutMilestones.length, 3);
  assert.deepEqual(publicOrderFor(order, actors.client, store).bigOrderDecision, deal.bigOrderDecision);
  for (const actor of ['rider', 'other', 'supplier']) assert.equal(publicOrderFor(order, actors[actor], store).bigOrderDecision, undefined);
  store.settings.bigOrders.enabled = true;
  store.settings.newOrderFlow.enabled = true;
  assert.equal((await call('admin', queue)).items.length, 0);
  await assert.rejects(call('admin', '/ops/order-flow/requests/' + deal.id), { status: 404 });
});

test('admin requests validate and carry size, material, sides and finish through offer, order and shop job, and require a quote on mismatch', async () => {
  const { call, store } = await trial();
  const base = '/me/order-flow/requests';
  const job = {
    target: 'admin', serviceId: 'ap_flyers', specs: { box: 'a6.one_side' }, quantity: 1000,
    fileIds: ['art'], need: 'Flyers on Matte 150 gsm with matte lamination', date: '2026-10-14',
    structuredSpec: { size: 'A6', material: 'Matte 150 gsm', sides: 'One side', finish: 'Matte lamination' },
  };
  for (const bad of [
    'Matte 150 gsm',
    [],
    { unknown: 'x' },
    { material: '' },
    { material: '   ' },
    { material: 150 },
    { material: 'a'.repeat(81) },
    { material: 'Matte\n150 gsm' },
  ]) {
    await assert.rejects(call('client', base, { ...job, structuredSpec: bad }), { status: 400, code: 'invalid_order_specs' });
  }

  const { deal } = await call('client', base, job);
  const path = base + '/' + deal.id;
  assert.deepEqual(deal.structuredSpec, job.structuredSpec);
  assert.deepEqual((await call('client', path + '?include=request')).request.job.structuredSpec, job.structuredSpec);
  assert.deepEqual((await call('ops', '/ops/big-orders/' + deal.id)).bigOrder.request.structuredSpec, job.structuredSpec);
  await call('ops', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });

  // Shop listing has only ap_flyers a6.one_side (no Paper or Finish options) -> offer refuses with 409 quote_required.
  await assert.rejects(
    call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {
      expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
      addressId: null, fileChecked: true, shopConfirmed: true,
    }),
    err => err.status === 409 && err.code === 'quote_required'
      && JSON.stringify(err.details?.unmatchedSpecs) === JSON.stringify(['material', 'finish']),
  );

  // Add matching Paper ("Matte 150gsm", "Glossy 130gsm") and Finish ("Matte lamination") option groups on the approved listing.
  const flyerItem = store.catalogItems.find(i => i.supplierId === 'supplier' && i.templateData?.addProductsServiceId === 'ap_flyers');
  const paperGroup = { id: 'grp_paper', catalogItemId: flyerItem.id, name: 'Paper', kind: 'addon', required: false, selectionMode: 'single', sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT };
  const paperOption = { id: 'opt_matte_150', optionGroupId: paperGroup.id, label: 'Matte 150gsm', priceModifierMinor: 0, priceMultiplierBps: null, specBinding: { fieldCode: 'material', value: 'Matte 150gsm' }, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT };
  const glossyOption = { id: 'opt_glossy_130', optionGroupId: paperGroup.id, label: 'Glossy 130gsm', priceModifierMinor: 0, priceMultiplierBps: null, specBinding: { fieldCode: 'material', value: 'Glossy 130gsm' }, active: true, sortOrder: 1, createdAt: AT, updatedAt: AT };
  const finishGroup = { id: 'grp_finish', catalogItemId: flyerItem.id, name: 'Finish', kind: 'addon', required: false, selectionMode: 'single', sortOrder: 2, version: 1, createdAt: AT, updatedAt: AT };
  const finishOption = { id: 'opt_matte_lam', optionGroupId: finishGroup.id, label: 'Matte lamination', priceModifierMinor: 0, priceMultiplierBps: null, specBinding: { fieldCode: 'finish', value: 'Matte lamination' }, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT };
  store.catalogOptionGroups.push(paperGroup, finishGroup);
  store.catalogOptions.push(paperOption, glossyOption, finishOption);
  if (flyerItem.approvedSnapshot) {
    flyerItem.approvedSnapshot.optionGroups = [...(flyerItem.approvedSnapshot.optionGroups || []), structuredClone(paperGroup), structuredClone(finishGroup)];
    flyerItem.approvedSnapshot.options = [...(flyerItem.approvedSnapshot.options || []), structuredClone(paperOption), structuredClone(glossyOption), structuredClone(finishOption)];
  }

  const offer = await call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  });
  assert.deepEqual(offer.deal.structuredSpec, job.structuredSpec);
  assert.deepEqual(offer.deal.events[0].structuredSpec, job.structuredSpec);

  const agreed = await call('client', path + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  assert.equal(agreed.deal.status, 'agreed');

  // If the listing loses the matched paper option before checkout, checkout refuses with quote_required.
  paperOption.active = false;
  if (flyerItem.approvedSnapshot) flyerItem.approvedSnapshot.options.find(o => o.id === paperOption.id).active = false;
  await assert.rejects(
    call('client', path + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } }),
    err => err.status === 409 && err.code === 'quote_required',
  );
  assert.equal(store.orders.length, 0);

  // Restore option -> checkout succeeds and preserves size, material, sides, finish on order and shop job.
  paperOption.active = true;
  if (flyerItem.approvedSnapshot) flyerItem.approvedSnapshot.options.find(o => o.id === paperOption.id).active = true;
  const { orderId } = await call('client', path + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } });
  const order = store.orders.find(o => o.id === orderId);
  const preReleaseShop = publicOrderFor(order, actors.supplier, store);
  assert.equal(preReleaseShop.size, 'A6');
  assert.equal(preReleaseShop.material, 'Matte 150 gsm');
  assert.equal(preReleaseShop.finish, 'Matte lamination');
  // Once Operations releases the job to the shop, productionItems carry full structuredSpec and matched options.
  order.state = 'supplier_assigned';
  order.fileCheck = { ...order.fileCheck, status: 'passed' };
  const shopView = publicOrderFor(order, actors.supplier, store);
  assert.equal(shopView.size, 'A6');
  assert.equal(shopView.material, 'Matte 150 gsm');
  assert.equal(shopView.finish, 'Matte lamination');
  assert.equal(shopView.jobDetails.material, 'Matte 150 gsm');
  assert.deepEqual(shopView.productionItems[0].structuredSpec, {
    size: 'A6', material: 'Matte 150 gsm', sides: 'One side', finish: 'Matte lamination',
  });
  assert.ok(shopView.productionItems[0].options.some(o => o.groupName === 'Paper' && o.label === 'Matte 150gsm'));
  assert.ok(shopView.productionItems[0].options.some(o => o.groupName === 'Finish' && o.label === 'Matte lamination'));
  const clientView = publicOrderFor(order, actors.client, store);
  assert.equal(clientView.material, 'Matte 150 gsm');
  assert.equal(publicOrderFor(order, actors.rider, store).bigOrderDecision, undefined);
});

test('sourceCart removes only the unchanged cart line on deal checkout, keeps edited lines and other designs, and derives structuredSpec', async () => {
  const { call, store, database, roster } = await trial();
  const matchPost = async (actor, path, body, method = 'POST') => (await routeOrderMatch({
    store, database, user: actors[actor], id, req: { method, headers: {} }, now: () => AT,
    readBody: async () => structuredClone(body), url: new URL(path, 'http://api.test'),
  })).body;
  const dropoff = { lat: 7.07, lng: 125.61, label: 'Destination' };

  // Give the supplier's ap_flyers listing a Paper option group ("Matte 150gsm").
  const flyerItem = store.catalogItems.find(i => i.supplierId === 'supplier' && i.templateData?.addProductsServiceId === 'ap_flyers');
  const paperGroup = { id: 'grp_src_paper', catalogItemId: flyerItem.id, name: 'Paper', kind: 'addon', required: false, selectionMode: 'single', sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT };
  const paperOption = { id: 'opt_src_matte', optionGroupId: paperGroup.id, label: 'Matte 150gsm', priceModifierMinor: 0, priceMultiplierBps: null, specBinding: { fieldCode: 'material', value: 'Matte 150gsm' }, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT };
  store.catalogOptionGroups.push(paperGroup);
  store.catalogOptions.push(paperOption);
  if (flyerItem.approvedSnapshot) {
    flyerItem.approvedSnapshot.optionGroups = [...(flyerItem.approvedSnapshot.optionGroups || []), structuredClone(paperGroup)];
    flyerItem.approvedSnapshot.options = [...(flyerItem.approvedSnapshot.options || []), structuredClone(paperOption)];
  }
  const [a6] = Object.keys(flyerItem.templateData.optionKeys);

  // Create a draft cart with two designs: Line 1 (10 packs of 100 A6 flyers on Matte 150gsm) and Line 2 (200 flyers, another design).
  const cart1 = (await matchPost('client', '/me/carts', { fulfillmentMode: 'delivery', dropoff })).cart;
  const afterLine1 = (await matchPost('client', `/me/carts/${cart1.id}/lines`, {
    catalogItemId: flyerItem.id, quantity: 10, optionIds: [a6, paperOption.id], artworkFileId: 'art', dropoff,
  })).cart;
  const line1 = afterLine1.lines[0];
  const afterLine2 = (await matchPost('client', `/me/carts/${cart1.id}/lines`, {
    catalogItemId: 'item_replacement', quantity: 200, optionIds: [], artworkFileId: 'art', dropoff,
  })).cart;
  const line2 = afterLine2.lines.find(l => l.id !== line1.id);

  // Foreign user's cart for ownership denial check.
  roster.add('other');
  const otherCart = (await matchPost('other', '/me/carts', { fulfillmentMode: 'delivery', dropoff })).cart;

  const base = '/me/order-flow/requests';
  const job = {
    target: 'admin', serviceId: 'ap_flyers', specs: { box: 'a6.one_side' }, quantity: 1000,
    fileIds: ['art'], need: '1,000 flyers', date: '2026-10-14',
  };

  // Validation and ownership checks
  for (const bad of ['cart', [], { cartId: cart1.id }, { cartId: cart1.id, lineId: line1.id, cartVersion: 0 }, { cartId: cart1.id, lineId: line1.id, cartVersion: 1, extra: true }]) {
    await assert.rejects(call('client', base, { ...job, sourceCart: bad }), { status: 400, code: 'invalid_source_cart' });
  }
  await assert.rejects(call('client', base, { ...job, sourceCart: { cartId: otherCart.id, lineId: line1.id, cartVersion: otherCart.version } }),
    { status: 404, code: 'source_cart_not_found' });
  await assert.rejects(call('client', base, { ...job, sourceCart: { cartId: cart1.id, lineId: 'missing_line', cartVersion: afterLine2.version } }),
    { status: 404, code: 'source_cart_line_not_found' });
  await assert.rejects(call('client', base, { ...job, sourceCart: { cartId: cart1.id, lineId: line1.id, cartVersion: afterLine2.version - 1 } }),
    { status: 409, code: 'source_cart_stale' });

  // Submit with valid sourceCart (and omit structuredSpec to verify server derives material from source line).
  const sourceCart = { cartId: cart1.id, lineId: line1.id, cartVersion: afterLine2.version };
  const { deal } = await call('client', base, { ...job, sourceCart }, 'src-submit-1');
  const path = base + '/' + deal.id;
  assert.deepEqual(deal.structuredSpec, { material: 'Matte 150gsm' });
  assert.deepEqual((await call('client', path + '?include=request')).request.sourceCart, sourceCart);

  // Retry with a fresh key while active deduplicates cleanly to the same deal.
  assert.equal((await call('client', base, { ...job, sourceCart }, 'src-submit-2')).deal.id, deal.id);

  // Editing ANOTHER line in the same cart bumps cart.version, but leaves line1 unchanged.
  const rawVersionBeforePatch = store.carts.find(c => c.id === cart1.id).version;
  await matchPost('client', `/me/carts/${cart1.id}/lines/${line2.id}`, { quantity: 250 }, 'PATCH');
  const versionBeforeCheckout = store.carts.find(c => c.id === cart1.id).version;
  assert.equal(versionBeforeCheckout, rawVersionBeforePatch + 1);

  // Ops assigns, offers, client accepts, and checks out.
  await call('ops', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });
  const offer = await call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  });
  await call('client', path + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  const checkoutRes = await call('client', path + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } }, 'src-checkout-1');
  // Idempotent checkout retry returns the same result without touching the cart again.
  assert.deepEqual(await call('client', path + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } }, 'src-checkout-1'), checkoutRes);

  // Only unchanged line1 was removed; line2 stays intact; cart version bumped once; material carried to order.
  const remainingLines = store.cartLines.filter(l => l.cartId === cart1.id);
  assert.deepEqual(remainingLines.map(l => [l.id, l.quantity]), [[line2.id, 250]]);
  assert.equal(store.carts.find(c => c.id === cart1.id).version, versionBeforeCheckout + 1);
  assert.equal(store.orders.find(o => o.id === checkoutRes.orderId).bigOrderDecision.isBigOrder, true);
  assert.equal(publicOrderFor(store.orders.find(o => o.id === checkoutRes.orderId), actors.supplier, store).material, 'Matte 150gsm');
  assert.equal((await call('client', path + '?include=request')).request.sourceCart.removedAt, AT);

  // After ordering, a stale retry with a new key referencing the old sourceCart cannot open a second request.
  await assert.rejects(call('client', base, { ...job, sourceCart }, 'src-submit-after'), { status: 409, code: 'source_cart_stale' });

  // Edited source line is KEPT on deal checkout (no loss of edits!).
  const cart2 = (await matchPost('client', '/me/carts', { fulfillmentMode: 'delivery', dropoff })).cart;
  const cart2WithLine = (await matchPost('client', `/me/carts/${cart2.id}/lines`, {
    catalogItemId: flyerItem.id, quantity: 10, optionIds: [a6, paperOption.id], artworkFileId: 'art', dropoff,
  })).cart;
  const editedLine = cart2WithLine.lines[0];
  const { deal: deal2 } = await call('client', base, {
    ...job, sourceCart: { cartId: cart2.id, lineId: editedLine.id, cartVersion: cart2WithLine.version },
  }, 'edit-submit');
  // Client edits the source line in the cart before deal checkout.
  await matchPost('client', `/me/carts/${cart2.id}/lines/${editedLine.id}`, { quantity: 6, specialInstructions: 'Updated design' }, 'PATCH');
  await call('ops', '/ops/big-orders/' + deal2.id + '/assign', { expectedVersion: 1 });
  const offer2 = await call('ops', '/ops/order-flow/requests/' + deal2.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  });
  await call('client', base + '/' + deal2.id + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer2.deal.events[0].id });
  await call('client', base + '/' + deal2.id + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } }, 'edit-checkout');
  const kept = store.cartLines.find(l => l.id === editedLine.id);
  assert.ok(kept, 'edited source cart line must not be deleted');
  assert.equal(kept.quantity, 6);
  assert.equal(kept.specialInstructions, 'Updated design');
});

test('a legacy checkout uses actual lines and the current account, leaves refused drafts intact and snapshots a negative decision', async () => {
  const { store, database } = await trial();
  const post = async (path, body) => (await routeOrderMatch({ store, database, user: actors.client, id,
    req: { method: 'POST', headers: {} }, now: () => AT, readBody: async () => body,
    url: new URL(path, 'http://api.test') })).body;
  const dropoff = { lat: 7.07, lng: 125.61, label: 'Destination' };
  const cart = async quantity => {
    const { cart } = await post('/me/carts', { fulfillmentMode: 'delivery', dropoff });
    const path = '/me/carts/' + cart.id;
    await post(path + '/lines', { catalogItemId: 'item_supplier', quantity, optionIds: [], artworkFileId: 'art', dropoff });
    return path + '/checkout';
  };
  store.files.push({ fileId: 'proof', ownerId: 'client', purpose: 'payment_proof', state: 'ready',
    objectKey: 'private/proof.png', originalFilename: 'proof.png', detectedContentType: 'image/png', createdAt: AT });
  const input = { payment: { method: 'qr_manual', reference: 'example', proofFileId: 'proof' },
    quantity: 1, bigOrderDecision: { isBigOrder: false } };
  await assert.rejects(post(await cart(1000), input), { code: 'big_order_request_required' });
  assert.equal(store.orders.length, 0);
  assert.equal(store.carts[0].state, 'draft');
  assert.equal(store.cartLines[0].artworkFileId, 'art');
  const { order } = await post(await cart(999), input);
  assert.equal(order.bigOrderDecision.isBigOrder, false);
  assert.equal(order.bigOrderDecision.products[0].orderedQuantity, 999);
  assert.deepEqual(store.orders[0].bigOrderDecision, order.bigOrderDecision);
});

test('splitting the same product across shops or separate deliveries enforces the cart-wide limit with no partial orders', async () => {
  const { store, database, roster } = await trial();
  const post = async (path, body) => (await routeOrderMatch({ store, database, user: actors.client, id,
    req: { method: 'POST', headers: {} }, now: () => AT, readBody: async () => body,
    url: new URL(path, 'http://api.test') })).body;
  const dropoff = { lat: 7.07, lng: 125.61, label: 'Destination' };
  const deadline1 = '2026-10-14T06:00:00.000Z';
  const deadline2 = '2026-10-16T06:00:00.000Z';
  const payment = () => {
    const fileId = id('proof');
    store.files.push({ fileId, ownerId: 'client', purpose: 'payment_proof', state: 'ready',
      objectKey: `private/${fileId}.png`, originalFilename: `${fileId}.png`, detectedContentType: 'image/png', createdAt: AT });
    return { payment: { method: 'qr_manual', reference: `ref-${fileId}`, proofFileId: fileId } };
  };
  // Add an unrelated brochure listing at replacement shop.
  store.catalogItems.push({
    ...store.catalogItems.find(item => item.id === 'item_replacement'),
    id: 'item_replacement_brochures', subcategoryCode: 'brochures', name: 'Standard brochure',
  });
  store.catalogItemPhotos.push({ catalogItemId: 'item_replacement_brochures', fileId: 'photo_replacement', sortOrder: 0, createdAt: AT });

  // 1. Two 500-piece flyer lines across two different shops -> hits inclusive 1,000 limit; zero orders/baskets written.
  const twoShops = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + twoShops.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + twoShops.id + '/lines', { catalogItemId: 'item_replacement', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await assert.rejects(post('/me/carts/' + twoShops.id + '/checkout', payment()),
    err => err.code === 'big_order_request_required' && err.status === 409 && err.details.triggers[0].orderedQuantity === 1000);
  assert.equal(store.orders.length, 0);
  assert.equal((store.baskets || []).length, 0);
  assert.equal(store.carts.find(c => c.id === twoShops.id).state, 'draft');
  assert.equal(store.cartLines.filter(l => l.cartId === twoShops.id).length, 2);

  // 2. Two 500-piece flyer lines at the SAME shop with separate deliveries -> hits inclusive 1,000 limit; zero orders written.
  const twoDeliveries = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + twoDeliveries.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + twoDeliveries.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline2, separateDelivery: true });
  await assert.rejects(post('/me/carts/' + twoDeliveries.id + '/checkout', payment()),
    err => err.code === 'big_order_request_required' && err.status === 409 && err.details.triggers[0].orderedQuantity === 1000);
  assert.equal(store.orders.length, 0);
  assert.equal((store.baskets || []).length, 0);
  assert.equal(store.carts.find(c => c.id === twoDeliveries.id).state, 'draft');

  // 3. Unrelated products across two shops (500 flyers + 500 brochures) stay below each product's limit.
  const unrelated = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + unrelated.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + unrelated.id + '/lines', { catalogItemId: 'item_replacement_brochures', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  const unrelatedRes = await post('/me/carts/' + unrelated.id + '/checkout', payment());
  assert.equal(unrelatedRes.basket.groups.length, 2);
  for (const { orderId } of unrelatedRes.basket.groups) {
    const placed = store.orders.find(o => o.id === orderId);
    assert.equal(placed.bigOrderDecision.isBigOrder, false);
    assert.deepEqual(placed.bigOrderDecision.products.map(p => [p.serviceId, p.orderedQuantity]), [
      ['ap_brochures', 500], ['ap_flyers', 500],
    ]);
  }

  // 4. Same product under threshold across two shops (400 + 599 = 999) succeeds and snapshots 999 on both orders.
  const under = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + under.id + '/lines', { catalogItemId: 'item_supplier', quantity: 400, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + under.id + '/lines', { catalogItemId: 'item_replacement', quantity: 599, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  const underRes = await post('/me/carts/' + under.id + '/checkout', payment());
  assert.equal(underRes.basket.groups.length, 2);
  for (const { orderId } of underRes.basket.groups) {
    const placed = store.orders.find(o => o.id === orderId);
    assert.equal(placed.bigOrderDecision.isBigOrder, false);
    assert.equal(placed.bigOrderDecision.products[0].orderedQuantity, 999);
  }

  // 5. Non-preview checkouts retain per-group behavior with either value of bigOrders.enabled.
  // First verify with designPreview disabled AND bigOrders.enabled=true:
  store.settings.designPreview = { enabled: false };
  store.settings.bigOrders = { enabled: true };
  // 5a. Split 500 + 500 flyers across two shops: each group is below 1,000, so neither is flagged.
  const legacySplit = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + legacySplit.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + legacySplit.id + '/lines', { catalogItemId: 'item_replacement', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  const legacySplitRes = await post('/me/carts/' + legacySplit.id + '/checkout', payment());
  for (const { orderId } of legacySplitRes.basket.groups) {
    const placed = store.orders.find(o => o.id === orderId);
    assert.equal(placed.bigOrder, undefined);
    assert.equal(placed.bigOrderDecision, undefined);
  }
  // 5b. Separate deliveries of 500 + 500 flyers at the same shop: neither group is flagged.
  const legacySeparate = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + legacySeparate.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + legacySeparate.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline2, separateDelivery: true });
  const legacySeparateRes = await post('/me/carts/' + legacySeparate.id + '/checkout', payment());
  for (const { orderId } of legacySeparateRes.basket.groups) {
    const placed = store.orders.find(o => o.id === orderId);
    assert.equal(placed.bigOrder, undefined);
    assert.equal(placed.bigOrderDecision, undefined);
  }
  // 5c. 1,000 flyers at shop A + 1 brochure at shop B: only the flyers order is flagged, not the brochure order.
  const legacyMixed = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + legacyMixed.id + '/lines', { catalogItemId: 'item_supplier', quantity: 1000, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + legacyMixed.id + '/lines', { catalogItemId: 'item_replacement_brochures', quantity: 1, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  const legacyMixedRes = await post('/me/carts/' + legacyMixed.id + '/checkout', payment());
  const flyersOrder = store.orders.find(o => o.id === legacyMixedRes.basket.groups[0].orderId);
  const brochureOrder = store.orders.find(o => o.id === legacyMixedRes.basket.groups[1].orderId);
  assert.equal(flyersOrder.bigOrder.triggers.length, 1);
  assert.equal(flyersOrder.bigOrder.triggers[0].serviceId, 'ap_flyers');
  assert.equal(flyersOrder.bigOrder.triggers[0].orderedQuantity, 1000);
  assert.equal(flyersOrder.bigOrderDecision, undefined);
  assert.equal(brochureOrder.bigOrder, undefined);
  assert.equal(brochureOrder.bigOrderDecision, undefined);

  // 5d. Unenrolled regular user while designPreview.enabled=true and bigOrders.enabled=true also keeps per-group behavior.
  store.settings.designPreview = { enabled: true };
  store.settings.bigOrders = { enabled: true };
  roster.delete('client');
  try {
    const unenrolled = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
    await post('/me/carts/' + unenrolled.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
    await post('/me/carts/' + unenrolled.id + '/lines', { catalogItemId: 'item_replacement', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
    const unenrolledRes = await post('/me/carts/' + unenrolled.id + '/checkout', payment());
    for (const { orderId } of unenrolledRes.basket.groups) {
      const placed = store.orders.find(o => o.id === orderId);
      assert.equal(placed.bigOrder, undefined);
      assert.equal(placed.bigOrderDecision, undefined);
    }
  } finally {
    roster.add('client');
  }

  // 5e. Non-preview with bigOrders.enabled=false: neither split nor 1,000+1 is flagged.
  store.settings.designPreview = { enabled: false };
  store.settings.bigOrders = { enabled: false };
  const legacyOff = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + legacyOff.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  await post('/me/carts/' + legacyOff.id + '/lines', { catalogItemId: 'item_replacement', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 });
  const legacyOffRes = await post('/me/carts/' + legacyOff.id + '/checkout', payment());
  for (const { orderId } of legacyOffRes.basket.groups) {
    const placed = store.orders.find(o => o.id === orderId);
    assert.equal(placed.bigOrder, undefined);
    assert.equal(placed.bigOrderDecision, undefined);
  }

  // 5f. Non-preview skips cart-wide preflight, preserving original per-group validation order and exceptions.
  const orderCheck = (await post('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  await post('/me/carts/' + orderCheck.id + '/lines', { catalogItemId: 'item_supplier', quantity: 500, optionIds: [], dropoff, deadline: deadline1 });
  await post('/me/carts/' + orderCheck.id + '/lines', { catalogItemId: 'item_replacement', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline2 });
  // Make the second group's listing stale while the first (earlier deadline) group is missing artwork.
  const replacementItem = store.catalogItems.find(i => i.id === 'item_replacement');
  const prevActive = replacementItem.active;
  replacementItem.active = false;
  try {
    // Non-preview runs group 1 first -> artwork_required (no preflight checking group 2 first).
    await assert.rejects(post('/me/carts/' + orderCheck.id + '/checkout', payment()),
      err => err.code === 'artwork_required' && err.status === 409);
    // Re-enabling designPreview for the enrolled tester runs cart-wide preflight -> catalog_item_stale.
    store.settings.designPreview = { enabled: true };
    await assert.rejects(post('/me/carts/' + orderCheck.id + '/checkout', payment()),
      err => err.code === 'catalog_item_stale' && err.status === 409);
  } finally {
    replacementItem.active = prevActive;
  }
});

test('preview access never delegates policy edits to a role, a PIN worker or an unconfigured owner', async () => {
  const { database, roster, store } = await trial();
  roster.add('admin');
  const previous = process.env.GRIDGO_CEO_USER_ID;
  try {
    delete process.env.GRIDGO_CEO_USER_ID;
    const write = user => routeBigOrders({ database, store, user, req: { method: 'PATCH', headers: {} },
      url: new URL('http://api.test/ops/big-order-limits/ap_flyers/preview') });
    await assert.rejects(write(actors.admin), { status: 403 });
    process.env.GRIDGO_CEO_USER_ID = 'ops';
    await assert.rejects(write(actors.ops), { status: 403 });
    await assert.rejects(write(actors.admin), { status: 403 });
    process.env.GRIDGO_CEO_USER_ID = 'admin';
    await assert.rejects(write({ ...actors.admin, actorPinStaffId: 'worker' }), { status: 404 });
    await assert.rejects(write({ ...actors.admin, actorUserId: 'different' }), { status: 404 });
    roster.delete('admin');
    await assert.rejects(write(actors.admin), { status: 404 });
  } finally {
    if (previous === undefined) delete process.env.GRIDGO_CEO_USER_ID;
    else process.env.GRIDGO_CEO_USER_ID = previous;
  }
});

test('newOrderFlow Express deals keep pre-upgrade hash compatibility while structuredSpec stays bound without fallback', async () => {
  for (const enrolled of [false, true]) {
    const { call, store, roster } = await trial();
    store.settings.newOrderFlow = { enabled: true };
    if (!enrolled) roster.delete('client');
    store.supplierServices.push({
      id: 'service_supplier_docs', supplierId: 'supplier', categoryCode: 'document_publication',
      state: 'live', referenceRateMinor: 300, pricingBasis: 'per_page', standardTurnaroundHours: 1,
      turnaroundHours: 1, version: 1, createdAt: AT, updatedAt: AT,
    });
    store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier_docs', formatCode: 'pdf' });
    const doc = await call('supplier', '/me/template-products', {
      addProductsServiceId: 'ap_document_printing', readyTime: 15,
      prices: [{ optionKey: 'bw.a4', priceMinor: 300 }],
    });
    await call('ops', '/ops/catalog-reviews/' + doc.item.id + '/decision', { expectedVersion: doc.item.version, status: 'approved' });
    const reqBody = {
      target: 'shop', serviceId: 'ap_document_printing', supplierId: 'supplier',
      specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' }, quantity: 1, fileIds: ['art'],
      date: '2026-10-14', addressId: null,
    };
    const { deal } = await call('client', '/me/order-flow/requests', reqBody, 'exp-req');
    const row = store.orderFlowRequests.find(r => r.id === deal.id);
    assert.equal(row.job.structuredSpec, undefined);
    // Compute exact 0f2e500-format hash (without structuredSpec/optionIds even though Express line has size and sides).
    const job = prepareJob(store, actors.client, row.input, AT);
    const priced = priceJob(store, job, row.selection, id);
    assert.ok(priced.lines[0].structuredSpec?.size, 'Express line populates structuredSpec.size');
    assert.ok(priced.lines[0].structuredSpec?.sides, 'Express line populates structuredSpec.sides');
    const legacyHash = approvalSnapshotSha256({
      itemId: priced.itemId, itemVersion: priced.itemVersion, destination: priced.destination,
      listed: priced.listed, shopPoint: priced.shopPoint,
      schedule: priced.lines[0].serviceFeeSnapshot?.schedule,
      items: priced.payment.items, total: priced.payment.totalMinor, due: priced.payment.dueMinor,
    });
    assert.equal(row.original, legacyHash);
    // Simulate a pre-upgrade deal in flight with legacy hash stored in row.original.
    row.original = legacyHash;
    const accepted = await call('supplier', '/supplier/order-flow/requests/' + deal.id + '/reply', {
      expectedVersion: 1, action: 'accept', fileChecked: true,
    }, 'exp-accept');
    assert.equal(accepted.deal.status, 'agreed');
    assert.equal(row.binding, legacyHash);
    // Simulate a pre-upgrade agreed deal in flight with legacy hash stored in row.binding.
    row.binding = legacyHash;
    const clientDeal = (await call('client', '/me/order-flow/requests/' + deal.id)).deal;
    const out = await call('client', '/me/order-flow/requests/' + deal.id + '/checkout', {
      expectedVersion: clientDeal.version, payment: { method: 'qr' },
      looksRight: true, expressConfirmation: clientDeal.payment.expressConfirmation,
    }, 'exp-checkout');
    assert.equal(out.express, true);
    assert.ok(out.orderId);
  }

  // Admin request WITH structuredSpec MUST bind structuredSpec and optionIds with NO fallback to un-specced hash.
  const { call, store } = await trial();
  const flyerItem = store.catalogItems.find(i => i.supplierId === 'supplier' && i.templateData?.addProductsServiceId === 'ap_flyers');
  const paperGroup = { id: 'grp_bind_paper', catalogItemId: flyerItem.id, name: 'Paper', kind: 'addon', required: false, selectionMode: 'single', sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT };
  const matteOpt = { id: 'opt_bind_matte', optionGroupId: paperGroup.id, label: 'Matte 150gsm', priceModifierMinor: 0, priceMultiplierBps: null, specBinding: { fieldCode: 'material', value: 'Matte 150gsm' }, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT };
  const glossyOpt = { id: 'opt_bind_glossy', optionGroupId: paperGroup.id, label: 'Glossy 130gsm', priceModifierMinor: 0, priceMultiplierBps: null, specBinding: { fieldCode: 'material', value: 'Glossy 130gsm' }, active: true, sortOrder: 1, createdAt: AT, updatedAt: AT };
  store.catalogOptionGroups.push(paperGroup);
  store.catalogOptions.push(matteOpt, glossyOpt);
  if (flyerItem.approvedSnapshot) {
    flyerItem.approvedSnapshot.optionGroups = [...(flyerItem.approvedSnapshot.optionGroups || []), structuredClone(paperGroup)];
    flyerItem.approvedSnapshot.options = [...(flyerItem.approvedSnapshot.options || []), structuredClone(matteOpt), structuredClone(glossyOpt)];
  }
  const { deal } = await call('client', '/me/order-flow/requests', {
    target: 'admin', serviceId: 'ap_flyers', specs: { box: 'a6.one_side' }, quantity: 1000,
    fileIds: ['art'], need: 'Matte flyers', date: '2026-10-14',
    structuredSpec: { material: 'Matte 150gsm' },
  }, 'spec-req');
  await call('ops', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });
  const offered = await call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  }, 'spec-offer');
  const row = store.orderFlowRequests.find(r => r.id === deal.id);
  const originalBinding = row.binding;
  // Replacing binding with a legacy (un-specced) hash must be rejected — no fallback!
  const job = prepareJob(store, actors.client, row.input, AT, false, null, true);
  job.limit = row.bigOrderDecision;
  const priced = priceJob(store, job, { ...row.selection, schedule: row.schedule, readyAt: row.readyAt }, id);
  const unspeccedHash = approvalSnapshotSha256({
    itemId: priced.itemId, itemVersion: priced.itemVersion, destination: priced.destination,
    listed: priced.listed, shopPoint: priced.shopPoint,
    schedule: priced.lines[0].serviceFeeSnapshot?.schedule,
    items: priced.payment.items, total: priced.payment.totalMinor, due: priced.payment.dueMinor,
  });
  assert.notEqual(originalBinding, unspeccedHash);
  row.binding = unspeccedHash;
  await assert.rejects(call('client', '/me/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 2, action: 'accept', offerId: offered.deal.events[0].id,
  }, 'spec-accept-fallback'), { status: 409, code: 'order_flow_changed' });
  row.binding = originalBinding;
  // Mutating structuredSpec to a same-price option must also be rejected — no silent spec drift!
  row.input.structuredSpec = { material: 'Glossy 130gsm' };
  await assert.rejects(call('client', '/me/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 2, action: 'accept', offerId: offered.deal.events[0].id,
  }, 'spec-accept-drift'), { status: 409, code: 'order_flow_changed' });
  // Restoring original spec allows accept and checkout.
  row.input.structuredSpec = { material: 'Matte 150gsm' };
  await call('client', '/me/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 2, action: 'accept', offerId: offered.deal.events[0].id,
  }, 'spec-accept-ok');
  const checkedOut = await call('client', '/me/order-flow/requests/' + deal.id + '/checkout', {
    expectedVersion: 3, payment: { method: 'qr' },
  }, 'spec-checkout-ok');
  assert.ok(checkedOut.orderId);
});

test('multi-line sourceCart safely hands off identical split lines, rejects dissimilar jobs or option loss, and preserves edited lines', async () => {
  const { call, store, database, roster, line } = await twoTables();
  const matchPost = async (actor, path, body, method = 'POST') => (await routeOrderMatch({
    store, database, user: actors[actor], id, req: { method, headers: {} }, now: () => AT,
    readBody: async () => structuredClone(body), url: new URL(path, 'http://api.test'),
  })).body;
  const dropoff = { lat: 7.07, lng: 125.61, label: 'Destination' };
  const dropoff2 = { lat: 7.09, lng: 125.63, label: 'Other destination' };
  const deadline1 = '2026-10-14T06:00:00.000Z';
  const deadline2 = '2026-10-16T06:00:00.000Z';
  store.files.push({
    fileId: 'art2', ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'private/art2.pdf',
    detectedContentType: 'application/pdf', originalFilename: 'other.pdf', size: 100, createdAt: AT,
    detected: { pageCount: 4 }, artworkCheck: { status: 'passed' }, references: [],
  });
  store.catalogItems.push({
    ...store.catalogItems.find(i => i.id === 'item_replacement'),
    id: 'item_replacement_brochures', subcategoryCode: 'brochures', name: 'Standard brochure',
  });
  store.catalogItemPhotos.push({ catalogItemId: 'item_replacement_brochures', fileId: 'photo_replacement', sortOrder: 0, createdAt: AT });

  // Add Paper options to both shops' table listings, plus an Extra option the request cannot carry.
  const flyerItem = store.catalogItems.find(i => i.supplierId === 'supplier' && i.templateData?.addProductsServiceId === 'ap_flyers');
  const addOpt = (item, gid, name, oid, label, binding = null) => {
    const g = store.catalogOptionGroups.find(x => x.id === gid)
      || (() => { const row = { id: gid, catalogItemId: item.id, name, kind: 'addon', required: false, selectionMode: 'single', sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT }; store.catalogOptionGroups.push(row); return row; })();
    const o = { id: oid, optionGroupId: g.id, label, priceModifierMinor: 0, priceMultiplierBps: null, ...(binding ? { specBinding: binding } : {}), active: true, sortOrder: 0, createdAt: AT, updatedAt: AT };
    store.catalogOptions.push(o);
    if (item.approvedSnapshot) {
      if (!item.approvedSnapshot.optionGroups?.some(x => x.id === g.id)) item.approvedSnapshot.optionGroups = [...(item.approvedSnapshot.optionGroups || []), structuredClone(g)];
      item.approvedSnapshot.options = [...(item.approvedSnapshot.options || []), structuredClone(o)];
    }
    return o;
  };
  const secondItem = store.catalogItems.find(i => i.supplierId === 'replacement' && i.templateData?.addProductsServiceId === 'ap_flyers');
  const supMatte = addOpt(flyerItem, 'grp_ml_sup_paper', 'Paper', 'opt_ml_sup_matte', 'Matte 150gsm', { fieldCode: 'material', value: 'Matte 150gsm' });
  const supExtra = addOpt(flyerItem, 'grp_ml_sup_extra', 'Extras', 'opt_ml_sup_corner', 'Corner rounding');
  const repMatte = addOpt(secondItem, 'grp_ml_rep_paper', 'Paper', 'opt_ml_rep_matte', 'Matte 150gsm', { fieldCode: 'material', value: 'Matte 150gsm' });
  const repGlossy = addOpt(secondItem, 'grp_ml_rep_paper', 'Paper', 'opt_ml_rep_glossy', 'Glossy 130gsm', { fieldCode: 'material', value: 'Glossy 130gsm' });

  const base = '/me/order-flow/requests';
  const job = {
    target: 'admin', serviceId: 'ap_flyers', specs: { box: 'a6.one_side' }, quantity: 1000,
    fileIds: ['art'], need: '1,000 matte flyers', date: '2026-10-14',
  };

  // Shape rejections for invalid multi-line sourceCart payloads.
  for (const bad of [
    { cartId: 'c', lineId: 'l1', lineIds: ['l1'], cartVersion: 1 },
    { cartId: 'c', lineIds: [], cartVersion: 1 },
    { cartId: 'c', lineIds: ['l1', 'l1'], cartVersion: 1 },
    { cartId: 'c', cartVersion: 1 },
  ]) {
    await assert.rejects(call('client', base, { ...job, sourceCart: bad }), { status: 400, code: 'invalid_source_cart' });
  }

  // Incompatible multi-line cases must all fail with 409 source_cart_lines_incompatible.
  const makePair = async (lineA, lineB) => {
    const c = (await matchPost('client', '/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
    const c1 = (await matchPost('client', `/me/carts/${c.id}/lines`, lineA)).cart;
    const c2 = (await matchPost('client', `/me/carts/${c.id}/lines`, lineB)).cart;
    return { cartId: c.id, lineIds: c2.lines.map(l => l.id), cartVersion: c2.version };
  };
  const withPaper = (shop, ...papers) => {
    const row = line(shop, 'a6.one_side', { deadline: deadline1 });
    return { ...row, optionIds: [...row.optionIds, ...papers.map(o => o.id)] };
  };
  const baseA = withPaper('supplier', supMatte), baseB = withPaper('replacement', repMatte);

  for (const [label, sc, overrideJob, expectedReason] of [
    ['different files', await makePair(baseA, { ...baseB, artworkFileId: 'art2' }), {}, 'artwork_mismatch'],
    ['different specs', await makePair(baseA, withPaper('replacement', repGlossy)), {}, 'spec_mismatch'],
    ['unpreserved option', await makePair(withPaper('supplier', supMatte, supExtra), baseB), {}, 'unpreserved_options'],
    ['caller drops derived option', await makePair(baseA, baseB), { structuredSpec: { size: 'A6' } }, 'unpreserved_options'],
    ['mismatched quantity', await makePair(baseA, { ...baseB, quantity: 6 }), {}, 'quantity_mismatch'],
    ['different deadlines', await makePair(baseA, { ...baseB, deadline: deadline2 }), {}, 'deadline_mismatch'],
    ['different dropoffs', await makePair(baseA, { ...baseB, dropoff: dropoff2 }), {}, 'fulfillment_mismatch'],
    ['different products', await makePair(baseA, { catalogItemId: 'item_replacement_brochures', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: deadline1 }), {}, 'product_mismatch'],
  ]) {
    await assert.rejects(
      call('client', base, { ...job, ...overrideJob, sourceCart: sc }),
      err => err.status === 409 && err.code === 'source_cart_lines_incompatible' && err.details?.reason === expectedReason,
      `expected ${expectedReason} for ${label}`,
    );
  }

  // Happy path: 5 + 5 packs of 100 matching flyers across two shops + 1 unrelated 200-piece line in the same cart.
  const cart = (await matchPost('client', '/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  const c1 = (await matchPost('client', `/me/carts/${cart.id}/lines`, baseA)).cart;
  const l1 = c1.lines[0];
  const c2 = (await matchPost('client', `/me/carts/${cart.id}/lines`, baseB)).cart;
  const l2 = c2.lines.find(l => l.id !== l1.id);
  const c3 = (await matchPost('client', `/me/carts/${cart.id}/lines`, {
    catalogItemId: 'item_replacement_brochures', quantity: 200, optionIds: [], artworkFileId: 'art2', dropoff, deadline: deadline1,
  })).cart;
  const l3 = c3.lines.find(l => l.id !== l1.id && l.id !== l2.id);

  const sc = { cartId: cart.id, lineIds: [l1.id, l2.id], cartVersion: c3.version };
  const { deal } = await call('client', base, { ...job, sourceCart: sc }, 'ml-submit-1');
  const path = base + '/' + deal.id;
  assert.deepEqual(deal.structuredSpec, { material: 'Matte 150gsm' });
  assert.deepEqual((await call('client', path + '?include=request')).request.sourceCart, sc);

  // Edit unrelated line l3 -> bumps cart.version; retry across changed cartVersion and without sourceCart still resumes the same deal.
  const vBeforePatch = store.carts.find(c => c.id === cart.id).version;
  await matchPost('client', `/me/carts/${cart.id}/lines/${l3.id}`, { quantity: 250 }, 'PATCH');
  const vAfterPatch = store.carts.find(c => c.id === cart.id).version;
  assert.equal(vAfterPatch, vBeforePatch + 1);
  assert.equal((await call('client', base, { ...job, sourceCart: { ...sc, cartVersion: vAfterPatch } }, 'ml-retry-bumped')).deal.id, deal.id);
  assert.equal((await call('client', base, job, 'ml-retry-nosrc')).deal.id, deal.id);
  assert.equal(store.orderFlowRequests.length, 1);

  // Offer, accept, checkout -> BOTH unchanged lines removed, l3 kept, cart.version bumped once.
  await call('ops', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });
  const offer = await call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  });
  await call('client', path + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  const out = await call('client', path + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } }, 'ml-checkout');
  assert.ok(out.orderId);
  assert.deepEqual(store.cartLines.filter(l => l.cartId === cart.id).map(l => [l.id, l.quantity]), [[l3.id, 250]]);
  assert.equal(store.carts.find(c => c.id === cart.id).version, vAfterPatch + 1);
  assert.deepEqual((await call('client', path + '?include=request')).request.sourceCart, {
    ...sc, removedLineIds: [l1.id, l2.id], removedAt: AT,
  });

  // Partial edit safety: if one of the two linked lines is edited before checkout, only the unchanged line is removed.
  const cart2 = (await matchPost('client', '/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  const d1 = (await matchPost('client', `/me/carts/${cart2.id}/lines`, baseA)).cart;
  const a1 = d1.lines[0];
  const d2 = (await matchPost('client', `/me/carts/${cart2.id}/lines`, baseB)).cart;
  const a2 = d2.lines.find(l => l.id !== a1.id);
  const { deal: deal2 } = await call('client', base, {
    ...job, sourceCart: { cartId: cart2.id, lineIds: [a1.id, a2.id], cartVersion: d2.version },
  }, 'ml-partial-submit');
  await matchPost('client', `/me/carts/${cart2.id}/lines/${a2.id}`, { quantity: 4 }, 'PATCH');
  await call('ops', '/ops/big-orders/' + deal2.id + '/assign', { expectedVersion: 1 });
  const offer2 = await call('ops', '/ops/order-flow/requests/' + deal2.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  });
  await call('client', base + '/' + deal2.id + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer2.deal.events[0].id });
  await call('client', base + '/' + deal2.id + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } }, 'ml-partial-checkout');
  assert.deepEqual(store.cartLines.filter(l => l.cartId === cart2.id).map(l => [l.id, l.quantity]), [[a2.id, 4]]);
  assert.deepEqual((await call('client', base + '/' + deal2.id + '?include=request')).request.sourceCart.removedLineIds, [a1.id]);

  // A request sent without sourceCart resumes on a repeat linked to the same plain job. A line with its own paper is another job.
  roster.add('other');
  const foreignCart = (await matchPost('other', '/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline1 })).cart;
  const cart3 = (await matchPost('client', '/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: deadline2 })).cart;
  const e1 = (await matchPost('client', `/me/carts/${cart3.id}/lines`, { ...line('supplier', 'a6.one_side', { deadline: deadline2 }), quantity: 10 })).cart;
  const { deal: deal3 } = await call('client', base, job, 'dup-no-src-first');
  const dupWithSrc = await call('client', base, {
    ...job, sourceCart: { cartId: cart3.id, lineId: e1.lines[0].id, cartVersion: e1.version },
  }, 'dup-with-src-second');
  assert.equal(dupWithSrc.deal.id, deal3.id);
  assert.equal((await call('client', base + '/' + deal3.id + '?include=request')).request.sourceCart, undefined);
  const e2 = (await matchPost('client', `/me/carts/${cart3.id}/lines`, { ...baseA, quantity: 10, deadline: deadline2 })).cart;
  const matte = await call('client', base, {
    ...job, sourceCart: { cartId: cart3.id, lineId: e2.lines.find(l => l.id !== e1.lines[0].id).id, cartVersion: e2.version },
  }, 'matte-with-src');
  assert.notEqual(matte.deal.id, deal3.id);
  assert.deepEqual(matte.deal.structuredSpec, { material: 'Matte 150gsm' });
  await assert.rejects(call('client', base, {
    ...job, sourceCart: { cartId: foreignCart.id, lineId: e1.lines[0].id, cartVersion: foreignCart.version },
  }, 'dup-foreign-cart'), { status: 404, code: 'source_cart_not_found' });
});

test('moved big Express order stays in Admin queue and big-order printer cards omit cash', async () => {
  const { call, store } = await trial();
  store.settings.cash = { enabled: true, limitMinor: 150000 };
  store.settings.newOrderFlow = { enabled: true };
  store.supplierServices.push({
    id: 'service_supplier_docs', supplierId: 'supplier', categoryCode: 'document_publication',
    state: 'live', referenceRateMinor: 100, pricingBasis: 'per_page', standardTurnaroundHours: 1,
    turnaroundHours: 1, version: 1, createdAt: AT, updatedAt: AT,
  });
  store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier_docs', formatCode: 'pdf' });
  store.supplierProfiles.find(p => p.userId === 'supplier').verified = true;
  const doc = await call('supplier', '/me/template-products', {
    addProductsServiceId: 'ap_document_printing', readyTime: 15,
    prices: [{ optionKey: 'bw.a4', priceMinor: 100 }],
  });
  await call('ops', '/ops/catalog-reviews/' + doc.item.id + '/decision', { expectedVersion: doc.item.version, status: 'approved' });
  const dropoff = { lat: 7.065, lng: 125.605, label: 'Dropoff' };

  const clientUser = store.users.find(u => u.id === 'client');
  store.supplierProfiles.find(p => p.userId === 'supplier').verificationStatus = 'verified';
  store.supplierVerificationLedger ||= [];
  store.supplierVerificationLedger.push({ id: 'sv_1', supplierId: 'supplier', status: 'verified', createdAt: AT });
  // Point #4: quoteExpressShop respects decision.isBigOrder -> omits cash on big-order printer cards.
  const quoteBody = {
    acceptFirst: true, productType: 'documents', fulfillmentMode: 'delivery', dropoff, location: dropoff,
    files: [{ fileId: 'art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }],
  };
  const smallCards = quotedExpressPrinters(store, clientUser, quoteBody, AT, {
    decision: { isBigOrder: false, triggers: [], products: [] },
  });
  assert.deepEqual(smallCards.shops.find(s => s.supplierId === 'supplier').paymentMethods, ['cash', 'qr_ph']);
  const bigCards = quotedExpressPrinters(store, clientUser, quoteBody, AT, {
    decision: { isBigOrder: true, triggers: [{ serviceId: 'ap_document_printing', orderedQuantity: 1000, limitQuantity: 1000, limitUnit: 'pages' }], products: [] },
  });
  assert.deepEqual(bigCards.shops.find(s => s.supplierId === 'supplier').paymentMethods, ['qr_ph']);

  // Point #3: performMove preserves order.bigOrder (and staff assignment/notes) so the moved big Express order stays in /ops/big-orders.
  const { deal } = await call('client', '/me/order-flow/requests', {
    target: 'admin', serviceId: 'ap_document_printing',
    specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' }, quantity: 250,
    fileIds: ['art'], need: '1,000 pages urgent', date: '2026-10-14',
  }, 'big-exp-req');
  await call('ops', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });
  await call('ops', '/ops/big-orders/' + deal.id + '/notes', { expectedVersion: 2, note: 'Coordinating with shop' });
  const offer = await call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 1, action: 'offer', readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier',
    addressId: null, fileChecked: true, shopConfirmed: true,
  });
  const agreed = await call('client', '/me/order-flow/requests/' + deal.id + '/reply', {
    expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id,
  });
  const { orderId } = await call('client', '/me/order-flow/requests/' + deal.id + '/checkout', {
    expectedVersion: 3, payment: { method: 'qr' },
    looksRight: true, expressConfirmation: agreed.deal.payment.expressConfirmation,
  });
  const originalOrder = store.orders.find(o => o.id === orderId);
  assert.equal(originalOrder.bigOrder.assignedAdminId, 'ops');
  assert.equal(originalOrder.bigOrder.notes.length, 1);
  // Move the big Express order via resendExpressReplacement (which calls moveTo -> performMove).
  const movedOrder = resendExpressReplacement(store, originalOrder, {
    index: 0,
    file: { fileId: 'art', copies: 250, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] },
  }, { at: AT, id, actorId: 'client', actorRole: 'client' });
  assert.notEqual(movedOrder.id, originalOrder.id);
  assert.deepEqual(movedOrder.bigOrderDecision, originalOrder.bigOrderDecision);
  assert.deepEqual(movedOrder.bigOrder, originalOrder.bigOrder);
  const inProgress = await call('ops', '/ops/big-orders?tab=in_progress');
  assert.ok(inProgress.items.some(item => item.orderId === movedOrder.id), 'moved big Express order must remain in Admin big orders queue');
});

const requests = '/me/order-flow/requests';
const dropoff = { lat: 7.07, lng: 125.61, label: 'Destination' };
const lineDeadline = '2026-10-12T06:00:00.000Z';
const refused = reason => err => err.status === 409 && err.code === 'source_cart_lines_incompatible' && err.details?.reason === reason;
const cartCaller = ({ store, database }) => async (path, body, method = 'POST') => (await routeOrderMatch({
  store, database, user: actors.client, id, req: { method, headers: {} }, now: () => AT,
  readBody: async () => structuredClone(body), url: new URL(path, 'http://api.test'),
})).body.cart;

/** Two shops selling one product, flyers unless named, from the shared table in packs of 100. */
async function twoTables(service = 'ap_flyers', keys = ['a6.one_side', 'a6.two_sides', 'a5.one_side']) {
  const context = await trial(service === 'ap_flyers' ? keys : undefined);
  const { call, store } = context, cart = cartCaller(context);
  for (const shop of service === 'ap_flyers' ? ['replacement'] : ['supplier', 'replacement']) {
    const { item } = await call(shop, '/me/template-products', { addProductsServiceId: service,
      readyTime: '2_3_days', unit: { code: service === 'ap_flyers' ? 'pack' : 'box', packQty: 100 }, prices: keys.map(optionKey => ({ optionKey, priceMinor: 31000 })) });
    await call('ops', '/ops/catalog-reviews/' + item.id + '/decision', { expectedVersion: item.version, status: 'approved' });
  }
  const line = (shop, key, extra = {}) => {
    const item = store.catalogItems.find(i => i.supplierId === shop && i.templateData?.addProductsServiceId === service);
    const [optionId] = Object.entries(item.templateData.optionKeys).find(([, value]) => value === key);
    return { catalogItemId: item.id, quantity: 5, optionIds: [optionId], artworkFileId: 'art', dropoff, deadline: lineDeadline, ...extra };
  };
  const basket = async (...lines) => {
    let saved = await cart('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: lineDeadline });
    for (const body of lines) saved = await cart('/me/carts/' + saved.id + '/lines', body);
    return saved;
  };
  const job = { target: 'admin', serviceId: service, specs: { box: keys[0] }, quantity: 1000,
    fileIds: ['art'], need: '1,000 prints', date: '2026-10-14' };
  const send = (saved, change = {}, lines = saved.lines) => call('client', requests, { ...job, ...change,
    sourceCart: { cartId: saved.id, lineIds: lines.map(l => l.id), cartVersion: saved.version } });
  const buy = async (dealId, shop = 'supplier') => {
    await call('ops', '/ops/big-orders/' + dealId + '/assign', { expectedVersion: 1 });
    const offer = await call('ops', '/ops/order-flow/requests/' + dealId + '/reply', { expectedVersion: 1, action: 'offer',
      readyAt: '2026-10-14T06:00:00.000Z', supplierId: shop, addressId: null, fileChecked: true, shopConfirmed: true });
    await call('client', requests + '/' + dealId + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
    const { orderId } = await call('client', requests + '/' + dealId + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } });
    return store.orders.find(o => o.id === orderId);
  };
  return { ...context, cart, line, basket, send, buy, job };
}

test('500 of one table choice at each of two shops become one 1,000 request, and any other choice is refused', async () => {
  const { store, line, basket, send, buy } = await twoTables();
  for (const [first, second, box] of [
    ['a6.one_side', 'a6.two_sides', 'a6.one_side'],
    ['a6.one_side', 'a5.one_side', 'a6.one_side'],
    ['a6.one_side', 'a6.one_side', 'a5.one_side'],
    ['a6.two_sides', 'a6.two_sides', 'a6.one_side'],
  ]) {
    const saved = await basket(line('supplier', first), line('replacement', second));
    await assert.rejects(send(saved, { specs: { box } }), refused('option_mismatch'), [first, second, box].join(' / '));
  }
  // A listing without a table cannot prove it is the same choice, in either order.
  const plain = { catalogItemId: 'item_replacement', quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: lineDeadline };
  await assert.rejects(send(await basket(line('supplier', 'a6.one_side'), plain)), refused('option_mismatch'));
  await assert.rejects(send(await basket(plain, line('supplier', 'a6.one_side'))), refused('option_mismatch'));
  // The binding still tells the choice where the listing's key map does not.
  const keyless = store.catalogItems.find(i => i.supplierId === 'replacement' && i.templateData?.addProductsServiceId === 'ap_flyers');
  const mixed = await basket(line('supplier', 'a6.one_side'), line('replacement', 'a6.two_sides'));
  const saved = [keyless.templateData.optionKeys, keyless.approvedSnapshot?.item?.templateData?.optionKeys];
  keyless.templateData.optionKeys = {};
  if (saved[1]) keyless.approvedSnapshot.item.templateData.optionKeys = {};
  await assert.rejects(send(mixed), refused('option_mismatch'));
  keyless.templateData.optionKeys = saved[0];
  if (saved[1]) keyless.approvedSnapshot.item.templateData.optionKeys = saved[1];
  assert.equal(store.orderFlowRequests.length, 0);

  const other = line('replacement', 'a5.one_side', { quantity: 2 });
  const matching = await basket(line('supplier', 'a6.two_sides'), line('replacement', 'a6.two_sides'), other);
  const { deal } = await send(matching, { specs: { box: 'a6.two_sides' } }, matching.lines.slice(0, 2));
  const order = await buy(deal.id);
  assert.equal(order.bigOrderDecision.products[0].orderedQuantity, 1000);
  assert.equal(store.orderFlowRequests[0].job.specs.box, 'a6.two_sides');
  // The unlinked line stays in the cart.
  assert.deepEqual(store.cartLines.filter(l => l.cartId === matching.id).map(l => l.id), [matching.lines[2].id]);
});

test('a listing without a table choice is never linked, alone or paired, and its cart is left alone', async () => {
  const { call, store, basket, send, buy, job } = await twoTables();
  // Two shops' own flyer listings. The size is in the name and in the shop's own option value.
  const own = (shop, size, suffix, templateData) => {
    const item = { ...store.catalogItems.find(i => i.id === 'item_' + shop), id: `own_${shop}_${suffix}`, name: `${size} flyers`,
      ...(templateData ? { templateData } : {}) };
    const group = { id: 'g_' + item.id, catalogItemId: item.id, name: 'Size', kind: 'spec', required: false, selectionMode: 'single',
      sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT };
    const option = { id: 'o_' + item.id, optionGroupId: group.id, label: size, priceModifierMinor: 0,
      specBinding: { fieldCode: 'size', value: size }, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT };
    store.catalogItems.push(item); store.catalogOptionGroups.push(group); store.catalogOptions.push(option);
    store.catalogItemPhotos.push({ catalogItemId: item.id, fileId: 'photo_' + shop, sortOrder: 0, createdAt: AT });
    return { catalogItemId: item.id, quantity: 500, optionIds: [], artworkFileId: 'art', dropoff, deadline: lineDeadline };
  };
  const a5 = own('supplier', 'A5', 'a5'), a6 = own('replacement', 'A6', 'a6'), alsoA6 = own('supplier', 'A6', 'a6');
  const sized = row => ({ ...row, optionIds: ['o_' + row.catalogItemId] });
  // An older template's own key is not an Add products choice, even when it is spelled the same.
  const older = own('supplier', 'A6', 'older', { templateId: 'older', optionKeys: { o_own_supplier_older: 'a6.one_side' } });

  for (const [label, ...rows] of [
    ['A5 and A6 by name', a5, a6],
    ['the same name', alsoA6, a6],
    ['the same shop-written size', sized(alsoA6), sized(a6)],
    ['one line', { ...a5, quantity: 1000 }],
    ['one line of the requested size', { ...sized(alsoA6), quantity: 1000 }],
    ['an older template', sized(older), sized(a6)],
  ]) {
    const saved = await basket(...rows);
    const before = structuredClone(store);
    await assert.rejects(send(saved), refused('option_mismatch'), label);
    if (rows.length === 1) await assert.rejects(call('client', requests, { ...job,
      sourceCart: { cartId: saved.id, lineId: saved.lines[0].id, cartVersion: saved.version } }), refused('option_mismatch'), label);
    assert.deepEqual(store, before, label + ' must change nothing');
  }

  // The same job sent without a link goes through, and paying for it leaves the cart as it was.
  const saved = await basket(a5, a6);
  const basketNow = () => structuredClone([store.carts.find(c => c.id === saved.id), store.cartLines.filter(l => l.cartId === saved.id)]);
  const before = basketNow();
  const { deal } = await call('client', requests, job);
  assert.equal((await call('client', requests + '/' + deal.id + '?include=request')).request.sourceCart, undefined);
  // A repeat with a link resumes that request without linking the lines.
  assert.equal((await send(saved)).deal.id, deal.id);
  const order = await buy(deal.id);
  assert.equal(order.bigOrderDecision.products[0].orderedQuantity, 1000);
  assert.deepEqual(basketNow(), before);
});

test('one linked line may change quantity only and never removes an unrelated line', async () => {
  const { call, store, line, basket, send, buy, job } = await twoTables();
  store.files.push({ ...store.files.find(f => f.fileId === 'art'), fileId: 'art2', references: [] });
  const one = async (extra, change, reason) => {
    const saved = await basket(line('supplier', 'a6.one_side', extra));
    for (const link of [{ lineId: saved.lines[0].id }, { lineIds: [saved.lines[0].id] }]) {
      await assert.rejects(call('client', requests, { ...job, ...change, sourceCart: { cartId: saved.id, cartVersion: saved.version, ...link } }),
        refused(reason), reason);
    }
  };
  await one({ artworkFileId: 'art2' }, {}, 'artwork_mismatch');
  await one({}, { specs: { box: 'a5.one_side' } }, 'option_mismatch');
  await one({ structuredSpec: { finish: 'Matte' } }, { structuredSpec: null }, 'unpreserved_options');
  await one({ structuredSpec: { corners: 'Rounded' } }, {}, 'unpreserved_options');
  await one({ specialInstructions: 'Trim close' }, { specialInstructions: '' }, 'variant_mismatch');
  assert.equal(store.orderFlowRequests.length, 0);

  // 500 in the cart, 1,000 requested: the note comes along and only this line goes.
  const saved = await basket(line('supplier', 'a6.one_side', { specialInstructions: 'Trim close' }), line('replacement', 'a6.one_side'));
  const { deal } = await send(saved, {}, saved.lines.slice(0, 1));
  assert.equal(store.orderFlowRequests[0].input.specialInstructions, 'Trim close');
  await buy(deal.id);
  assert.deepEqual(store.cartLines.filter(l => l.cartId === saved.id).map(l => l.id), [saved.lines[1].id]);
});

/** Adds one group of options to a shop's flyers, or another service, and returns their IDs by label. */
function addOptions(store, shop, name, labels, bind, { service = 'ap_flyers', price = 0 } = {}) {
  const item = store.catalogItems.find(i => i.supplierId === shop && i.templateData?.addProductsServiceId === service);
  const group = { id: `g_${shop}_${name}`, catalogItemId: item.id, name, kind: 'addon', required: false, selectionMode: 'single',
    sortOrder: 5, version: 1, createdAt: AT, updatedAt: AT };
  const options = labels.map((label, sortOrder) => ({ id: `o_${shop}_${name}_${label}`, optionGroupId: group.id, label, priceModifierMinor: price,
    priceMultiplierBps: null, specBinding: bind?.(label) ?? null, active: true, sortOrder, createdAt: AT, updatedAt: AT }));
  store.catalogOptionGroups.push(group); store.catalogOptions.push(...options);
  if (item.approvedSnapshot) {
    (item.approvedSnapshot.optionGroups ||= []).push(structuredClone(group));
    (item.approvedSnapshot.options ||= []).push(...structuredClone(options));
  }
  return Object.fromEntries(options.map(o => [o.label, o.id]));
}

test('a saved spec that contradicts the selected option is never linked, and nothing changes', async () => {
  for (const bind of [label => ({ fieldCode: 'material', value: label + ' 150gsm', valueCode: label.toUpperCase() }), null]) {
    const { store, cart, line, basket, send } = await twoTables();
    const paper = Object.fromEntries(['supplier', 'replacement'].map(shop => [shop, addOptions(store, shop, 'Paper', ['Matte', 'Glossy'], bind)]));
    const printed = (shop, option, material) => {
      const row = line(shop, 'a6.one_side');
      return { ...row, optionIds: [...row.optionIds, paper[shop][option]], structuredSpec: { material } };
    };
    const matte = bind ? 'Matte 150gsm' : 'Matte';
    const stale = async (saved, lines = saved.lines) => {
      const before = structuredClone(store);
      await assert.rejects(send(saved, {}, lines), refused('spec_mismatch'));
      assert.deepEqual(store, before);
    };
    await stale(await basket(printed('supplier', 'Matte', matte), printed('replacement', 'Glossy', matte)));
    await stale(await basket(printed('supplier', 'Glossy', matte), printed('replacement', 'Glossy', matte)));

    // Changing only the option leaves the old saved spec behind.
    const good = await basket(printed('supplier', 'Matte', matte), printed('replacement', 'Matte', matte));
    const second = good.lines.find(l => l.optionIds.includes(paper.replacement.Matte));
    const optionIds = second.optionIds.map(o => (o === paper.replacement.Matte ? paper.replacement.Glossy : o));
    const edited = await cart(`/me/carts/${good.id}/lines/${second.id}`, { optionIds }, 'PATCH');
    await stale(edited);
    await stale(edited, edited.lines.filter(l => l.id === second.id));
  }
});

test('a saved spec that agrees with its option, or is empty, still links', async () => {
  const { store, line, basket, send } = await twoTables();
  const bind = label => ({ fieldCode: 'material', value: label + ' 150gsm', valueCode: label.toUpperCase() });
  const paper = addOptions(store, 'supplier', 'Paper', ['Matte', 'Glossy'], bind);
  // The group name fits material and finish, but the paper option owns material.
  const coat = addOptions(store, 'supplier', 'Paper finish', ['Satin'], null);
  const links = async (options, structuredSpec) => {
    const row = line('supplier', 'a6.one_side');
    const saved = await basket({ ...row, optionIds: [...row.optionIds, ...options], structuredSpec });
    assert.equal((await send(saved)).deal.status, 'waiting', JSON.stringify(structuredSpec));
    store.orderFlowRequests.length = 0;
  };
  for (const material of ['Matte 150gsm', 'matte 150 GSM', 'MATTE', '', undefined]) await links([paper.Matte], { size: '', material });
  await links([coat.Satin], { material: '', finish: 'Satin' });
  await links([coat.Satin], { material: 'Card', finish: 'Satin' });
  await links([], { material: 'Card' });
});

/** One flyers line at the first shop with the first option of each `[group, labels, bind?]`, in both catalogue and pick orders. */
async function eachOrder(groups, run) {
  for (const catalogue of [groups, [...groups].reverse()]) {
    for (const reversed of [false, true]) {
      const context = await twoTables();
      const chosen = catalogue.map(([name, labels, bind]) => addOptions(context.store, 'supplier', name, labels, bind)[labels[0]]);
      if (reversed) chosen.reverse();
      const row = context.line('supplier', 'a6.one_side', { quantity: 10 });
      const body = { ...row, optionIds: reversed ? [...chosen, ...row.optionIds] : [...row.optionIds, ...chosen] };
      await run(context, body, `${catalogue.map(([name]) => name).join(' + ')}${reversed ? ', reversed' : ''}`);
    }
  }
}

test('each chosen option reaches the order in its own field, whatever the group order', async () => {
  const bound = label => ({ fieldCode: 'material', value: label });
  for (const [groups, spec] of [
    [[['Paper', ['Matte', 'Glossy']], ['Fold', ['Half fold', 'Trifold']]], { material: 'Matte', finish: 'Half fold' }],
    // Equal words in two fields are still two options.
    [[['Paper', ['Matte', 'Glossy']], ['Paper finish', ['Matte', 'Glossy']]], { material: 'Matte', finish: 'Matte' }],
    [[['Paper', ['Matte', 'Glossy'], bound], ['Paper coating', ['Matte', 'Glossy']]], { material: 'Matte', finish: 'Matte' }],
    [[['Paper size', ['A6 trim', 'A6 bleed']], ['Material', ['Card', 'Bond']]], { size: 'A6 trim', material: 'Card' }],
    [[['Material finish', ['Satin']], ['Print sides', ['Two sides']], ['Paper size', ['A6 trim']], ['Paper stock', ['Card']]],
      { finish: 'Satin', sides: 'Two sides', size: 'A6 trim', material: 'Card' }],
  ]) {
    await eachOrder(groups, async ({ store, basket, send, buy }, body, label) => {
      const saved = await basket(body);
      const { deal } = await send(saved);
      assert.deepEqual(deal.structuredSpec, spec, label);
      const order = await buy(deal.id);
      assert.deepEqual(store.cartLines.filter(l => l.cartId === saved.id), [], label);
      Object.assign(order, { state: 'supplier_assigned', fileCheck: { ...order.fileCheck, status: 'passed' } });
      const [made] = publicOrderFor(order, actors.supplier, store).productionItems;
      for (const [field, value] of Object.entries(spec)) assert.equal(made.structuredSpec[field], value, label);
      assert.deepEqual(made.options.filter(o => o.groupName !== 'Option').map(o => [o.groupName, o.label]).sort(),
        groups.map(([name, [first]]) => [name, first]).sort(), label);
    });
  }
});

test('an option the request cannot carry exactly refuses the link and leaves the cart alone', async () => {
  for (const groups of [
    [['Paper finish', ['Matte']], ['Fold', ['Half fold']]],
    [['Paper coating', ['Gloss']], ['Lamination', ['Matte']]],
    // The same words from two groups are still two choices.
    [['Finish', ['Matte']], ['Lamination', ['Matte']]],
    [['Paper', ['Card']], ['Stock', ['Bond']]],
    [['Paper size', ['A6 trim']], ['Format', ['Portrait']]],
    [['Paper', ['Matte']], ['Extras', ['Corner rounding']]],
    // Two possible fields, a colour, and words too long for a spec.
    [['Lamination sides', ['Both sides']]],
    [['Paper colour', ['Blue']]],
    [['Print sides', ['Full colour'], label => ({ fieldCode: 'color_mode', value: label })]],
    [['Paper', ['x'.repeat(81)]]],
  ]) {
    await eachOrder(groups, async ({ store, basket, send }, body, label) => {
      const saved = await basket(body);
      const before = structuredClone(store);
      await assert.rejects(send(saved), refused('unpreserved_options'), label);
      assert.deepEqual(store, before, label);
      // A spec typed for one of them does not excuse the other.
      const typed = await basket({ ...body, structuredSpec: { finish: 'Matte' } });
      await assert.rejects(send(typed), refused('unpreserved_options'), label);
    });
  }
});

test('an option another group also offers is refused, because an offer could pick the other one', async () => {
  const { store, line, basket, send } = await twoTables();
  addOptions(store, 'supplier', 'Finish', ['Matte', 'Gloss']);
  const { Matte, Silk } = addOptions(store, 'supplier', 'Lamination', ['Matte', 'Silk']);
  const pick = option => { const row = line('supplier', 'a6.one_side'); return { ...row, optionIds: [...row.optionIds, option] }; };
  await assert.rejects(send(await basket(pick(Matte))), refused('unpreserved_options'));
  assert.deepEqual((await send(await basket(pick(Silk)))).deal.structuredSpec, { finish: 'Silk' });
});

test('split lines may name a field differently, but not a different kind of finish', async () => {
  for (const [names, reason] of [
    [['Paper', 'Material']], [['Finish', 'Paper finish']], [['Paper size', 'Size']],
    [['Lamination', 'Coating'], 'spec_mismatch'], [['Finish', 'Lamination'], 'spec_mismatch'],
  ]) {
    for (const [first, second] of [names, [...names].reverse()]) {
      const { store, line, basket, send } = await twoTables();
      const pick = (shop, name) => {
        const row = line(shop, 'a6.one_side');
        return { ...row, optionIds: [...row.optionIds, addOptions(store, shop, name, ['Matte']).Matte] };
      };
      const saved = await basket(pick('supplier', first), pick('replacement', second));
      if (reason) await assert.rejects(send(saved), refused(reason), names.join());
      else assert.equal((await send(saved)).deal.status, 'waiting', names.join());
    }
  }
});

test('no chosen option is both dropped from the derived spec and reported as kept', async () => {
  const names = ['Paper', 'Paper finish', 'Paper size', 'Paper coating', 'Paper stock', 'Print sides', 'Fold', 'Cut size', 'Binding', 'Lamination', 'Media', 'Extras'];
  const { store, line } = await twoTables();
  const row = line('supplier', 'a6.one_side');
  const options = names.map((name, i) => [`Choice ${i}`, addOptions(store, 'supplier', name, [`Choice ${i}`])[`Choice ${i}`]]);
  for (const [a, first] of options) for (const [b, second] of options) {
    if (a === b) continue;
    const cartLine = { ...row, optionIds: [...row.optionIds, first, second] };
    const kept = Object.values(structuredSpecFromCartLine(store, cartLine) || {});
    const lost = cartLineUnpreservedOptions(store, cartLine);
    assert.deepEqual([...kept, ...lost].sort(), [a, b].sort());
    assert.deepEqual(cartLineUnpreservedOptions(store, { ...cartLine, optionIds: [...cartLine.optionIds].reverse() }), lost);
  }
});

/** Business cards whose table rows are Matte and Glossy, with paid extras at each shop. */
async function matteCards(extras) {
  const service = 'ap_business_cards', context = await twoTables(service, ['matte.one_side', 'glossy.one_side']);
  const ids = {};
  for (const [shop, name, price, bind, labels = ['Matte']] of extras) {
    ids[shop + ' ' + name] = addOptions(context.store, shop, name, labels, bind, { service, price })[labels[0]];
  }
  const pick = (shop, ...names) => {
    const row = context.line(shop, 'matte.one_side');
    return { ...row, optionIds: [...row.optionIds, ...names.map(name => ids[shop + ' ' + name])] };
  };
  const linesOf = cart => context.store.cartLines.filter(l => l.cartId === cart.id);
  // What the order keeps beside the table choice, as the shop sees it.
  const extrasOf = (order, shop) => {
    Object.assign(order, { state: 'supplier_assigned', fileCheck: { ...order.fileCheck, status: 'passed' } });
    const [item] = publicOrderFor(order, actors[shop], context.store).productionItems;
    return item.options.filter(o => o.groupName !== 'Option').map(o => `${o.groupName}: ${o.label}`).sort();
  };
  return { ...context, ids, pick, linesOf, extrasOf };
}
const boundFinish = label => ({ fieldCode: 'finish', value: label });

test('a paid extra that says the same words as the table choice reaches the order with its price', async () => {
  const totals = [];
  for (const price of [0, 2500]) {
    for (const shop of ['supplier', 'replacement']) {
      const { store, ids, pick, basket, send, buy, linesOf, extrasOf } = await matteCards([
        ['supplier', 'Lamination', price], ['replacement', 'Lamination', price]]);
      const saved = await basket(pick('supplier', 'Lamination'), pick('replacement', 'Lamination'));
      const { deal } = await send(saved);
      const order = await buy(deal.id, shop);
      assert.deepEqual(extrasOf(order, shop), ['Lamination: Matte']);
      assert.ok(store.orderLineItemOptions.some(o => Object.values(o).includes(ids[shop + ' Lamination'])));
      assert.deepEqual(linesOf(saved), []);
      totals.push(order.supplierSubtotalMinor);
    }
  }
  // Ten packs of 100, each with the extra.
  assert.deepEqual(totals.slice(2).map((total, i) => total - totals[i]), [25000, 25000]);
});

test('an offer uses the same kind of option, never a same-label paid one or the table choice', async () => {
  // Coating comes first at the other shop and says the same words.
  for (const bind of [undefined, boundFinish]) {
    const { pick, basket, send, buy, linesOf, extrasOf } = await matteCards([
      ['supplier', 'Lamination', 2500, bind], ['replacement', 'Coating', 9000, bind], ['replacement', 'Laminated finish', 3000, bind]]);
    const saved = await basket(pick('supplier', 'Lamination'));
    const order = await buy((await send(saved)).deal.id, 'replacement');
    assert.deepEqual(extrasOf(order, 'replacement'), ['Laminated finish: Matte']);
    assert.deepEqual(linesOf(saved), []);
  }
});

test('a shop without exactly one equivalent option needs a quote, and the cart stays', async () => {
  for (const [name, source, other] of [
    ['only the table says Matte', ['Lamination'], []],
    ['another finish', ['Lamination'], [['Coating']]],
    ['another finish, both bound', ['Lamination', boundFinish], [['Coating', boundFinish]]],
    ['a finish of no stated kind', ['Lamination'], [['Finish']]],
    ['a paper of the same name', ['Coating'], [['Paper']]],
    ['a finish for a paper', ['Paper'], [['Paper finish']]],
    ['another part of the job', ['Paper'], [['Envelope paper']]],
    ['two equal options', ['Lamination'], [['Lamination'], ['Lamination type']]],
  ]) {
    const { store, call, pick, basket, send, linesOf } = await matteCards([
      ['supplier', source[0], 2500, source[1]], ...other.map(([group, bind]) => ['replacement', group, 9000, bind])]);
    const saved = await basket(pick('supplier', source[0]));
    const { deal } = await send(saved);
    await call('ops', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });
    await assert.rejects(call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', { expectedVersion: 1, action: 'offer',
      readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'replacement', addressId: null, fileChecked: true, shopConfirmed: true }),
    err => err.code === 'quote_required' && err.details.unmatchedOptions[0] === source[0] + ': Matte', name);
    assert.equal(linesOf(saved).length, 1, name);
    assert.equal(store.orders.length, 0, name);
  }
});

test('a paper and a finish of the same name need two options at the offered shop', async () => {
  const both = [['supplier', 'Paper', 1000], ['supplier', 'Paper finish', 2000]];
  const kept = await matteCards([...both, ['replacement', 'Finish', 2000], ['replacement', 'Material', 1000]]);
  const saved = await kept.basket(kept.pick('supplier', 'Paper', 'Paper finish'));
  const order = await kept.buy((await kept.send(saved)).deal.id, 'replacement');
  assert.deepEqual(kept.extrasOf(order, 'replacement'), ['Finish: Matte', 'Material: Matte']);
  const short = await matteCards([...both, ['replacement', 'Paper finish', 2000]]);
  const { deal } = await short.send(await short.basket(short.pick('supplier', 'Paper', 'Paper finish')));
  await assert.rejects(short.buy(deal.id, 'replacement'), err => err.code === 'quote_required' && err.details.unmatchedSpecs.join() === 'material');
});

test('split lines are compared by kind whether bound or not, and an unstated kind is not a match', async () => {
  for (const [first, second, ok] of [
    [['Coating', boundFinish], ['Lamination']],
    [['Coating', boundFinish], ['Lamination', boundFinish]],
    [['Lamination', boundFinish], ['Laminated finish'], true],
    [['Envelope paper'], ['Paper']],
  ]) {
    for (const [a, b] of [[first, second], [second, first]]) {
      const { store, pick, basket, send } = await matteCards([['supplier', a[0], 0, a[1]], ['replacement', b[0], 0, b[1]]]);
      const saved = await basket(pick('supplier', a[0]), pick('replacement', b[0]));
      if (ok) assert.equal((await send(saved)).deal.status, 'waiting');
      else await assert.rejects(send(saved), refused('spec_mismatch'), a[0] + ' ' + b[0]);
      assert.equal(store.orderFlowRequests.length, ok ? 1 : 0);
    }
  }
  // Only one of the two lines chose the finish as an option.
  const { pick, basket, send } = await matteCards([['supplier', 'Lamination', 2500]]);
  const typed = { ...pick('replacement'), structuredSpec: { finish: 'Matte' } };
  await assert.rejects(send(await basket(typed, pick('supplier', 'Lamination'))), refused('spec_mismatch'));
});

test('two options of one group with the same words are refused, because an offer cannot tell them apart', async () => {
  const { pick, basket, send, linesOf } = await matteCards([['supplier', 'Lamination', 2500, undefined, ['Matte', 'matte']]]);
  const saved = await basket(pick('supplier', 'Lamination'));
  await assert.rejects(send(saved), refused('unpreserved_options'));
  assert.equal(linesOf(saved).length, 1);
});

test('a request linked before its options were stored removes the cart line only when the order kept them', async () => {
  for (const [box, other, extras, removed] of [
    // The table choice answers for Matte, so the lamination is lost.
    ['matte.one_side', 'Lamination', [], false],
    // The older matching takes the other shop's coating.
    ['glossy.one_side', 'Coating', ['Coating: Matte'], false],
    ['glossy.one_side', 'Lamination', ['Lamination: Matte'], true],
  ]) {
    const { store, ids, line, basket, send, buy, linesOf, extrasOf } = await matteCards([['supplier', 'Lamination', 2500], ['replacement', other, 2500]]);
    const row = line('supplier', box);
    const saved = await basket({ ...row, optionIds: [...row.optionIds, ids['supplier Lamination']] });
    const { deal } = await send(saved, { specs: { box } });
    const [request] = store.orderFlowRequests;
    delete request.sourceCart.options;
    const order = await buy(deal.id, 'replacement');
    assert.deepEqual(extrasOf(order, 'replacement'), extras);
    assert.equal(linesOf(saved).length, removed ? 0 : 1, box + ' ' + other);
    assert.equal(!!request.sourceCart.removedAt, removed);
  }
});

test('stored option details stay on the server', async () => {
  const { store, call, pick, basket, send } = await matteCards([['supplier', 'Lamination', 2500]]);
  const { deal } = await send(await basket(pick('supplier', 'Lamination')));
  assert.deepEqual(store.orderFlowRequests[0].sourceCart.options,
    [{ field: 'finish', kind: 'lamination', value: 'Matte', label: 'Lamination: Matte' }]);
  const { request } = await call('client', requests + '/' + deal.id + '?include=request');
  assert.deepEqual(Object.keys(request.sourceCart).sort(), ['cartId', 'cartVersion', 'lineIds']);
});

test('linked shirt lines keep every size count', async () => {
  const context = await trial(), { call, store } = context, cart = cartCaller(context);
  const shirts = store.addProductsServices.find(s => s.id === 'ap_shirts');
  store.supplierServices.push({ ...store.supplierServices.find(x => x.id === 'service_supplier'), id: 'service_shirts',
    categoryCode: liveCategoryCode(store.taxonomy, shirts.subcategoryCode) });
  store.supplierServiceFileFormats.push({ supplierServiceId: 'service_shirts', formatCode: 'pdf' });
  const { item } = await call('supplier', '/me/template-products', { addProductsServiceId: 'ap_shirts', readyTime: '2_3_days',
    unit: { code: shirts.units.default }, prices: [{ optionKey: shirtKey(shirts), priceMinor: 20000 }] });
  await call('ops', '/ops/catalog-reviews/' + item.id + '/decision', { expectedVersion: item.version, status: 'approved' });
  const [optionId] = Object.keys(store.catalogItems.find(i => i.id === item.id).templateData.optionKeys);
  let saved = await cart('/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline: lineDeadline });
  for (let i = 0; i < 2; i += 1) saved = await cart('/me/carts/' + saved.id + '/lines', { catalogItemId: item.id, quantity: 25,
    optionIds: [optionId], artworkFileId: 'art', dropoff, deadline: lineDeadline, structuredSpec: { sizeCounts: { S: 10, M: 15 } } });
  const send = sizeCounts => call('client', requests, { target: 'admin', serviceId: 'ap_shirts', specs: { box: shirtKey(shirts) },
    quantity: 50, fileIds: ['art'], need: '50 shirts', date: '2026-10-14', ...(sizeCounts ? { sizeCounts } : {}),
    sourceCart: { cartId: saved.id, lineIds: saved.lines.map(l => l.id), cartVersion: saved.version } });
  await assert.rejects(send(), refused('variant_mismatch'));
  await assert.rejects(send({ S: 25, M: 25 }), refused('variant_mismatch'));
  await send({ S: 20, M: 30 });
  assert.deepEqual(store.orderFlowRequests[0].job.sizeCounts, { S: 20, M: 30 });
  // Other sizes are another job. A size nobody wears is not.
  await send({ M: 30, L: 0, S: 20 });
  assert.equal(store.orderFlowRequests.length, 1);
  await assert.rejects(send({ S: 25, M: 25 }), refused('variant_mismatch'));
  const plain = sizeCounts => call('client', requests, { target: 'admin', serviceId: 'ap_shirts', specs: { box: shirtKey(shirts) },
    quantity: 50, fileIds: ['art'], need: '50 shirts', date: '2026-10-14', sizeCounts });
  assert.equal((await plain({ M: 30, S: 20 })).deal.id, store.orderFlowRequests[0].id);
  assert.notEqual((await plain({ S: 25, M: 25 })).deal.id, store.orderFlowRequests[0].id);
});
const shirtKey = service => [service.table.rows[0].key, service.table.columns[0].key,
  ...(service.table.extraAxis ? [service.table.extraAxis.values[0].key] : [])].join('.');

/** A document shop with a black and white and a light colour A4 price. */
async function documents() {
  const context = await trial(), { call, store } = context;
  store.supplierServices.push({ id: 'service_supplier_docs', supplierId: 'supplier', categoryCode: 'document_publication',
    state: 'live', referenceRateMinor: 100, pricingBasis: 'per_page', standardTurnaroundHours: 1,
    turnaroundHours: 1, version: 1, createdAt: AT, updatedAt: AT });
  store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier_docs', formatCode: 'pdf' });
  const { item } = await call('supplier', '/me/template-products', { addProductsServiceId: 'ap_document_printing', readyTime: 15,
    prices: ['bw.a4', 'light.a4', 'full.a4', 'bw.long'].map((optionKey, i) => ({ optionKey, priceMinor: 100 * (i + 1) })) });
  await call('ops', '/ops/catalog-reviews/' + item.id + '/decision', { expectedVersion: item.version, status: 'approved' });
  return context;
}

test('linked Express lines must print exactly as requested', async () => {
  const { call, store } = await documents();
  const client = store.users.find(u => u.id === 'client');
  const file = { fileId: 'art', copies: 125, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const { cartId } = createExpressDraft(store, client, { acceptFirst: true, supplierId: 'supplier', productType: 'documents',
    fulfillmentMode: 'pickup', location: dropoff, files: [file, file] }, id, AT).body;
  if (!store.carts.some(c => c.id === cartId)) assert.fail('draft not saved');
  const lines = store.cartLines.filter(l => l.cartId === cartId), version = store.carts.find(c => c.id === cartId).version;
  const job = { target: 'admin', serviceId: 'ap_document_printing', specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' },
    quantity: 250, fileIds: ['art'], need: '1,000 pages', date: '2026-10-14' };
  const send = (specs = {}, change = {}) => call('client', requests, { ...job, specs: { ...job.specs, ...specs }, ...change,
    sourceCart: { cartId, lineIds: lines.map(l => l.id), cartVersion: version } });
  for (const specs of [{ box: 'full.a4' }, { box: 'light.a4' }, { box: 'bw.long' }, { sides: 'two' }, { layout: 'actual_size_centered' }]) {
    await assert.rejects(send(specs), refused('express_print_mismatch'), JSON.stringify(specs));
  }
  // The second line alone differs from both the first line and the request.
  const original = structuredClone(lines[1].expressPrint);
  for (const change of [{ colour: 'colour' }, { colourMode: 'auto' }, { colourMode: 'choose', colourPages: '1' }, { paper: 'long' },
    { sides: 'two' }, { orientation: 'landscape' }, { paperStock: '80gsm' }]) {
    Object.assign(lines[1].expressPrint, change);
    await assert.rejects(send(), refused('express_print_mismatch'), JSON.stringify(change));
    lines[1].expressPrint = structuredClone(original);
  }
  // Part of a file is not the whole file the request would print.
  const pages = lines[1].documentPages;
  lines[1].documentPages = { total: 4, range: '1-2', printed: 2 };
  await assert.rejects(send(), refused('measurement_mismatch'));
  lines[1].documentPages = pages;
  assert.equal(store.orderFlowRequests.length, 0);

  // Automatic colour is the light row, whatever tier the measured pages reached.
  for (const line of lines) Object.assign(line.expressPrint, { colourMode: 'auto', colour: 'colour', orientation: 'auto' });
  await assert.rejects(send(), refused('express_print_mismatch'));
  await assert.rejects(send({ box: 'full.a4' }), refused('express_print_mismatch'));
  await send({ box: 'light.a4' });
  store.orderFlowRequests.length = 0;
  for (const line of lines) line.expressPrint = structuredClone(original);
  // A caller may send its own specs without repeating the paper and sides.
  const stapled = { structuredSpec: { finish: 'Stapled' } }, { deal } = await send({}, stapled);
  assert.equal(deal.status, 'waiting');
  // Saved again unchanged, the lines are still that job. With other sides they are not.
  for (const line of lines) line.updatedAt = '2026-10-07T00:00:00.000Z';
  assert.equal((await send({}, stapled)).deal.id, deal.id);
  lines[1].expressPrint.sides = 'two';
  await assert.rejects(send({}, stapled), refused('express_print_mismatch'));
  assert.equal(store.orderFlowRequests.length, 1);
});

test('a linked measured listing keeps its exact size, unit, product and options', async () => {
  const context = await trial(), { call, store, roster } = context;
  roster.delete('client');
  Object.assign(store.settings, { bigOrders: { enabled: true }, oneOrderFlow: { enabled: true } });
  store.addProductsServices.find(s => s.id === 'ap_tarpaulins_banners').bigOrderLimit = { quantity: 10, unit: 'pcs' };
  store.catalogItems.push({ ...store.catalogItems.find(i => i.id === 'item_supplier'), id: 'banner', name: 'Tarpaulin',
    subcategoryCode: 'tarpaulins_outdoor_banners', pricingUnit: 'per_area', measureUnit: 'ft', printerMaxWidthFeet: 10 });
  store.catalogItemPhotos.push({ catalogItemId: 'banner', fileId: 'photo_supplier', sortOrder: 0, createdAt: AT });
  store.catalogOptionGroups.push({ id: 'g_edge', catalogItemId: 'banner', name: 'Extras', kind: 'addon', required: false,
    selectionMode: 'single', sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
  for (const [optionId, label] of [['o_eyelets', 'Eyelets'], ['o_pockets', 'Pole pockets']]) store.catalogOptions.push({ id: optionId,
    optionGroupId: 'g_edge', label, priceModifierMinor: 0, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT });
  const { serviceId, box } = customListingChoice(store.catalogItems.at(-1));
  const [control, eyelets] = customOptionChoice({ name: 'Extras' }, { label: 'Eyelets' });
  const cart = { id: 'cart_banner', clientId: 'client', state: 'draft', version: 1, serviceLevel: 'standard', fulfillmentMode: 'delivery',
    defaultDropoff: dropoff, deadline: lineDeadline, createdAt: AT, updatedAt: AT };
  const lines = [0, 1].map(sortOrder => ({ id: 'banner_' + sortOrder, cartId: cart.id, supplierId: 'supplier', catalogItemId: 'banner',
    optionIds: ['o_eyelets'], quantity: 5, measurement: { width: 3000, height: 6000 }, structuredSpec: {}, artworkFileId: 'art',
    sortOrder, createdAt: AT, updatedAt: AT }));
  store.carts = [cart]; store.cartLines = lines;
  const job = { target: 'admin', serviceId, specs: { box, [control]: eyelets }, quantity: 10, measurement: { width: 3000, height: 6000 },
    fileIds: ['art'], need: 'Ten banners', date: '2026-10-14' };
  const send = (change = {}) => call('client', requests, { ...job, ...change,
    sourceCart: { cartId: cart.id, lineIds: lines.map(l => l.id), cartVersion: 1 } });
  await assert.rejects(send({ measurement: { width: 4000, height: 6000 } }), refused('measurement_mismatch'));
  await assert.rejects(send({ measurement: { width: 6000, height: 3000 } }), refused('measurement_mismatch'));
  await assert.rejects(send({ specs: { box } }), refused('option_mismatch'));
  lines[1].measurement = { width: 3000, height: 7000 };
  await assert.rejects(send(), refused('measurement_mismatch'));
  lines[1].measurement = null;
  await assert.rejects(send(), refused('measurement_mismatch'));
  lines[1].measurement = { width: 3000, height: 6000 };
  lines[1].optionIds = ['o_pockets'];
  await assert.rejects(send(), refused('option_mismatch'));
  lines[1].optionIds = ['o_eyelets'];
  assert.equal((await send()).deal.status, 'waiting');
  assert.deepEqual(store.orderFlowRequests[0].job.measurement, { width: 3000, height: 6000, unit: 'ft' });
  // Banners have no trial limit today. Were this a trial request, only the same size and options would resume it.
  const [{ id: sent }] = store.orderFlowRequests;
  store.orderFlowRequests[0].bigOrderDecision = { isBigOrder: true };
  roster.add('client');
  for (const change of [{}, { measurement: { height: 6000, unit: 'ft', width: 3000 } }]) {
    assert.equal((await send(change)).deal.id, sent);
    assert.equal((await call('client', requests, { ...job, ...change })).deal.id, sent);
  }
  await assert.rejects(call('client', requests, { ...job, measurement: { width: 3000, height: 6000, unit: 'm' } }), { code: 'invalid_measurement' });
  await assert.rejects(send({ measurement: { width: 4000, height: 6000 } }), refused('measurement_mismatch'));
  for (const change of [{ measurement: { width: 4000, height: 6000 } }, { specs: { box } }]) {
    await assert.rejects(call('client', requests, { ...job, ...change }), { code: 'order_flow_target_changed' });
  }
  roster.delete('client');
  // One listing line links too. It has no table choice and needs none.
  store.orderFlowRequests.length = 0;
  const single = await call('client', requests, { ...job, sourceCart: { cartId: cart.id, lineId: lines[0].id, cartVersion: 1 } });
  assert.equal(single.deal.status, 'waiting');
  assert.equal(store.orderFlowRequests[0].sourceCart.lineId, lines[0].id);
});

test('moving an ordinary order checks its live limit again and does not copy its old queue entry', async () => {
  const { store } = await documents();
  store.settings.bigOrders = { enabled: true };
  const client = store.users.find(u => u.id === 'client');
  store.addProductsServices.find(s => s.id === 'ap_document_printing').bigOrderLimit = { quantity: 1000, unit: 'pages' };
  const file = { fileId: 'art', copies: 250, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const place = () => {
    const draft = createExpressDraft(store, client, { acceptFirst: true, supplierId: 'supplier', productType: 'documents',
      fulfillmentMode: 'pickup', location: dropoff, files: [file] }, id, AT).body;
    const cart = store.carts.find(c => c.id === draft.cartId);
    const { order } = checkoutBasket(store, client, cart, { looksRight: true, expressConfirmation: draft.confirmation }, id, AT, { method: 'POST', headers: {} });
    const saved = store.orders.find(o => o.id === order.id);
    assert.equal(saved.bigOrderDecision, undefined);
    Object.assign(saved.bigOrder, { status: 'closed', assignedAdminId: 'ops' });
    return saved;
  };
  const move = (order, copies) => resendExpressReplacement(store, order, { index: 0, file: { ...file, copies } },
    { at: AT, id, actorId: 'client', actorRole: 'client' });
  assert.equal(move(place(), 1).bigOrder, undefined);
  const again = move(place(), 250);
  assert.equal(again.bigOrder.status, 'pending_review');
  assert.equal(again.bigOrder.assignedAdminId ?? null, null);
});

test('a repeat for another table choice or paid extra is its own request and removes only its own line', async () => {
  const { store, line, basket, send, buy, linesOf } = await matteCards([]);
  const [matte, glossy] = [await basket(line('supplier', 'matte.one_side')), await basket(line('supplier', 'glossy.one_side'))];
  const first = (await send(matte)).deal, second = (await send(glossy, { specs: { box: 'glossy.one_side' } })).deal;
  assert.notEqual(second.id, first.id);
  assert.deepEqual(store.orderFlowRequests.map(r => r.input.specs.box), ['matte.one_side', 'glossy.one_side']);
  // Each choice still resumes its own request, linked or not.
  assert.equal((await send(glossy, { specs: { box: 'glossy.one_side' }, date: '2026-10-17', need: 'Cards again' })).deal.id, second.id);
  assert.equal((await send(matte)).deal.id, first.id);
  await buy(second.id);
  assert.deepEqual([linesOf(matte).length, linesOf(glossy).length], [1, 0]);
  assert.equal(store.orderFlowRequests.length, 2);

  for (const bind of [undefined, boundFinish]) {
    // Matte and Glossy of one paid extra.
    const { call, store, line, basket, send, job } = await matteCards([]);
    const extra = addOptions(store, 'supplier', 'Lamination', ['Matte', 'Glossy'], bind, { service: 'ap_business_cards', price: 2500 });
    const base = line('supplier', 'matte.one_side'), laminated = label => basket({ ...base, optionIds: [...base.optionIds, extra[label]] });
    const mine = await laminated('Matte'), other = await laminated('Glossy');
    const { deal } = await send(mine), added = await send(other);
    assert.notEqual(added.deal.id, deal.id);
    assert.deepEqual([deal.structuredSpec, added.deal.structuredSpec], [{ finish: 'Matte' }, { finish: 'Glossy' }]);
    assert.equal((await send(mine)).deal.id, deal.id);
    assert.equal((await call('client', requests, { ...job, structuredSpec: { finish: ' glossy ' } })).deal.id, added.deal.id);
    // Nothing says which of the two this is.
    const before = structuredClone(store);
    await assert.rejects(call('client', requests, job), { status: 409, code: 'order_flow_request_ambiguous' });
    assert.deepEqual(store, before);

    // The same word for another kind of paid extra.
    const cards = await matteCards([['supplier', 'Lamination', 2500, bind], ['replacement', 'Coating', 9000, bind]]);
    const film = await cards.basket(cards.pick('supplier', 'Lamination')), coat = await cards.basket(cards.pick('replacement', 'Coating'));
    const first = (await cards.send(film)).deal, second = (await cards.send(coat)).deal;
    assert.notEqual(second.id, first.id);
    assert.equal((await cards.send(film)).deal.id, first.id);
    assert.equal((await cards.send(coat)).deal.id, second.id);
    assert.equal(cards.store.orderFlowRequests.length, 2);
  }
});

test('options that only the need describes tell unlinked jobs apart, as the apps send them', async () => {
  const { call, store, job } = await twoTables('ap_business_cards', ['matte.one_side', 'glossy.one_side']);
  // The mobile app puts a single line's option labels in the need and nowhere else.
  const ask = (need, change) => call('client', requests, { ...job, need, ...change });
  const matte = await ask('Business cards · Matte / One side · Matte'), glossy = await ask('Business cards · Matte / One side · Glossy');
  assert.notEqual(glossy.deal.id, matte.deal.id);
  assert.deepEqual(store.orderFlowRequests.map(r => r.need), ['Business cards · Matte / One side · Matte', 'Business cards · Matte / One side · Glossy']);
  const before = store.orderFlowRequests.map(({ writes, ...row }) => structuredClone(row));
  assert.equal((await ask('Business cards · Matte / One side · Matte')).deal.id, matte.deal.id);
  assert.equal((await ask(' business  cards · matte / one side ·\nGLOSSY ', { date: '2026-10-20' })).deal.id, glossy.deal.id);
  assert.deepEqual(store.orderFlowRequests.map(({ writes, ...row }) => row), before);
  // A need that a first send would refuse is refused here too.
  for (const need of [undefined, '', 7, 'x'.repeat(301)]) await assert.rejects(ask(need), { status: 400 });
  assert.equal(store.orderFlowRequests.length, 2);
});

test('a repeat without its cart line and with another need is never the linked request', async () => {
  const { call, store, line, basket, send, job, buy, linesOf } = await matteCards([]);
  const film = addOptions(store, 'supplier', 'Lamination', ['Matte', 'Glossy'], undefined, { service: 'ap_business_cards', price: 2500 });
  const ink = addOptions(store, 'supplier', 'Ink colour', ['Red'], undefined, { service: 'ap_business_cards', price: 900 });
  const base = line('supplier', 'matte.one_side'), pick = (...ids) => basket({ ...base, optionIds: [...base.optionIds, ...ids] });
  const mine = await pick(film.Matte), other = await pick(film.Glossy, ink.Red);
  const first = (await send(mine)).deal;
  assert.deepEqual(first.structuredSpec, { finish: 'Matte' });
  // The website drops the refused link and asks for the details in the need.
  await assert.rejects(send(other), refused('unpreserved_options'));
  assert.equal(store.orderFlowRequests.length, 1);
  const need = 'Business cards, glossy lamination, red ink', ask = change => call('client', requests, { ...job, need, ...change });
  const second = (await ask()).deal;
  assert.notEqual(second.id, first.id);
  assert.equal(second.structuredSpec, undefined);
  assert.equal(store.orderFlowRequests[1].need, need);
  // Each keeps resuming its own request, whichever need the linked line is sent with.
  assert.equal((await ask({ date: '2026-10-20' })).deal.id, second.id);
  assert.equal((await send(mine)).deal.id, first.id);
  assert.equal((await send(mine, { need })).deal.id, first.id);
  assert.equal((await call('client', requests, job)).deal.id, first.id, 'the link left out, the need unchanged');
  assert.equal(store.orderFlowRequests.length, 2);
  // Paying for the described job leaves both carts alone.
  await buy(second.id);
  assert.deepEqual([linesOf(mine).length, linesOf(other).length], [1, 1]);
});

test('a linked line does not resume a request whose need says something else', async () => {
  const { call, store, line, basket, send, job } = await twoTables();
  const saved = await basket(line('supplier', 'a6.one_side')), elsewhere = await basket(line('replacement', 'a6.one_side'));
  const need = 'Flyers with rounded corners';
  const described = (await call('client', requests, { ...job, need })).deal;
  assert.equal((await send(saved, { need: need.toUpperCase() })).deal.id, described.id, 'the link added, the need unchanged');
  const linked = (await send(saved)).deal;
  assert.notEqual(linked.id, described.id);
  // Both fit now. The request that has the line comes first.
  assert.equal((await send(saved, { need })).deal.id, linked.id);
  assert.equal((await call('client', requests, { ...job, need })).deal.id, described.id);

  // A request linked before options were stored: its own line proves it, another line only with the same need.
  const row = store.orderFlowRequests.find(r => r.id === linked.id);
  delete row.sourceCart.options;
  assert.equal((await send(saved, { need: 'Sooner please' })).deal.id, linked.id);
  assert.equal((await send(elsewhere)).deal.id, linked.id);
  assert.equal(store.orderFlowRequests.length, 2);
  assert.notEqual((await send(elsewhere, { need: 'Flyers with a fold' })).deal.id, linked.id);
});

test('the same extra from another shop resumes the request, also after the price is agreed', async () => {
  const { call, store, pick, basket, send, job } = await matteCards([
    ['supplier', 'Lamination', 2500], ['replacement', 'Laminated finish', 3000]]);
  const saved = await basket(pick('supplier', 'Lamination')), elsewhere = await basket(pick('replacement', 'Laminated finish'));
  const { deal } = await send(saved);
  const kept = () => { const { writes, ...row } = structuredClone(store.orderFlowRequests[0]); return row; };
  const repeats = async () => {
    const before = kept();
    for (const again of [
      () => send(saved), () => send(elsewhere), () => call('client', requests, job),
      () => send(saved, { date: '2026-10-20', need: 'Sooner please' }),
      () => call('client', requests, { ...job, structuredSpec: { finish: 'MATTE', size: null } }),
    ]) assert.equal((await again()).deal.id, deal.id);
    assert.deepEqual(kept(), before);
    assert.equal(store.orderFlowRequests.length, 1);
  };
  await repeats();
  await call('ops', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });
  const offer = await call('ops', '/ops/order-flow/requests/' + deal.id + '/reply', { expectedVersion: 1, action: 'offer',
    readyAt: '2026-10-14T06:00:00.000Z', supplierId: 'supplier', addressId: null, fileChecked: true, shopConfirmed: true });
  await call('client', requests + '/' + deal.id + '/reply', { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  assert.equal(store.orderFlowRequests[0].status, 'agreed');
  await repeats();
  // The extra cannot be left out by accident, only outright.
  assert.notEqual((await call('client', requests, { ...job, structuredSpec: null })).deal.id, deal.id);
});

test('an edited cart line is compared as it is now', async () => {
  const { call, store, cart, line, basket, send } = await twoTables();
  const saved = await basket(line('supplier', 'a6.one_side', { specialInstructions: 'Trim close' }));
  const { deal } = await send(saved);
  const path = '/me/carts/' + saved.id + '/lines/' + saved.lines[0].id;
  const resized = await cart(path, { quantity: 7 }, 'PATCH');
  assert.equal((await send(resized)).deal.id, deal.id);
  assert.equal((await send(saved)).deal.id, deal.id, 'an older cart version of the same job');
  const edited = await cart(path, { specialInstructions: 'Round the corners' }, 'PATCH');
  await assert.rejects(send(saved), { status: 409, code: 'source_cart_stale' });
  const other = await send(edited);
  assert.notEqual(other.deal.id, deal.id);
  assert.deepEqual(store.orderFlowRequests.map(r => r.input.specialInstructions), ['Trim close', 'Round the corners']);
  // A line that was never part of the request and no longer exists says nothing.
  await assert.rejects(call('client', requests, { target: 'admin', serviceId: 'ap_flyers', specs: { box: 'a6.one_side' }, quantity: 1000,
    fileIds: ['art'], need: 'x', date: '2026-10-14', sourceCart: { cartId: saved.id, lineId: 'gone', cartVersion: edited.version } }),
  { status: 404, code: 'source_cart_line_not_found' });
});

test('notes, print details, files, links and size counts tell jobs apart, but their order and spelling do not', async () => {
  const { call, store, job } = await twoTables();
  store.files.push({ ...store.files.find(f => f.fileId === 'art'), fileId: 'art2', references: [] });
  const both = { ...job, fileIds: ['art', 'art2'], structuredSpec: { material: 'Matte 150gsm', sides: 'One side' }, specialInstructions: 'Trim close' };
  const { deal } = await call('client', requests, both);
  const same = [{ fileIds: ['art2', 'art'] }, { structuredSpec: { sides: ' one side', finish: null, material: 'matte 150 gsm' } },
    { specialInstructions: ' Trim close ' }, { artworkLinks: [], sizeCounts: null, measurement: null, sizeOverrideFileIds: [], sourceCart: null }];
  for (const change of same) assert.equal((await call('client', requests, { ...both, ...change })).deal.id, deal.id, JSON.stringify(change));
  for (const change of [{ structuredSpec: { material: 'Glossy 150gsm', sides: 'One side' } }, { structuredSpec: { material: 'Matte 150gsm' } },
    { structuredSpec: undefined }, { specialInstructions: 'Round the corners' }, { specialInstructions: undefined }, { specs: { box: 'a5.one_side' } }]) {
    const other = await call('client', requests, { ...both, ...change });
    assert.notEqual(other.deal.id, deal.id, JSON.stringify(change));
    assert.equal((await call('client', requests, { ...both, ...change })).deal.id, other.deal.id);
  }
  // Details that are not valid for this product are refused as on a first send.
  const count = store.orderFlowRequests.length;
  for (const [change, code] of [[{ measurement: { width: 1, height: 1 } }, 'invalid_measurement'], [{ sizeCounts: { S: 1000 } }, 'invalid_order_specs'],
    [{ specs: { box: 'nope' } }, 'invalid_order_specs'], [{ artworkLinks: 'x' }, 'invalid_artwork_links'], [{ structuredSpec: { colour: 'Red' } }, 'invalid_order_specs']]) {
    await assert.rejects(call('client', requests, { ...both, ...change }), { status: 400, code });
  }
  assert.equal(store.orderFlowRequests.length, count);
});

test('the same design links in another order resume a request, and other links do not', async () => {
  const { store, database, job } = await twoTables();
  const link = name => ({ formatCode: 'canva_link', url: `https://www.canva.com/design/${name}/view` });
  const send = async artworkLinks => {
    const body = { ...job, artworkLinks }, req = { method: 'POST', headers: { 'idempotency-key': id('key') } };
    await prepareFlowLinks(req, requests, body, store, actors.client, async () => ({ ok: true }), true);
    return (await routeOrderFlow({ database, store, user: actors.client, id, audit, now: () => AT, req,
      url: new URL(requests, 'http://api.test'), readBody: async () => structuredClone(body) })).body.deal.id;
  };
  const first = await send([link('front'), { ...link('back'), label: 'Back' }]);
  assert.equal(await send([link('back'), link('front')]), first);
  assert.notEqual(await send([link('front')]), first);
  assert.notEqual(await send([]), first);
  assert.equal(store.orderFlowRequests.length, 3);
});
