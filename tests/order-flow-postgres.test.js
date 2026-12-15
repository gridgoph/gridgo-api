import test from 'node:test';
import { DEFAULT_SERVICE_FEE_SCHEDULE } from '../src/service-fee.js';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { prepareFlowLinks, routeOrderFlow } from '../src/order-flow.js';
import { fixture, AT, actors, id as createId } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { defaultAcceptedFileFormats } from '../src/reference-data.js';
import { defaultProductTemplates } from '../src/product-template-data.js';
import { defaultAddProductsServices, defaultCategoryAddProducts } from '../src/add-products.js';

const skip = !process.env.DATABASE_URL;
const base = '/me/order-flow';
const job = { serviceId: 'ap_flyers', quantity: 200, specs: { box: 'a6.one_side' }, fileIds: ['art'], artworkLinks: [] };
const submission = { ...job, target: 'shop', supplierId: 'supplier', addressId: null, date: '2026-10-14' };
const readyAt = '2026-10-14T06:00:00.000Z';

async function setup(t, configure = null) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE');
  const s = fixture();
  Object.assign(s, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [],
    taxonomy: defaultTaxonomy(), acceptedFileFormats: defaultAcceptedFileFormats(), productTemplates: defaultProductTemplates(),
    addProductsServices: defaultAddProductsServices() });
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.supplierServices.push({ ...s.supplierServices[0], id: 'docs', categoryCode: 'document_publication' },
    { ...s.supplierServices[0], id: 'plans', categoryCode: 'specialized_prototyping' });
  s.supplierServiceFileFormats.push({ supplierServiceId: 'plans', formatCode: 'pdf' });
  s.supplierServiceFileFormats.push({ supplierServiceId: 'docs', formatCode: 'pdf' });
  s.files.push({ fileId: 'art', ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'private/art.pdf',
    declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'sample.pdf',
    size: 100, createdAt: AT, detected: { pageCount: 4 }, artworkCheck: { status: 'passed' }, references: [] });
  Object.assign(s.settings, { serviceFeeSchedule: DEFAULT_SERVICE_FEE_SCHEDULE, addProducts: { enabled: true, autoApprove: false }, hubPickupEnabled: true,
    newOrderFlow: { enabled: true }, bigOrders: { enabled: true } });
  configure?.(s);
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t, domainClockEnv(AT));
  const call = async (user, method, path, body, status = 200, key) => {
    const res = await api(user, method, path, body, { key });
    assert.equal(res.status, status, [user, method, path, JSON.stringify(res.body).slice(0, 500)].join(' '));
    return res.body;
  };
  const add = async body => {
    const { item } = await call('supplier', 'POST', '/me/template-products', body, 201);
    await call('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision', { expectedVersion: item.version, status: 'approved' });
  };
  await add({ addProductsServiceId: 'ap_flyers', readyTime: '2_3_days', unit: { code: 'pack', packQty: 100 },
    minimumOrder: { pieces: 150 }, prices: [{ optionKey: 'a6.one_side', priceMinor: 30000 }] });
  const client = (path, body, status, key) => call('client', body ? 'POST' : 'GET', base + path, body, status, key);
  const reply = (user, id, body, status) => call(user, 'POST', '/' + (user === 'client' ? 'me' : user) + '/order-flow/requests/' + id + '/reply', body, status);
  return { db, call, client, reply, add };
}

test('off is unavailable, then services and quotes use approved boxes, whole packs, owned artwork and server prices', { skip }, async t => {
  const { call, client } = await setup(t, s => delete s.settings.newOrderFlow);
  const path = '/services?categoryCode=marketing_collateral';
  const { version, settings } = await call('client', 'GET', '/settings');
  assert.deepEqual(settings.newOrderFlow, { enabled: false });
  await client(path, null, 404);
  await client('/requests', submission, 404);
  await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Exercise category orders', newOrderFlow: { enabled: true } });
  const { services } = await client(path);
  const flyer = services.find(s => s.serviceId === job.serviceId);
  assert.equal(flyer.status, 'open');
  assert.deepEqual(flyer.rates, [{ clientBasePriceMinor: 43500, unit: 'per pack of 100' }]);
  assert.equal(flyer.quantityStep, 100);
  assert.equal(JSON.stringify(services).includes('supplier'), false);
  assert.equal(services.find(s => s.serviceId === 'ap_brochures').status, 'soon');
  await call('supplier', 'GET', base + path, null, 403);
  const { shops } = await client('/shops', { ...job, origin: { lat: 7.06, lng: 125.6 }, totalMinor: 1 });
  assert.equal(shops.length, 1);
  assert.equal(shops[0].price.totalMinor, 87000);
  assert.equal(shops[0].minimumOrderPieces, 200);
  assert.equal(shops[0].pickup, 'office');
  assert.deepEqual((await client('/shops', { ...job, quantity: 100 })).shops, []);
  await client('/shops', { ...job, quantity: 150 }, 400);
  await client('/shops', { ...job, specs: { box: 'unknown' } }, 400);
  await client('/shops', { ...job, fileIds: [] }, 400);
  await call('other', 'POST', base + '/shops', job, 404);
  await client('/requests', { ...submission, addressId: 'unknown' }, 404);
});

test('only current parties can revise, negotiate and check out once at a confirmed shop cost', { skip }, async t => {
  const { call, client, reply, db } = await setup(t);
  const first = (await client('/requests', submission, 201, 'first')).deal;
  assert.deepEqual((await client('/requests', submission, 201, 'first')).deal, first);
  await client('/requests', { ...submission, quantity: 300 }, 409, 'first');
  await call('other', 'GET', base + '/requests/' + first.id, null, 404);
  await call('replacement', 'GET', '/supplier/order-flow/requests/' + first.id, null, 404);
  const next = (await client('/requests', { ...submission, replaces: first.id, expectedVersion: 1 }, 201)).deal;
  const id = next.id;
  await reply('supplier', first.id, { expectedVersion: 2, action: 'check' }, 409);
  const path = '/requests/' + id;
  const resumed = await client(path + '?include=request');
  assert.equal(resumed.request.job.files[0].file.fileId, 'art');
  assert.equal(resumed.request.selection.shop.supplierId, 'supplier');
  assert.equal(JSON.stringify(resumed).includes('objectKey'), false);
  const inbox = await call('supplier', 'GET', '/supplier/order-flow/requests');
  assert.deepEqual(inbox.requests.map(r => r.id), [id]);
  const detail = await call('supplier', 'GET', '/supplier/order-flow' + path);
  assert.ok(detail.request.job.files[0].file.downloadUrl);
  const msg = await reply('client', id, { action: 'message', text: 'Call 09123456789', expectedVersion: 1 });
  assert.equal(msg.deal.events[0].text, 'Call [masked]');
  await reply('supplier', id, { action: 'offer', expectedVersion: 2, readyAt }, 409);
  await reply('supplier', id, { action: 'check', expectedVersion: 2 });
  const offer = (await reply('supplier', id, { action: 'offer', expectedVersion: 3, readyAt, unitMinor: 20000 })).deal.events.at(-1);
  assert.equal(offer.totalMinor, 58000);
  const counter = { action: 'counter', expectedVersion: 4, totalMinor: 1, date: submission.date, offerId: offer.id };
  await reply('client', id, counter);
  await reply('client', id, counter, 409);
  await reply('client', id, { action: 'accept', expectedVersion: 5, offerId: offer.id }, 409);
  const schedule = (await reply('supplier', id, { action: 'schedule', expectedVersion: 5, readyAt })).deal.events.at(-1);
  assert.equal(schedule.totalMinor, 58000);
  const accepted = await reply('client', id, { action: 'accept', expectedVersion: 6, offerId: schedule.id });
  assert.equal(accepted.deal.payment.totalMinor, 58000);
  assert.equal(JSON.stringify(accepted).includes('unitMinor'), false);
  const pay = { expectedVersion: 7, payment: { method: 'qr' } };
  await client(path + '/checkout', { ...pay, payment: { method: 'cash' } }, 409);
  const order = await client(path + '/checkout', pay, 200, 'pay');
  assert.deepEqual(await client(path + '/checkout', pay, 200, 'pay'), order);
  await client(path + '/checkout', pay, 409);
  const store = await loadStore(db);
  assert.equal(store.orders.length, 1);
  const placed = store.orders[0];
  assert.equal(placed.supplierSubtotalMinor, 40000);
  assert.equal(placed.totalMinor, 58000);
  assert.equal(placed.payments.initial.status, 'not_submitted');
  assert.equal(placed.fileCheck.status, 'pending');
  assert.equal(placed.payoutPlanVersion, 2);
  assert.equal((await client('/shops', job)).shops[0].price.totalMinor, 87000);
});

test('inclusive Admin intake uses the existing queue and transfers assignment and private notes once', { skip }, async t => {
  const { call, client, reply, db } = await setup(t, s => {
    for (const clientId of ['client', 'other']) s.clientAddresses.push({ id: clientId, clientId, label: 'Work',
      addressLine: 'Example destination', point: { lat: 7.07, lng: 125.6 }, createdAt: AT, updatedAt: AT });
  });
  const big = { ...job, target: 'admin', need: 'Print for an event', date: submission.date, quantity: 1000 };
  await client('/requests', { ...big, quantity: 900 }, 409);
  await client('/requests', { ...submission, quantity: 1000 }, 409);
  const { id } = (await client('/requests', big, 201)).deal;
  const list = () => call('ops', 'GET', '/ops/big-orders');
  const queue = await list();
  assert.equal(queue.counts.total, 1);
  assert.equal(queue.items[0].requestId, id);
  assert.equal(queue.items[0].orderId, null);
  assert.equal((await loadStore(db)).orders.length, 0);
  await call('supplier', 'GET', '/supplier/order-flow/requests/' + id, null, 404);
  const offer = { expectedVersion: 1, action: 'offer', readyAt, supplierId: 'supplier', addressId: null, fileChecked: true, shopConfirmed: true };
  await reply('ops', id, offer, 409);
  await call('ops', 'POST', '/ops/big-orders/' + id + '/assign', { expectedVersion: 1 });
  await call('ops', 'POST', '/ops/big-orders/' + id + '/notes', { expectedVersion: 2, note: 'staff only' });
  const detail = '/ops/order-flow/requests/' + id;
  assert.equal((await call('admin', 'GET', detail)).request.destinations, undefined);
  assert.deepEqual((await call('ops', 'GET', detail)).request.destinations, [{ addressId: 'client', label: 'Work' }]);
  await reply('ops', id, { ...offer, addressId: undefined }, 400);
  await reply('ops', id, { ...offer, addressId: 'other' }, 403);
  const card = await reply('ops', id, { ...offer, addressId: 'client' });
  assert.equal(card.deal.events[0].deliveryAddress, 'Example destination');
  const accepted = await reply('client', id, { expectedVersion: 2, action: 'accept', offerId: card.deal.events[0].id });
  assert.equal(accepted.deal.supplierId, null);
  assert.equal(JSON.stringify(accepted).includes('staff only'), false);
  const order = await client('/requests/' + id + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } });
  const after = await list();
  assert.equal(after.counts.total, 1);
  assert.equal(after.items[0].orderId, order.orderId);
  const store = await loadStore(db);
  assert.equal(store.orders[0].bigOrder.notes[0].note, 'staff only');
  assert.equal(store.orders[0].bigOrder.requestId, id);
});

test('normal Express is fixed, counts detected pages, and opens the existing accept-first payment window', { skip }, async t => {
  const { add, client, reply, db } = await setup(t);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const body = { ...submission, serviceId: 'ap_document_printing', quantity: 2,
    specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' } };
  assert.equal((await client('/shops', body)).shops[0]?.price.printedPages, 8);
  const { id, priceMode } = (await client('/requests', body, 201)).deal;
  assert.equal(priceMode, 'fixed');
  await reply('supplier', id, { expectedVersion: 1, action: 'offer', unitMinor: 500, readyAt }, 409);
  const accepted = await reply('supplier', id, { expectedVersion: 1, action: 'accept', fileChecked: true });
  assert.equal(accepted.deal.status, 'agreed');
  const pay = { expectedVersion: 2, payment: { method: 'qr' } };
  await client('/requests/' + id + '/checkout', pay, 409);
  const { payment } = (await client('/requests/' + id)).deal;
  const order = await client('/requests/' + id + '/checkout', { ...pay, looksRight: true, expressConfirmation: payment.expressConfirmation });
  assert.equal(order.express, true);
  const placed = (await loadStore(db)).orders[0];
  assert.equal(placed.state, 'awaiting_initial_payment');
  assert.equal(placed.expressOrder.priceMode, 'fixed');
  assert.equal(placed.serviceFeeSchedule.version, 3);
  assert.equal(placed.fileCheck.status, 'passed');
});

test('delivery uses the owning address and rechecks eligibility, price, file and limit before committing', { skip }, async t => {
  const { client, reply, db } = await setup(t, s => {
    s.settings.cash = { ...s.settings.cash, enabled: true };
    for (const clientId of ['client', 'other']) s.clientAddresses.push({ id: clientId, clientId, label: 'Work',
      addressLine: 'Example destination', point: { lat: 7.07, lng: 125.6 }, createdAt: AT, updatedAt: AT });
  });
  await client('/requests', { ...submission, addressId: 'other' }, 403);
  const { id } = (await client('/requests', { ...submission, addressId: 'client' }, 201)).deal;
  const offer = await reply('supplier', id, { action: 'offer', fileChecked: true, readyAt, expectedVersion: 1 });
  const accepted = await reply('client', id, { action: 'accept', offerId: offer.deal.events[0].id, expectedVersion: 2 });
  const { payment } = accepted.deal;
  assert.equal(payment.deliveryAddress, 'Example destination');
  assert.deepEqual(payment.methods.sort(), ['cash', 'qr']);
  assert.equal(payment.items.reduce((sum, i) => sum + i.amountMinor, 0), payment.totalMinor);
  const pay = { expectedVersion: 3, payment: { method: 'cash' } };
  const path = '/requests/' + id + '/checkout';
  const change = mutate => db.transaction(async () => {
    const s = await loadStore(db);
    mutate(s);
    await saveStore(db, s);
  });
  const select = {
    address: s => s.clientAddresses.find(a => a.clientId === 'client'),
    file: s => s.files.find(f => f.fileId === 'art'),
    listing: s => s.catalogItems.find(i => i.templateData?.addProductsServiceId === job.serviceId),
    service: s => s.addProductsServices.find(p => p.id === job.serviceId),
  };
  for (const { pick, key, next } of [
    { pick: select.address, key: 'addressLine', next: 'Changed' },
    { pick: select.file, key: 'artworkCheck', next: { status: 'failed' } },
    { pick: select.listing, key: 'active', next: false },
    { pick: select.listing, key: 'basePriceMinor', next: 31000 },
    { pick: select.service, key: 'bigOrderLimit', next: { quantity: 200, unit: 'pcs' } },
  ]) {
    const old = pick(await loadStore(db))[key];
    await change(s => { pick(s)[key] = next; });
    await client(path, pay, 409);
    await change(s => { pick(s)[key] = old; });
  }
  assert.equal((await loadStore(db)).orders.length, 0);
  await client(path, pay);
  const order = (await loadStore(db)).orders[0];
  assert.equal(order.paymentPlan, 'cash_delivery');
  assert.equal(order.payoutPlanVersion, 3);
  assert.equal(order.totalMinor, payment.totalMinor);
});

test('big Express is negotiable only through Admin and normal requests expire on the configured window', { skip }, async t => {
  const { client, reply, db, add, call } = await setup(t);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const body = { ...submission, serviceId: 'ap_document_printing', quantity: 249,
    specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' } };
  const pending = (await client('/requests', body, 201)).deal;
  assert.equal(Date.parse(pending.expiresAt) - Date.parse(AT), 60000);
  await db.query("UPDATE order_flow_requests SET data=jsonb_set(data,'{expiresAt}',to_jsonb($1::text)) WHERE id=$2", [AT, pending.id]);
  assert.equal((await client('/requests/' + pending.id)).deal.status, 'expired');
  await reply('supplier', pending.id, { action: 'accept', expectedVersion: 1, fileChecked: true }, 409);
  await client('/requests', { ...body, quantity: 250 }, 409);
  const big = await client('/requests', { ...body, target: 'admin', quantity: 250, need: 'A large print run' }, 201);
  assert.equal(big.deal.supplierId, null);
  assert.equal(big.deal.priceMode, 'negotiable');
  assert.equal((await call('ops', 'GET', '/ops/big-orders')).items[0].bigOrder.triggers[0].orderedQuantity, 1000);
  const { version } = await call('admin', 'GET', '/settings');
  await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'End trial', newOrderFlow: { enabled: false } });
  assert.equal((await call('ops', 'GET', '/ops/big-orders')).counts.total, 0);
  await client('/requests/' + big.deal.id, null, 404);
  await call('supplier', 'GET', '/supplier/order-flow/requests', null, 404);
});

test('link probes bind the exact revision and checkout requires a fresh check', { skip }, async t => {
  const { db } = await setup(t);
  const store = await loadStore(db);
  const link = { formatCode: 'canva_link', url: 'https://www.canva.com/design/fixture/view' };
  const args = (actor, path, body) => ({ req: { method: 'POST', headers: { 'idempotency-key': createId('test') } },
    url: new URL(path, 'http://test'), store, user: actor, readBody: async () => body, now: () => AT,
    id: createId, audit: () => {}, presign: async () => 'signed' });
  const body = { ...submission, artworkLinks: [link] };
  const send = args(actors.client, base + '/requests', body);
  const probe = (call, ok) => prepareFlowLinks(call.req, call.url.pathname, body, store, actors.client, async () => ({ ok }));
  await assert.rejects(probe(send, false), { code: 'artwork_link_check_failed' });
  await probe(send, true);
  const { id } = (await routeOrderFlow(send)).body.deal;
  const path = '/order-flow/requests/' + id;
  const offer = await routeOrderFlow(args(actors.supplier, '/supplier' + path + '/reply',
    { action: 'offer', fileChecked: true, readyAt, expectedVersion: 1 }));
  await routeOrderFlow(args(actors.client, '/me' + path + '/reply',
    { action: 'accept', offerId: offer.body.deal.events[0].id, expectedVersion: 2 }));
  const pay = { expectedVersion: 3, payment: { method: 'qr' } };
  const checkout = args(actors.client, '/me' + path + '/checkout', pay);
  await assert.rejects(routeOrderFlow(checkout), { code: 'artwork_check_required' });
  await prepareFlowLinks(checkout.req, checkout.url.pathname, pay, store, actors.client, async () => ({ ok: true }));
  await routeOrderFlow(checkout);
  assert.deepEqual(store.orderLineItems[0].artworkLinks, [link]);
});

test('Plans use the Express preview worker and Admin intake never creates a payable order without confirmation', { skip }, async t => {
  const { add, client, db, call, reply } = await setup(t);
  await add({ addProductsServiceId: 'ap_plans', readyTime: 60,
    prices: [{ optionKey: 'whiteprint_bw.a2_20x30', priceMinor: 2000 }] });
  const body = { ...job, serviceId: 'ap_plans', quantity: 1, specs: { box: 'whiteprint_bw.a2_20x30', layout: 'fit_to_paper' } };
  const preview = await client('/shops', body, 202);
  assert.equal(preview.previewPending, true);
  assert.equal((await loadStore(db)).files.find(f => f.fileId === 'art').colourAnalyses[0].request.express.productType, 'plans');
  const { id } = (await client('/requests', { ...body, quantity: 25, target: 'admin', need: 'Plan set', date: submission.date }, 201)).deal;
  await call('ops', 'POST', '/ops/big-orders/' + id + '/assign', { expectedVersion: 1 });
  await reply('ops', id, { action: 'offer', fileChecked: true, supplierId: 'supplier', addressId: null, readyAt, expectedVersion: 1 }, 409);
  await call('ops', 'POST', '/ops/big-orders/' + id + '/status', { status: 'closed', reason: 'Withdrawn', expectedVersion: 2 });
  const closed = await client('/requests/' + id);
  assert.equal(closed.deal.status, 'declined');
  assert.equal(closed.deal.version, 2);
  assert.equal((await loadStore(db)).orders.length, 0);
});

test('delivery-only maps hide home pins, enforce delivery minimums and reject withdrawn artwork', { skip }, async t => {
  const { db, add } = await setup(t);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const store = await loadStore(db);
  const origin = { lat: 7.06, lng: 125.6 };
  const quote = async body => (await routeOrderFlow({ store, user: actors.client, req: { method: 'POST' },
    url: new URL(base + '/shops', 'http://test'), readBody: async () => ({ ...body, origin }),
    now: () => AT, id: createId })).body.shops;
  store.settings.hubPickupEnabled = false;
  assert.equal((await quote(job))[0].pickup, null);
  const shop = store.supplierProfiles.find(p => p.userId === 'supplier');
  Object.assign(shop, { supplierType: 'home', homeVerificationTypes: ['tin', 'barangay_clearance'], pickupAvailable: false, barangay: 'Test area',
    homePrinter: { startedAt: AT, starterApprovedAt: AT, online: true, location: { ...shop.shop },
      pinConsent: { accepted: true }, privacyAgreement: { accepted: true } } });
  await assert.rejects(quote(job), { code: 'service_unavailable' });
  const docs = { ...job, serviceId: 'ap_document_printing', quantity: 5,
    specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' } };
  assert.deepEqual(await quote({ ...docs, quantity: 1 }), []);
  const [home] = await quote(docs);
  assert.equal(home.name, 'Test area');
  assert.equal(home.location, null);
  assert.equal(home.pickup, null);
  assert.equal(home.deliveryAvailable, true);
  assert.equal(home.distanceMeters % 500, 0);
  shop.mapVisibility = { clients: false };
  await assert.rejects(quote(docs), { code: 'service_unavailable' });
  delete shop.mapVisibility;
  store.files.find(f => f.fileId === 'art').savedFileDeletionRequestedAt = AT;
  await assert.rejects(quote(docs), { code: 'artwork_file_check_failed' });
});
