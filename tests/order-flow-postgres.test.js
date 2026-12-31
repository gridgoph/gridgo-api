import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { plan, preparePaperFile } from './fixtures/paper-prices.js';
import { canPrintPaperOrder } from '../src/paper-express.js';
import { expressPrintRequest } from '../src/express-print.js';
import { analysisKey } from '../src/colour-analysis.js';
import { expressOfferOutcomes } from '../src/express-checkout-rules.js';
import { selectActorRole } from '../src/authorization-context.js';
import { seedLegalDocuments } from '../src/legal.js';
import { DEFAULT_SERVICE_FEE_SCHEDULE } from '../src/service-fee.js';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { prepareFlowLinks, routeOrderFlow } from '../src/order-flow.js';
import { addMember, addPartner } from './fixtures/organization-members.js';
import { routeExpressOrders } from '../src/express-routes.js';
import { onTimeRate } from '../src/order-match.js';
import { publicOrderFor } from '../src/operational-model.js';
import { fixture, AT, actors, id as createId, call as reschedule, audit } from './fixtures/reschedule.js';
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

async function setup(t, configure = null, options = {}) {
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
  const api = await apiForTest(t, { ...domainClockEnv(AT), GRIDGO_CEO_USER_ID: options.policyEditor || '' }, options);
  const call = async (user, method, path, body, status = 200, key) => {
    const res = await api(user, method, path, body, { key });
    assert.equal(res.status, status, [user, method, path, JSON.stringify(res.body).slice(0, 500)].join(' '));
    return res.body;
  };
  const add = async (body, owner = 'supplier') => {
    const { item } = await call(owner, 'POST', '/me/template-products', body, 201);
    await call('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision', { expectedVersion: item.version, status: 'approved' });
  };
  await add({ addProductsServiceId: 'ap_flyers', readyTime: '2_3_days', unit: { code: 'pack', packQty: 100 },
    minimumOrder: { pieces: 150 }, prices: [{ optionKey: 'a6.one_side', priceMinor: 30000 }] });
  const client = (path, body, status, key) => call('client', body ? 'POST' : 'GET', base + path, body, status, key);
  const reply = (user, id, body, status) => call(user, 'POST', '/' + (user === 'client' ? 'me' : user) + '/order-flow/requests/' + id + '/reply', body, status);
  return { db, call, client, reply, add, api };
}

test('off is unavailable, then services and quotes use approved boxes, whole packs, owned artwork and server prices', { skip }, async t => {
  const { call, client } = await setup(t, s => delete s.settings.newOrderFlow);
  const path = '/services?categoryCode=marketing_collateral';
  const { version, settings } = await call('client', 'GET', '/settings');
  assert.deepEqual(settings.newOrderFlow, { enabled: false });
  await client(path, null, 404);
  await client('/requests', submission, 404);
  await client('/requests', null, 404);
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
  assert.match(detail.request.job.files[0].file.downloadUrl, /^https?:.*X-Amz-Signature=/);
  assert.equal(resumed.request.job.files[0].file.downloadUrl, undefined);
  const msg = await reply('client', id, { action: 'message', text: 'Call 09123456789', expectedVersion: 1 });
  assert.equal(msg.deal.events[0].text, 'Call [masked]');
  await reply('supplier', id, { action: 'offer', expectedVersion: 2, readyAt }, 409);
  await reply('supplier', id, { action: 'check', expectedVersion: 2 });
  const offer = (await reply('supplier', id, { action: 'offer', expectedVersion: 3, readyAt, unitMinor: 20000 })).deal.events.at(-1);
  assert.equal(offer.totalMinor, 58000);
  const counter = { action: 'counter', expectedVersion: 4, totalMinor: 1, date: submission.date, offerId: offer.id };
  await reply('client', id, counter);
  assert.equal((await call('supplier', 'GET', '/supplier/order-flow' + path)).deal.currentCounterId, null);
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
  assert.equal(placed.promiseBy, readyAt);
  assert.equal(placed.readyBy, readyAt);
  assert.equal(placed.scheduling.readyBy, readyAt);
  assert.deepEqual(onTimeRate({ ...store, orders: [{ ...placed, readyAt }] }, 'supplier'), { count: 1, rate: 1 });
  const pathForChange = '/orders/' + placed.id + '/reschedule-request';
  placed.state = 'production';
  placed.fileCheck.status = 'passed';
  const nextReady = '2026-10-15T06:00:00.000Z';
  await reschedule(store, 'supplier', '', { reason: 'Equipment repair', proposedReadyBy: nextReady }, { path: pathForChange });
  assert.equal(placed.rescheduleRequest.originalReadyBy, readyAt);
  await reschedule(store, 'client', 'answer', { requestId: placed.rescheduleRequest.id, answer: 'accept' }, { path: pathForChange + '/answer' });
  assert.equal(publicOrderFor(placed, actors.supplier, store).promisedDate, nextReady);
  assert.equal(publicOrderFor(placed, actors.client, store).promiseBy, nextReady);
  assert.equal(publicOrderFor(placed, actors.client, store).scheduling.readyBy, nextReady);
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
  assert.equal(store.orders[0].promiseBy, readyAt);
  assert.equal(store.orders[0].readyBy, readyAt);
  assert.equal(store.orders[0].bigOrder.requestId, id);
  assert.ok(store.notifications.some(n => n.type === 'ops_big_order_assigned' && n.orderFlowRequestId === id));
  assert.ok(store.notifications.some(n => n.type === 'ops_big_order_note' && n.orderFlowRequestId === id));
  const acceptedBy = store.notifications.filter(n => n.orderFlowRequestId === id && n.title === 'Offer accepted');
  assert.deepEqual(acceptedBy.map(n => n.userId), ['ops']);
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
  assert.equal(accepted.deal.shopPayMinor, 2400);
  const pay = { expectedVersion: 2, payment: { method: 'qr' } };
  await client('/requests/' + id + '/checkout', pay, 409);
  const { payment } = (await client('/requests/' + id)).deal;
  const order = await client('/requests/' + id + '/checkout', { ...pay, looksRight: true, expressConfirmation: payment.expressConfirmation });
  assert.equal(order.express, true);
  const store = await loadStore(db);
  const placed = store.orders[0];
  assert.deepEqual(store.notifications.filter(n => n.orderFlowRequestId === id).map(n => n.title).sort(),
    ['New Express request', 'Ready to pay']);
  assert.ok(!store.notifications.some(n => n.type === 'express_order' && n.body.includes('accepted')));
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
  enableFlow(store);
  const now = async quantity => (await routeOrderFlow({ store, user: actors.client, req: { method: 'POST' },
    url: new URL(flow + '/shops', 'http://test'), readBody: async () => ({ ...docs, origin, quantity, mode: 'now' }),
    now: () => AT, id: createId })).body;
  assert.equal((await now(1)).pick, null);
  const immediate = await now(5);
  assert.equal(immediate.pick.supplierId, 'supplier');
  assert.equal(immediate.shops[0].pickup, null);
  assert.equal(immediate.shops[0].location, null);
  assert.ok(immediate.shops[0].price.totalMinor < home.price.totalMinor);
  delete shop.supplierType;
  delete shop.barangay;
  shop.homePrinter.barangay = 'Home area';
  const [fallback] = await quote(docs);
  assert.equal(fallback.name, 'Home area');
  assert.equal(fallback.location, null);
  delete shop.homePrinter.barangay;
  assert.equal((await quote(docs))[0].name, 'Barangay unavailable');
  shop.mapVisibility = { clients: false };
  await assert.rejects(quote(docs), { code: 'service_unavailable' });
  delete shop.mapVisibility;
  store.files.find(f => f.fileId === 'art').savedFileDeletionRequestedAt = AT;
  await assert.rejects(quote(docs), { code: 'artwork_file_check_failed' });
});

const documents = { ...submission, serviceId: 'ap_document_printing', quantity: 1,
  specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' } };
const documentTable = { addProductsServiceId: documents.serviceId, readyTime: 15,
  prices: [{ optionKey: 'bw.a4', priceMinor: 300 }, { optionKey: 'light.a4', priceMinor: 500 },
    { optionKey: 'full.a4', priceMinor: 1000 }] };

test('measured A4 quotes and checkout use the prepared page tiers on that listing', { skip }, async t => {
  const { add, client, reply, db } = await setup(t, store => {
    const source = store.files.find(f => f.fileId === 'art');
    const request = expressPrintRequest(store.settings, { paper: 'a4', colourMode: 'auto',
      layout: 'fit_to_paper', sides: 'one' }, 'documents');
    const key = analysisKey(request);
    for (const [fileId, coverage] of Object.entries({ mono: [0, 0], mixed: [0, 6000] })) {
      const outputFileId = 'out_' + fileId;
      const file = { ...source, fileId, objectKey: 'private/' + fileId, detected: { pageCount: 2 }, references: [] };
      const pages = coverage.map((strongColourBps, i) => ({ page: i + 1, strongColourBps, printColour: strongColourBps ? 'colour' : 'bw' }));
      store.files.push({ ...file, colourAnalyses: [{ key, request, status: 'ready', requestedAt: AT, completedAt: AT, outputFileId, pages }] },
        { ...file, fileId: outputFileId, objectKey: 'private/' + outputFileId, references: [], expressRendering: { key, sourceFileId: fileId } });
    }
  });
  await add(documentTable);
  for (const [fileId, subtotal] of [['mono', 600], ['mixed', 1300]]) {
    const body = { ...documents, specs: { ...documents.specs, box: 'light.a4' }, fileIds: [fileId] };
    const { shops } = await client('/shops', body);
    assert.equal(shops.length, 1);
    const { id } = (await client('/requests', body, 201)).deal;
    const answer = await reply('supplier', id, { action: 'accept', expectedVersion: 1, fileChecked: true });
    assert.equal(answer.deal.shopPayMinor, subtotal);
    const { payment } = (await client('/requests/' + id)).deal;
    assert.equal(payment.totalMinor, shops[0].price.totalMinor);
    const order = await client('/requests/' + id + '/checkout', { expectedVersion: 2, looksRight: true,
      expressConfirmation: payment.expressConfirmation, payment: { method: 'qr' } });
    assert.equal((await loadStore(db)).orders.find(o => o.id === order.orderId).supplierSubtotalMinor, subtotal);
  }
});

test('multi-role Admin and client complete a big Express quote with client artwork consent and no shop offer', { skip }, async t => {
  const { db, add, call } = await setup(t, store => {
    store.userRoleMemberships.push({ userId: 'other', role: 'ops_admin', createdAt: AT },
      { userId: 'replacement', role: 'client', createdAt: AT });
    store.clientProfiles.push({ userId: 'replacement', clientKind: 'personal', updatedAt: AT });
    store.files.find(f => f.fileId === 'art').ownerId = 'replacement';
  });
  await db.transaction(() => seedLegalDocuments(db));
  await add(documentTable);
  const { id } = (await call('replacement', 'POST', base + '/requests', { ...documents, target: 'admin',
    quantity: 250, need: 'Event copies' }, 201)).deal;
  const path = '/order-flow/requests/' + id;
  await call('other', 'POST', '/ops/big-orders/' + id + '/assign', { expectedVersion: 1 });
  assert.equal((await call('other', 'GET', '/ops' + path)).deal.id, id);
  await call('client', 'GET', '/ops' + path, null, 403);
  const offer = await call('other', 'POST', '/ops' + path + '/reply', { action: 'offer', readyAt, unitMinor: 200,
    expectedVersion: 1, supplierId: 'supplier', addressId: null, fileChecked: true, shopConfirmed: true });
  const { deal } = await call('replacement', 'POST', '/me' + path + '/reply', { action: 'accept',
    expectedVersion: 2, offerId: offer.deal.events[0].id });
  const { orderId } = await call('replacement', 'POST', '/me' + path + '/checkout', { expectedVersion: 3,
    looksRight: true, expressConfirmation: deal.payment.expressConfirmation, payment: { method: 'qr' },
    legalConsentVersion: 1, artworkRights: { accepted: true, versionIds: ['acceptable-use-1'], method: 'checkbox', app: 'client', device: 'test' } });
  const store = await loadStore(db);
  assert.equal(store.orders[0].supplierSubtotalMinor, 200000);
  assert.equal(store.orders[0].totalMinor, deal.agreedMinor);
  assert.equal(store.orders[0].expressOrder.priceMode, 'discussion');
  assert.equal(store.orders[0].bigOrder.requestId, id);
  assert.equal(store.auditLog.find(a => a.action === 'express.accepted').actorRole, 'ops_admin');
  assert.deepEqual((await db.query("SELECT user_id FROM legal_acceptances WHERE purpose='artwork' AND order_id=$1", [orderId])).rows,
    [{ user_id: 'replacement' }]);
  assert.ok(!store.notifications.some(n => n.type === 'shop_express_offer'));
  assert.deepEqual(expressOfferOutcomes(store, 'supplier', AT), []);
  assert.deepEqual((await call('other', 'GET', '/ops/big-orders')).items.map(i => i.orderId), [orderId]);
});

test('counter cash replay preserves the real shop response and Pay window without sending another offer', { skip }, async t => {
  const { db, add } = await setup(t);
  await add(documentTable);
  const store = await loadStore(db);
  store.settings.cash = { ...store.settings.cash, enabled: true };
  store.shopMoneyEvents = [{ id: 'policy', kind: 'policy', supplierId: 'supplier', at: AT, data: { counterCashEnabled: true, version: 1 } }];
  store.userRoleMemberships.push({ userId: 'supplier', role: 'client', createdAt: AT });
  const supplier = selectActorRole(store, store.users.find(u => u.id === 'supplier'), 'client');
  const later = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
  const post = async (user, path, body, seconds) => (await routeOrderFlow({ store, user,
    req: { method: 'POST', headers: { 'idempotency-key': path } }, url: new URL(path, 'http://test'),
    now: () => later(seconds), id: createId, audit: () => {}, readBody: async () => body })).body;
  const { id } = (await post(actors.client, base + '/requests', documents, 0)).deal;
  const path = '/order-flow/requests/' + id;
  await post(supplier, '/supplier' + path + '/reply', { action: 'accept', fileChecked: true, expectedVersion: 1 }, 30);
  const request = store.orderFlowRequests[0];
  assert.equal(request.offeredRole, 'supplier');
  assert.equal(request.expiresAt, later(330));
  const pay = { expectedVersion: 2, payment: { method: 'cash' }, looksRight: true,
    expressConfirmation: request.payment.expressConfirmation, fileReplacementAcknowledged: true };
  const checkout = seconds => post(actors.client, '/me' + path + '/checkout', pay, seconds);
  const result = await checkout(120);
  assert.deepEqual(await checkout(121), result);
  assert.equal(store.orders.length, 1);
  const [order] = store.orders;
  assert.equal(order.state, 'payment_authorized');
  assert.equal(order.paymentMethod, 'counter_cash');
  assert.equal(order.shopAcceptance.assignedAt, AT);
  assert.equal(order.shopAcceptance.acceptedAt, later(30));
  assert.equal(order.expressOrder.payBy, later(330));
  assert.equal(store.auditLog.find(a => a.action === 'express.accepted').actorRole, 'supplier');
  assert.ok(!store.notifications.some(n => n.type === 'shop_express_offer'));
  assert.deepEqual(expressOfferOutcomes(store, 'supplier', later(121)), []);
  assert.equal(order.expressOrder.handoverVersion, 2);
  assert.equal(order.expressOrder.pickupCode, undefined);
  assert.equal(order.promiseBy, request.readyAt);
  order.state = 'ready_for_dispatch';
  const express = (user, action, body) => routeExpressOrders({ req: { method: 'POST' },
    url: new URL('/orders/' + order.id + '/express/' + action, 'http://test'), store, user, database: db,
    now: () => later(600), id: createId, audit: () => {}, readBody: async () => body });
  const { body } = await express(actors.client, 'on-my-way', {});
  assert.ok('expressOrder' in body && 'pickupPin' in body.expressOrder);
  const code = body.expressOrder.pickupPin;
  assert.match(code, /^\d{6}$/);
  await assert.rejects(express(actors.supplier, 'pickup', { code }), { code: 'express_cash_confirmation_required' });
  assert.equal(order.state, 'ready_for_dispatch');
  assert.equal(order.payments.initial.status, 'not_submitted');
  await express(actors.supplier, 'pickup', { code, cashReceived: true });
  assert.equal(order.payments.initial.confirmationSource, 'counter_cash');
  assert.equal(order.expressOrder.pickupHandover.cashReceived, true);
  assert.equal(store.shopMoneyEvents.filter(e => e.key === 'counter:' + order.id).length, 1);
});

test('Admin intake protects saved artwork until expiry and projects the same status on every read', { skip }, async t => {
  const { db, call, client } = await setup(t, s => { s.files.find(f => f.fileId === 'art').savedAt = AT; });
  const { id } = (await client('/requests', { ...job, target: 'admin', need: 'Event prints',
    date: submission.date, quantity: 1000 }, 201)).deal;
  assert.equal((await call('client', 'DELETE', '/me/files/art', null, 409)).error, 'file_in_use');
  const detail = '/ops/order-flow/requests/' + id;
  assert.match((await call('ops', 'GET', detail)).request.job.files[0].file.downloadUrl, /^https?:.*X-Amz-Signature=/);
  await db.query("UPDATE order_flow_requests SET data=jsonb_set(data,'{expiresAt}',to_jsonb($1::text)) WHERE id=$2", [AT, id]);
  assert.equal((await call('ops', 'GET', detail)).deal.status, 'expired');
  assert.equal((await call('ops', 'GET', '/ops/big-orders')).items[0].orderState, 'expired');
  assert.equal((await call('ops', 'GET', '/ops/big-orders/' + id)).bigOrder.orderState, 'expired');
  assert.equal((await call('client', 'DELETE', '/me/files/art')).file.state, 'deleted');
});

test('client open list tracks the next actor across categories and hides closed and foreign requests', { skip }, async t => {
  const { call, client, reply, add } = await setup(t);
  await add(documentTable);
  const { id, expiresAt } = (await client('/requests', submission, 201)).deal;
  const list = async () => (await client('/requests')).requests;
  const summary = { id, status: 'waiting', actionBy: 'supplier', summary: 'Flyers · 200',
    version: 1, categoryCode: 'marketing_collateral', expiresAt };
  assert.deepEqual(await list(), [summary]);
  assert.deepEqual((await client('/services?categoryCode=marketing_collateral')).requests, [summary]);
  assert.deepEqual((await call('other', 'GET', base + '/requests')).requests, []);
  const fixed = (await client('/requests', documents, 201)).deal;
  const big = (await client('/requests', { ...job, quantity: 1000, target: 'admin', need: 'Event', date: submission.date }, 201)).deal;
  assert.equal((await list()).length, 3);
  assert.equal((await list()).find(r => r.id === big.id).actionBy, 'admin');
  await reply('supplier', fixed.id, { action: 'decline', expectedVersion: 1 });
  const offer = (await reply('supplier', id, { action: 'offer', fileChecked: true, readyAt, expectedVersion: 1 })).deal.events[0];
  await reply('client', id, { action: 'message', text: 'Thanks', expectedVersion: 2 });
  assert.deepEqual((await list()).find(r => r.id === id), { ...summary, version: 3, status: 'discussing', actionBy: 'client' });
  await reply('client', id, { action: 'accept', expectedVersion: 3, offerId: offer.id });
  assert.deepEqual((await list()).find(r => r.id === id), { ...summary, version: 4, status: 'agreed', actionBy: 'client' });
  await client('/requests/' + id + '/checkout', { expectedVersion: 4, payment: { method: 'qr' } });
  assert.deepEqual((await list()).map(r => r.id), [big.id]);
});

test('a counter is quoted with the perk and whole packs, accepted once under concurrent writes and checked out unchanged', { skip }, async t => {
  const { db, call, client, reply, api } = await setup(t, store => {
    const partner = { at: AT, orgId: 'org' };
    addPartner(store, { ...partner, perk: {} });
    addMember(store, 'client', partner);
  });
  const { id } = (await client('/requests', submission, 201)).deal;
  const path = '/supplier/order-flow/requests/' + id;
  const read = async () => (await call('supplier', 'GET', path)).deal;
  assert.equal((await read()).shopPayMinor, 60000);
  const offer = (await reply('supplier', id, { action: 'offer', fileChecked: true, readyAt, unitMinor: 35000, expectedVersion: 1 })).deal.events[0];
  assert.equal(offer.shopPayMinor, 70000);
  assert.equal(offer.totalMinor, 100500);
  const counter = (await reply('client', id, { action: 'counter', expectedVersion: 2, totalMinor: 57001,
    offerId: offer.id, date: '2026-10-15' })).deal;
  assert.doesNotMatch(JSON.stringify(counter), /shopPayMinor|currentCounterId|unitMinor|binding/);
  const shop = await read();
  assert.doesNotMatch(JSON.stringify(shop), /payment|discount|membership|memberPerk|serviceFee|Sample Guild|unitMinor|binding/i);
  assert.equal(shop.events.at(-1).shopPayMinor, 40000);
  assert.equal(shop.events.at(-1).readyAt, '2026-10-15T06:00:00.000Z');
  assert.equal(shop.currentCounterId, counter.events.at(-1).id);
  assert.equal((await client('/requests')).requests[0].actionBy, 'supplier');
  const accept = { action: 'accept_counter', counterId: shop.currentCounterId, expectedVersion: 3 };
  await reply('supplier', id, { ...accept, expectedVersion: 2 }, 409);
  await reply('supplier', id, { ...accept, counterId: offer.id }, 409);
  await reply('client', id, accept, 409);
  await call('replacement', 'POST', path + '/reply', accept, 404);
  const keys = ['tap-one', 'tap-two'];
  const results = await Promise.all(keys.map(key => api('supplier', 'POST', path + '/reply', accept, { key })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winner = results.findIndex(r => r.status === 200);
  const agreed = results[winner].body.deal;
  assert.deepEqual((await call('supplier', 'POST', path + '/reply', accept, 200, keys[winner])).deal, agreed);
  assert.equal(agreed.status, 'agreed');
  assert.equal(agreed.currentCounterId, null);
  assert.equal(agreed.shopPayMinor, 40000);
  assert.equal(agreed.agreedMinor, 57000);
  assert.equal((await client('/requests/' + id)).deal.payment.totalMinor, 57000);
  await client('/requests/' + id + '/checkout', { expectedVersion: 4, payment: { method: 'qr' } });
  const store = await loadStore(db);
  assert.equal(store.orders[0].totalMinor, 57000);
  assert.equal(store.orders[0].supplierSubtotalMinor, 40000);
  assert.equal(store.orders[0].promiseBy, shop.events.at(-1).readyAt);
  assert.equal(store.notifications.filter(n => n.orderFlowRequestId === id && n.userId === 'client').length, 2);
});

test('request notices reach the other side with the request ID, amount and Express window', { skip }, async t => {
  const { db, client, reply, call, add } = await setup(t);
  await add(documentTable);
  const inbox = async (user, id) => (await call(user, 'GET', '/notifications')).notifications.filter(n => n.orderFlowRequestId === id);
  const { id } = (await client('/requests', submission, 201)).deal;
  assert.deepEqual((await inbox('supplier', id)).map(n => n.title), ['New print request']);
  const offer = (await reply('supplier', id, { action: 'offer', readyAt, expectedVersion: 1, fileChecked: true, unitMinor: 35000 })).deal.events[0];
  const [notice] = await inbox('client', id);
  assert.equal(notice.body, 'Fixture shop offers ₱1,015.00.');
  await reply('client', id, { action: 'counter', expectedVersion: 2, date: submission.date, totalMinor: 58000, offerId: offer.id });
  assert.ok((await inbox('supplier', id)).some(n => n.title === 'Client counter' && n.body.includes('₱580.00')));
  const revised = (await reply('supplier', id, { action: 'schedule', readyAt, expectedVersion: 3 })).deal.events.at(-1);
  await reply('client', id, { action: 'accept', expectedVersion: 4, offerId: revised.id });
  assert.equal((await inbox('supplier', id)).filter(n => n.title === 'Offer accepted').length, 1);
  assert.equal((await inbox('client', id)).filter(n => n.title === 'Ready to pay').length, 1);
  const fixed = (await client('/requests', documents, 201)).deal;
  const [urgent] = await inbox('supplier', fixed.id);
  assert.equal(urgent.title, 'New Express request');
  assert.equal(urgent.body, 'Answer in 60 seconds.');
  await reply('supplier', fixed.id, { action: 'decline', expectedVersion: 1 });
  assert.equal((await inbox('client', fixed.id))[0].title, 'Your request was declined');
  const big = (await client('/requests', { ...job, target: 'admin', need: 'Event', quantity: 1000, date: submission.date }, 201)).deal;
  const notices = (await loadStore(db)).notifications.filter(n => n.orderFlowRequestId);
  assert.deepEqual(notices.filter(n => n.appRole.endsWith('admin')).map(n => n.orderFlowRequestId), [big.id, big.id]);
  assert.deepEqual(notices.filter(n => n.orderFlowRequestId === big.id).map(n => n.type), ['ops_big_order_queued', 'ops_big_order_queued']);
});

test('expired requests send one durable notice per party even across multiple lifecycle passes', { skip }, async t => {
  const { db, client } = await setup(t);
  const { id, expiresAt } = (await client('/requests', submission, 201)).deal;
  const { expireOrderFlowRequests, orderFlowExpiryDue } = await import('../src/order-flow.js');
  const store = await loadStore(db);
  const sweep = at => expireOrderFlowRequests(store, { at, id: createId, audit });
  assert.equal(await orderFlowExpiryDue(db, AT), false);
  assert.equal(await orderFlowExpiryDue(db, expiresAt), true);
  store.settings.newOrderFlow.enabled = false;
  assert.equal(sweep(expiresAt), false);
  store.settings.newOrderFlow.enabled = true;
  assert.equal(sweep(AT), false);
  assert.equal(sweep(expiresAt), true);
  assert.equal(sweep(expiresAt), false);
  await db.transaction(() => saveStore(db, store));
  assert.equal(await orderFlowExpiryDue(db, expiresAt), false);
  const notices = (await loadStore(db)).notifications.filter(n => n.orderFlowRequestId === id && n.title === 'Print request expired');
  assert.deepEqual(notices.map(n => n.userId).sort(), ['client', 'supplier']);
  assert.deepEqual((await client('/requests')).requests, []);
});

test('delivery counters use bracket fees and cannot survive a destination change or a new offer', { skip }, async t => {
  const { db, client, reply, call } = await setup(t, s => {
    s.clientAddresses.push({ id: 'dest', clientId: 'client', label: 'Work', addressLine: 'Address one',
      point: { lat: 7.07, lng: 125.6 }, createdAt: AT, updatedAt: AT });
  });
  const { id } = (await client('/requests', { ...submission, addressId: 'dest' }, 201)).deal;
  const offer = (await reply('supplier', id, { action: 'offer', expectedVersion: 1, readyAt, fileChecked: true })).deal.events[0];
  const delivery = offer.totalMinor - 87000;
  assert.ok(delivery > 0);
  // 2 packs at 120,000, plus 90,000 + 10,000 in progressive fees and delivery.
  const counter = (await reply('client', id, { action: 'counter', expectedVersion: 2, offerId: offer.id,
    totalMinor: 340000 + delivery, date: submission.date })).deal.events.at(-1);
  const path = '/supplier/order-flow/requests/' + id;
  const read = async () => (await call('supplier', 'GET', path)).deal;
  assert.equal((await read()).events.at(-1).shopPayMinor, 240000);
  const accept = { action: 'accept_counter', counterId: counter.id, expectedVersion: 3 };
  await db.transaction(async () => {
    const store = await loadStore(db);
    store.clientAddresses.find(a => a.id === 'dest').addressLine = 'Address two';
    await saveStore(db, store);
  });
  assert.equal((await reply('supplier', id, accept, 409)).error, 'order_flow_changed');
  await reply('supplier', id, { action: 'offer', expectedVersion: 3, readyAt });
  assert.equal((await read()).currentCounterId, null);
  assert.equal((await reply('supplier', id, { ...accept, expectedVersion: 4 }, 409)).error, 'counter_not_current');
  assert.equal((await read()).status, 'discussing');
});

test('each option shows its lowest open shop minimum in typed units without naming a shop', { skip }, async t => {
  const { add, call, client, db } = await setup(t, s => {
    for (const supplierId of ['supplier', 'replacement']) {
      const id = 'shirts_' + supplierId;
      s.supplierServices.push({ ...s.supplierServices[0], id, supplierId, categoryCode: 'corporate_event_merch' });
      s.supplierServiceFileFormats.push({ supplierServiceId: id, formatCode: 'pdf' });
    }
  });
  const shirts = { addProductsServiceId: 'ap_shirts', readyTime: '4_7_days', unit: { code: 'shirt' },
    minimumOrder: { pieces: 10 }, prices: [{ optionKey: 'plain_shirt.front_only', priceMinor: 25000 },
      { optionKey: 'sport_shirt.front_back', priceMinor: 30000 }] };
  await add(shirts);
  const { item } = await call('replacement', 'POST', '/me/template-products',
    { ...shirts, minimumOrder: { pieces: 5 }, prices: shirts.prices.slice(0, 1) }, 201);
  await call('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision', { expectedVersion: item.version, status: 'approved' });
  const options = async (category, service) => (await client('/services?categoryCode=' + category)).services
    .find(s => s.serviceId === service).controls.find(c => c.key === 'box').options;
  const shirtOptions = () => options('corporate_event_merch', 'ap_shirts');
  const open = await shirtOptions();
  assert.deepEqual(open.map(o => [o.id, o.minimumOrderPieces]), [['plain_shirt.front_only', 5], ['sport_shirt.front_back', 10]]);
  assert.doesNotMatch(JSON.stringify(open), /supplier|replacement|Fixture shop/);
  assert.equal((await options('marketing_collateral', 'ap_flyers'))[0].minimumOrderPieces, 200);
  await add(documentTable);
  assert.equal(Object.hasOwn((await options('document_publication', documents.serviceId))[0], 'minimumOrderPieces'), false);
  await db.transaction(async () => {
    const store = await loadStore(db);
    store.supplierProfiles.find(p => p.userId === 'replacement').isClosed = true;
    await saveStore(db, store);
  });
  assert.equal((await shirtOptions())[0].minimumOrderPieces, 10);
});

test('Documents show the page rate behind the minimum and the same fee rule as live Express and checkout', { skip }, async t => {
  const { add, client, reply, db, call } = await setup(t);
  await add(documentTable);
  const read = async () => (await client('/services?categoryCode=document_publication')).services
    .find(s => s.serviceId === documents.serviceId).rates;
  assert.deepEqual(await read(), [{ unit: 'per page', clientBasePriceMinor: 800, perPageMinor: 300,
    gridgoFeeRule: { minimumMinor: 500, rateBasisPoints: 2000, roundTotalUpToMinor: 50 } }]);
  const { version } = await call('admin', 'GET', '/settings');
  await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Test custom Documents price',
    expressCheckout: { feeMinimumMinor: 375, feeRateBps: 1800, roundTotalUpTo50Centavos: false } });
  const [rate] = await read();
  assert.equal(rate.clientBasePriceMinor, 675);
  const live = await call('client', 'POST', '/express/shops', { acceptFirst: true, fulfillmentMode: 'pickup',
    location: { lat: 7.06, lng: 125.6 }, files: [{ fileId: 'art', copies: 3, colour: 'bw', paper: 'a4',
      sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
  const { price, quote } = live.shops.find(shop => shop.supplierId === 'supplier');
  assert.equal(rate.perPageMinor, price.perPageMinor);
  assert.deepEqual(rate.gridgoFeeRule, { rateBasisPoints: 1800, minimumMinor: 375, roundTotalUpToMinor: 1 });
  for (const key of Object.keys(rate.gridgoFeeRule)) assert.equal(rate.gridgoFeeRule[key], quote.gridgoFeeRule[key]);
  const { id } = (await client('/requests', { ...documents, quantity: 3 }, 201)).deal;
  const shop = await call('supplier', 'GET', '/supplier/order-flow/requests/' + id);
  assert.doesNotMatch(JSON.stringify(shop), /perPageMinor|gridgoFeeRule|rateBasisPoints/);
  await reply('supplier', id, { expectedVersion: 1, action: 'accept', fileChecked: true });
  const { payment } = (await client('/requests/' + id)).deal;
  await client('/requests/' + id + '/checkout', { expectedVersion: 2, looksRight: true,
    expressConfirmation: payment.expressConfirmation, payment: { method: 'qr' } });
  const [order] = (await loadStore(db)).orders;
  assert.equal(order.supplierSubtotalMinor, rate.perPageMinor * 12);
  assert.equal(order.serviceFeeMinor, 648);
  assert.equal(order.totalMinor, price.totalMinor);
  assert.equal(order.totalMinor, 4248);
});

const flow = '/me/one-order-flow';
const enableFlow = s => { s.settings.oneOrderFlow = { enabled: true }; };

test('one flow calendar is independent, checks actual packs and separates closed, past and secured dates', { skip }, async t => {
  const { call } = await setup(t, s => { s.settings.newOrderFlow.enabled = false; });
  const { settings, version } = await call('client', 'GET', '/settings');
  assert.deepEqual(settings.oneOrderFlow, { enabled: false });
  const calendar = (input, status) => call('client', 'POST', flow + '/calendar', input, status);
  await calendar(job, 404);
  assert.equal((await call('supplier', 'POST', shopRequests + '/absent/offer-preview', {}, 404)).error, 'not_found');
  await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Test preview', oneOrderFlow: { enabled: true } });
  await call('supplier', 'POST', flow + '/calendar', job, 403);
  await call('client', 'GET', flow + '/services?categoryCode=marketing_collateral');
  await calendar({ ...job, days: 121 }, 400);
  await calendar({ ...job, from: '2026-02-29' }, 400);
  const response = await calendar({ ...job, from: '2026-10-04', days: 10 });
  assert.equal(response.today, '2026-10-05');
  assert.equal(response.days[0].status, 'past');
  assert.equal(response.days[7].reason, 'gridgo_closed_sunday');
  assert.equal(response.expressAvailable, false);
  assert.equal(response.earliestDay, response.earliestSecuredDay);
  assert.ok(response.earliestDay);
  assert.equal(response.days.find(d => d.day === response.earliestDay).priceMinor, 87000);
  assert.equal((await calendar({ ...job, days: 1 })).earliestDay, response.earliestDay);
  assert.equal((await calendar({ ...job, quantity: 100 })).earliestDay, null);
  assert.equal((await calendar({ ...job, quantity: 1000 })).target, 'admin');
  assert.ok(!JSON.stringify(response).includes('supplier'));
});

const datedJob = { ...job, date: '2026-10-14', mode: 'dated', origin: { lat: 7.06, lng: 125.60 } };
test('a saved cart keeps every line of a refused link and loses only unchanged linked lines at deal checkout', { skip }, async t => {
  const { db, call, client, reply, add } = await setup(t, s => {
    Object.assign(s.settings, { designPreview: { enabled: true }, newOrderFlow: { enabled: false },
      oneOrderFlow: { enabled: false }, bigOrders: { enabled: false } });
  });
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true),('ops',true)");
  await secondPrinter(add);
  // Both shops offer the same two papers.
  const listings = {};
  await db.transaction(async () => {
    const store = await loadStore(db);
    for (const shop of ['supplier', 'replacement']) {
      const item = store.catalogItems.find(i => i.supplierId === shop && i.templateData?.addProductsServiceId === 'ap_flyers');
      const group = { id: 'paper_' + shop, catalogItemId: item.id, name: 'Paper', kind: 'addon', required: false,
        selectionMode: 'single', sortOrder: 5, version: 1, createdAt: AT, updatedAt: AT };
      const options = ['Matte', 'Glossy'].map((label, sortOrder) => ({ id: `${label}_${shop}`, optionGroupId: group.id, label,
        priceModifierMinor: 0, priceMultiplierBps: null, specBinding: { fieldCode: 'material', value: label }, active: true, sortOrder,
        createdAt: AT, updatedAt: AT }));
      store.catalogOptionGroups.push(group);
      store.catalogOptions.push(...options);
      if (item.approvedSnapshot) {
        (item.approvedSnapshot.optionGroups ||= []).push(structuredClone(group));
        (item.approvedSnapshot.options ||= []).push(...structuredClone(options));
      }
      listings[shop] = { id: item.id, box: Object.keys(item.templateData.optionKeys)[0] };
    }
    await saveStore(db, store);
  });
  const dropoff = { lat: 7.07, lng: 125.61, label: 'Destination' }, deadline = '2026-10-12T06:00:00.000Z';
  const { cart: { id: cartId } } = await call('client', 'POST', '/me/carts', { fulfillmentMode: 'delivery', dropoff, deadline }, 201);
  const cartPath = '/me/carts/' + cartId;
  const addLine = async (shop, paper, quantity) => {
    const before = (await call('client', 'GET', cartPath)).cart.lines.map(l => l.id);
    const { cart } = await call('client', 'POST', cartPath + '/lines', { catalogItemId: listings[shop].id, quantity, dropoff, deadline,
      optionIds: [listings[shop].box, `${paper}_${shop}`], structuredSpec: { material: paper }, artworkFileId: 'art' }, 201);
    return cart.lines.find(l => !before.includes(l.id)).id;
  };
  const first = await addLine('supplier', 'Matte', 4);
  const second = await addLine('replacement', 'Matte', 3);
  const third = await addLine('supplier', 'Matte', 3);
  const unrelated = await addLine('replacement', 'Glossy', 2);
  const saved = async () => {
    const store = await loadStore(db);
    return { version: store.carts.find(c => c.id === cartId).version, requests: store.orderFlowRequests,
      lines: store.cartLines.filter(l => l.cartId === cartId).sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)) };
  };
  const link = async (lineIds, status) => client('/requests', { ...largeJob, structuredSpec: { material: 'Matte' },
    sourceCart: { cartId, lineIds, cartVersion: (await saved()).version } }, status);
  const refuse = async (lineIds, reason) => {
    const before = await saved();
    const body = await link(lineIds, 409);
    assert.equal(body.error, 'source_cart_lines_incompatible');
    assert.equal(body.reason, reason);
    assert.deepEqual(await saved(), before);
    assert.equal(before.requests.length, 0);
    assert.equal(before.lines.length, 4);
  };
  const linked = [first, second, third];
  await refuse([first, second, unrelated], 'spec_mismatch');
  // Only the option changes, so the saved "Matte" is out of date.
  const paper = name => [listings.replacement.box, name + '_replacement'];
  await call('client', 'PATCH', cartPath + '/lines/' + second, { optionIds: paper('Glossy') });
  await refuse(linked, 'spec_mismatch');
  await call('client', 'PATCH', cartPath + '/lines/' + second, { optionIds: paper('Matte') });

  const { deal } = await link(linked, 201);
  assert.equal((await saved()).lines.length, 4);
  // The client edits one linked line while the deal is agreed.
  await call('client', 'PATCH', cartPath + '/lines/' + third, { quantity: 5 });
  const path = '/requests/' + deal.id;
  await call('ops', 'POST', '/ops/big-orders/' + deal.id + '/assign', { expectedVersion: 1 });
  const offer = await reply('ops', deal.id, { expectedVersion: 1, action: 'offer', readyAt, fileChecked: true,
    supplierId: 'supplier', addressId: null, shopConfirmed: true });
  await reply('client', deal.id, { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  const before = await saved();
  assert.deepEqual(before.lines.map(l => l.id).sort(), [...linked, unrelated].sort());
  const checkout = () => client(path + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } }, 200, 'linked-checkout');
  const placed = await checkout();
  assert.deepEqual(await checkout(), placed);

  const after = await saved();
  assert.deepEqual(after.lines, before.lines.filter(l => [third, unrelated].includes(l.id)));
  assert.equal(after.lines.find(l => l.id === third).quantity, 5);
  assert.equal(after.version, before.version + 1);
  const { sourceCart } = (await client(path + '?include=request')).request;
  assert.deepEqual(sourceCart.lineIds, linked);
  assert.deepEqual([...sourceCart.removedLineIds].sort(), [first, second].sort());
  assert.ok(sourceCart.removedAt);
});

async function secondPrinter(add) {
  await add({ addProductsServiceId: 'ap_flyers', readyTime: '2_3_days', unit: { code: 'pack', packQty: 100 },
    prices: [{ optionKey: 'a6.one_side', priceMinor: 25000 }] }, 'replacement');
}

test('one flow map ranks whole jobs by saved priorities and only suggests eligible printers', { skip }, async t => {
  const { call, add, db } = await setup(t, s => {
    enableFlow(s);
    s.supplierProfiles.find(p => p.userId === 'replacement').shop.lat += 0.01;
  });
  await secondPrinter(add);
  const map = patch => call('client', 'POST', flow + '/shops', { ...datedJob, ...patch });
  const first = await map();
  assert.equal(first.pick.supplierId, 'supplier');
  assert.equal(first.pick.factor, 'distance');
  assert.deepEqual(first.pick.reasons, ['Can meet your date', 'Nearest']);
  assert.equal(first.shops[0].price.totalMinor, 87000);
  assert.equal(first.shops[0].readyAt, '2026-10-08T02:00:00.000Z');
  assert.ok(!JSON.stringify(first).includes('shopPayMinor'));
  await call('client', 'PUT', '/me/preferences', { ranking: ['cost', 'quality', 'speed', 'distance'] });
  const updated = await map({ verifiedOnly: true });
  assert.equal(updated.pick.supplierId, 'replacement');
  assert.equal(updated.pick.factor, 'cost');
  assert.deepEqual(updated.pick.reasons, ['Lowest printing total', 'Can meet your date']);
  assert.equal(updated.shops[0].price.totalMinor, 72500);
  // All four facts apply. Only the first three in saved priority order should appear.
  const store = await loadStore(db);
  store.supplierProfiles.find(p => p.userId === 'supplier').shop.lat += 0.03;
  store.shopReviews = ['supplier', 'replacement'].flatMap((supplierId, i) =>
    Array.from({ length: 5 }, () => ({ supplierId, qualityStars: 4 + i })));
  const rated = async () => (await routeOrderFlow({ store, user: actors.client, req: { method: 'POST' },
    url: new URL(flow + '/shops', 'http://test'), readBody: async () => datedJob, now: () => AT, id: createId })).body;
  assert.deepEqual((await rated()).pick.reasons, ['Lowest printing total', 'Top rated', 'Can meet your date']);
  for (const review of store.shopReviews) review.qualityStars = 5;
  assert.deepEqual((await rated()).pick.reasons, ['Lowest printing total', 'Can meet your date', 'Nearest']);
  const early = await map({ date: '2026-10-06' });
  assert.equal(early.pick, null);
  assert.ok(early.shops.every(s => !s.selectionToken && s.unavailabilityReason === 'deadline_not_met'));
  const now = await map({ mode: 'now' });
  assert.equal(now.pick, null);
  assert.equal(now.earliestDay, '2026-10-08');
});

test('one flow keeps review printers out of live recommendations and calendar prices', { skip }, async t => {
  const { call, add } = await setup(t, s => {
    enableFlow(s);
    s.users.find(u => u.id === 'replacement').reviewData = true;
  });
  await secondPrinter(add);
  const result = await call('client', 'POST', flow + '/shops', datedJob);
  assert.deepEqual(result.shops.map(c => c.supplierId), ['supplier']);
  assert.deepEqual(result.pick.reasons, ['Can meet your date']);
  const calendar = await call('client', 'POST', flow + '/calendar', { ...job, days: 5 });
  assert.equal(calendar.days.at(-1).priceMinor, 87000);
});

const requests = flow + '/requests';
const shopRequests = '/supplier/one-order-flow/requests';
async function sendBody(call, input = datedJob) {
  const map = await call('client', 'POST', flow + '/shops', input);
  const { selectionToken, supplierId } = map.shops.find(s => s.selectable);
  return { ...input, selectionToken, supplierId };
}

test('one flow accepts once, refuses racing sends and a cancelled agreement cannot be revived', { skip }, async t => {
  const { call, api, db } = await setup(t, enableFlow);
  const body = await sendBody(call);
  await call('client', 'POST', requests, { ...body, quantity: 300 }, 409);
  const results = await Promise.all(['first','second'].map(key => api('client', 'POST', requests, body, { key })));
  assert.deepEqual(results.map(r => r.status).sort(), [201,409]);
  const { id, acceptBy } = results.find(r => r.status === 201).body.deal;
  assert.equal(acceptBy, '2026-10-05T00:15:00.000Z');
  const notices = (await loadStore(db)).notifications.filter(n => n.orderFlowRequestId === id);
  assert.deepEqual(notices.map(n => n.appRole).sort(), ['ops_admin', 'super_admin', 'supplier']);
  assert.ok(notices.every(n => n.oneOrderFlow));
  await call('client', 'GET', base + '/requests/' + id, null, 404);
  await call('other', 'GET', requests + '/' + id, null, 404);
  assert.deepEqual((await call('supplier', 'GET', '/supplier/order-flow/requests')).requests, []);
  const path = shopRequests + '/' + id + '/reply';
  const accepts = await Promise.all(['yes', 'also'].map(key => api('supplier', 'POST', path,
    { action: 'accept', expectedVersion: 1, fileChecked: true }, { key })));
  assert.deepEqual(accepts.map(r => r.status).sort(), [200,409]);
  const deal = (await call('client', 'GET', requests + '/' + id)).deal;
  assert.equal(deal.status, 'agreed');
  assert.equal(deal.agreedMinor, 87000);
  assert.equal(deal.shopPayMinor, undefined);
  const cancel = () => call('client', 'POST', requests + '/' + id + '/reply', { action: 'cancel', expectedVersion: 2 }, 200, 'cancel');
  assert.deepEqual(await cancel(), await cancel());
  assert.equal((await cancel()).deal.status, 'cancelled');
  assert.deepEqual((await call('supplier', 'GET', shopRequests + '/' + id)).request.job.files, []);
  assert.equal((await loadStore(db)).orders.length, 0);
});

test('one flow price cards require explicit agreement and actionable counters', { skip }, async t => {
  const { call, db } = await setup(t, enableFlow);
  const { id } = (await call('client', 'POST', requests, await sendBody(call), 201)).deal;
  const shop = input => call('supplier', 'POST', shopRequests + '/' + id + '/reply', input);
  const offer = (await shop({ action: 'offer', expectedVersion: 1, fileChecked: true, readyAt, unitMinor: 35000 })).deal;
  assert.equal(offer.status, 'discussing');
  assert.equal(offer.regularShopPayMinor, 70000);
  assert.equal(offer.rushShopPayMinor, 0);
  assert.equal(offer.neededBy, null);
  assert.equal(offer.expiresAt, offer.acceptBy);
  const counter = await call('client', 'POST', requests + '/' + id + '/reply',
    { action: 'counter', expectedVersion: 2, offerId: offer.events[0].id, totalMinor: 80000, date: datedJob.date });
  assert.equal(counter.deal.events[0].status, 'superseded');
  const accepted = await shop({ action: 'accept_counter', expectedVersion: 3, counterId: counter.deal.events[1].id });
  assert.ok(accepted.deal.agreedMinor > 0 && accepted.deal.agreedMinor <= 80000);
  assert.equal(accepted.deal.regularShopPayMinor, accepted.deal.shopPayMinor);
  assert.equal(accepted.deal.rushShopPayMinor, 0);
  assert.equal(accepted.deal.neededBy, readyAt);
  assert.equal((await loadStore(db)).orders.length, 0);
});

test('one flow expires exactly at the deadline and suggests without auto-sending', { skip }, async t => {
  const { call, add, db } = await setup(t, enableFlow);
  await secondPrinter(add);
  const { id, acceptBy } = (await call('client', 'POST', requests, await sendBody(call), 201)).deal;
  const { expireOrderFlowRequests, orderFlowExpiryDue } = await import('../src/order-flow.js');
  const store = await loadStore(db);
  const before = new Date(Date.parse(acceptBy) - 1).toISOString();
  assert.equal(await orderFlowExpiryDue(db, before), false);
  assert.equal(await orderFlowExpiryDue(db, acceptBy), true);
  const args = { store, req: { method: 'POST', headers: { 'idempotency-key': 'late' } }, id: createId, audit,
    now: () => acceptBy, url: new URL(shopRequests + '/' + id + '/reply', 'http://test'), user: actors.supplier,
    readBody: async () => ({ action: 'accept', fileChecked: true, expectedVersion: 1 }) };
  const row = store.orderFlowRequests[0];
  args.user = actors[row.supplierId];
  await assert.rejects(routeOrderFlow({ ...args, url: new URL(shopRequests + '/' + id + '/offer-preview', 'http://test'),
    readBody: async () => ({ expectedVersion: 1, unitMinor: 35000, readyAt }) }), { code: 'request_closed' });
  await assert.rejects(routeOrderFlow(args), { code: 'request_closed' });
  assert.equal(expireOrderFlowRequests(store, { at: acceptBy, id: createId, audit }), true);
  await db.transaction(() => saveStore(db, store));
  const next = await call('client', 'POST', flow + '/shops', { ...datedJob, previousRequestId: id });
  assert.ok(next.pick && next.pick.supplierId !== row.supplierId);
  assert.equal((await loadStore(db)).orderFlowRequests.length, 1);
});

function paymentSetup(s) {
  enableFlow(s);
  s.settings.cash = { ...s.settings.cash, enabled: true };
  s.clientAddresses.push({ id: 'dest', clientId: 'client', label: 'Work', addressLine: 'Test street',
    point: { lat: 7.07, lng: 125.6 }, createdAt: AT, updatedAt: AT });
}
async function agreedJob(call, input = datedJob) {
  const body = await sendBody(call, input);
  const { id } = (await call('client', 'POST', requests, body, 201)).deal;
  const path = requests + '/' + id;
  const quote = (mode, status) => call('client', 'POST', path + '/quote',
    { expectedVersion: 2, fulfillmentMode: mode, ...(mode === 'delivery' ? { addressId: 'dest' } : {}) }, status);
  const { deal } = await call('supplier', 'POST', shopRequests + '/' + id + '/reply',
    { expectedVersion: 1, action: 'accept', fileChecked: true });
  return { path, deal, quote };
}

test('one flow Pay reprices only fulfillment, rejects stale quotes, and concurrent checkout creates one order', { skip }, async t => {
  const { call, api, db } = await setup(t, paymentSetup);
  const { path, quote } = await agreedJob(call);
  const delivery = await quote('delivery');
  assert.deepEqual(delivery.payment.methods, ['cash', 'qr']);
  assert.equal(delivery.payment.totalMinor, 87000 + delivery.payment.deliveryFeeMinor);
  const pickup = await quote('pickup');
  assert.equal(pickup.pickup.kind, 'office');
  assert.deepEqual(pickup.payment.methods, ['qr']);
  const pay = { quoteId: pickup.quoteId, expectedVersion: 2, payment: { method: 'qr' } };
  await call('client', 'POST', path + '/checkout', { ...pay, quoteId: delivery.quoteId }, 409);
  await call('client', 'POST', path + '/checkout', { ...pay, payment: { method: 'cash' } }, 409);
  const results = await Promise.all(['one', 'two'].map(key => api('client', 'POST', path + '/checkout', pay, { key })));
  assert.deepEqual(results.map(r => r.status).sort(), [200,409], JSON.stringify(results));
  const replay = await call('client', 'POST', path + '/checkout', pay, 200, results[0].status === 200 ? 'one' : 'two');
  const orders = (await loadStore(db)).orders;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].id, replay.orderId);
  assert.equal(orders[0].payoutPlanVersion, 2);
  assert.equal(orders[0].totalMinor, pickup.payment.totalMinor);
  assert.equal(orders[0].fileCheck.status, 'pending');
});

test('one flow delivery cash is strictly below the configured limit and expiry wins during Pay', { skip }, async t => {
  const { call, db } = await setup(t, s => { paymentSetup(s); s.settings.cash.limitMinor = 87000; });
  const { path, quote, deal } = await agreedJob(call);
  const delivery = await quote('delivery');
  assert.deepEqual(delivery.payment.methods, ['qr']);
  const store = await loadStore(db);
  await assert.rejects(routeOrderFlow({ store, req: { method: 'POST', headers: { 'idempotency-key': 'late' } },
    url: new URL(path + '/checkout', 'http://test'), now: () => deal.expiresAt, user: actors.client, id: createId, audit,
    readBody: async () => ({ expectedVersion: 2, quoteId: delivery.quoteId, payment: { method: 'qr' } }) }), { code: 'request_closed' });
  assert.deepEqual(store.orders, []);
});

const documentJob = { ...datedJob, serviceId: 'ap_document_printing', quantity: 2,
  specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' } };
for (const mode of ['now','dated']) test('one flow document pickup uses the correct clock, fee and payout for ' + mode, { skip }, async t => {
  const { call, db, add } = await setup(t, paymentSetup);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const map = await call('client', 'POST', flow + '/shops', { ...documentJob, mode });
  assert.deepEqual(map.pick.reasons, [mode === 'now' ? 'Can print today' : 'Can meet your date']);
  const { path, quote, deal } = await agreedJob(call, { ...documentJob, mode });
  const express = mode === 'now';
  if (express) assert.equal(deal.usualProductionHours, undefined);
  else {
    assert.equal(deal.usualProductionHours, 0.25);
    assert.equal(deal.usualProductionDays, null);
    assert.equal(deal.rushShopPayMinor, 0);
    assert.equal(deal.regularShopPayMinor, deal.shopPayMinor);
    assert.equal(deal.neededBy, (await call('client', 'GET', path)).deal.readyAt);
  }
  assert.equal(Date.parse(deal.acceptBy) - Date.parse(AT), express ? 60000 : 900000);
  if (express) assert.equal(Date.parse(deal.expiresAt) - Date.parse(AT), 300000);
  const pickup = await quote('pickup');
  assert.equal(pickup.pickup.kind, express ? 'shop' : 'office');
  if (!express) assert.deepEqual(pickup.payment.methods, ['qr']);
  const placed = await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId: pickup.quoteId,
    payment: { method: 'qr' }, looksRight: true, expressConfirmation: pickup.payment.expressConfirmation });
  assert.equal(placed.express, express);
  const [order] = (await loadStore(db)).orders;
  assert.equal(order.supplierSubtotalMinor, 2400);
  assert.equal(order.catalogPaper, undefined);
  assert.equal(order.serviceFeeSchedule.version, express ? 3 : 2);
  assert.equal(order.payoutPlanVersion, express ? 4 : 2);
  assert.equal(order.fileCheck.status, express ? 'passed' : 'pending');
});

test('dated preview A0 checkout freezes regular terms and checks width and ink again on reassignment', { skip }, async t => {
  const { call, api, db, add } = await setup(t, s => {
    paymentSetup(s);
    s.settings.designPreview = { enabled: true };
    preparePaperFile(s, [plan], [0]);
  });
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true)");
  await add({ addProductsServiceId: 'ap_plans', readyTime: 60, prices: [{ optionKey: 'whiteprint_bw.a0', priceMinor: 5500 }] });
  const trial = async (actor, method, path, body, status = 200) => {
    if (actor !== 'client') return call(actor, method, path, body, status);
    const res = await api(actor, method, path, body, { headers: { 'X-GRIDGO-Paper-Preview': '1' } });
    assert.equal(res.status, status, JSON.stringify(res.body));
    return res.body;
  };
  const { path, quote } = await agreedJob(trial, { ...datedJob, serviceId: 'ap_plans', quantity: 1,
    fileIds: ['plan'], specs: { box: 'whiteprint_bw.a0', layout: plan.layout } });
  const pickup = await quote('pickup');
  // After agreement the server uses the stored trial flag, even without the header.
  const placed = await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId: pickup.quoteId,
    payment: { method: 'qr' }, looksRight: true });
  assert.equal(placed.express, false);
  const store = await loadStore(db);
  const [order] = store.orders;
  assert.equal(order.serviceFeeSchedule.version, 2);
  assert.equal(order.payoutPlanVersion, 2);
  assert.equal(order.fileCheck.status, 'pending');
  assert.ok(!order.expressOrder);
  assert.deepEqual(order.catalogPaper, [{ dated: true, productType: 'plans', paper: 'a0', planType: 'whiteprint',
    colour: 'bw', sides: 'one', layout: plan.layout }]);
  const candidate = { ...order, supplierId: 'other' };
  const supports = (target = candidate) => canPrintPaperOrder(store, target, 'supplier', AT);
  store.paperPreferences = { supplier: { printerWidthInches: 24 } };
  assert.equal(supports(), false);
  assert.equal(supports(order), false);
  store.paperPreferences.supplier.printerWidthInches = 36;
  assert.equal(supports(), true);
  assert.equal(supports(order), true);
  assert.equal(supports({ ...candidate, catalogPaper: [{ ...order.catalogPaper[0], colour: 'colour' }] }), false);
  assert.equal(order.supplierSubtotalMinor, 5500);
  assert.equal(order.totalMinor, pickup.payment.totalMinor);
});

test('one flow counter cash needs an enabled Express printer and preserves the original Pay deadline', { skip }, async t => {
  const { call, db, add } = await setup(t, paymentSetup);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const { path, quote, deal } = await agreedJob(call, { ...documentJob, mode: 'now' });
  assert.deepEqual((await quote('pickup')).payment.methods, ['qr']);
  const store = await loadStore(db);
  store.shopMoneyEvents = [{ id: 'policy', kind: 'policy', supplierId: 'supplier', at: AT, data: { counterCashEnabled: true, version: 1 } }];
  const post = (action, body) => routeOrderFlow({ store, req: { method: 'POST', headers: { 'idempotency-key': action } },
    url: new URL(path + '/' + action, 'http://test'), now: () => AT, user: actors.client, id: createId, audit,
    readBody: async () => ({ expectedVersion: 2, ...body }) });
  const { body } = await post('quote', { fulfillmentMode: 'pickup' });
  assert.deepEqual(body.payment.methods, ['cash', 'qr']);
  await post('checkout', { quoteId: body.quoteId, payment: { method: 'cash' },
    looksRight: true, expressConfirmation: body.payment.expressConfirmation });
  assert.equal(store.orders[0].paymentMethod, 'counter_cash');
  assert.equal(store.orders[0].expressOrder.payBy, deal.expiresAt);
});

for (const [name, valueMinor, coversOrderTotal, methods] of [['only the fee', 100, false, ['cash', 'qr']], ['part of the shop price', 900, true, ['qr']]]) {
  test('one flow payment choices when a voucher pays ' + name + ' of an Express pickup', { skip }, async t => {
    const { call, db, add } = await setup(t, paymentSetup);
    await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
    await addFlowVoucher(db, 'EXPRESSCASH', valueMinor, null, { coversOrderTotal });
    const { path } = await agreedJob(call, { ...documentJob, mode: 'now' });
    const store = await loadStore(db);
    store.shopMoneyEvents = [{ id: 'policy', kind: 'policy', supplierId: 'supplier', at: AT, data: { counterCashEnabled: true, version: 1 } }];
    const { body } = await routeOrderFlow({ store, req: { method: 'POST', headers: { 'idempotency-key': 'quote' } },
      url: new URL(path + '/quote', 'http://test'), now: () => AT, user: actors.client, id: createId, audit,
      readBody: async () => ({ expectedVersion: 2, fulfillmentMode: 'pickup' }) });
    assert.deepEqual(body.payment.methods, methods);
    assert.doesNotMatch(JSON.stringify(body), /voucherSupplierMinor/);
  });
}

async function publishRush(call, db, tier) {
  const current = async () => (await loadStore(db)).catalogItems.find(i => i.templateData?.addProductsServiceId === job.serviceId);
  const item = await current();
  await call('supplier', 'PATCH', '/me/catalog-items/' + item.id, { expectedVersion: item.version,
    speedTiers: [{ label: 'Faster', turnaroundMinutes: 60, ...tier }] });
  await call('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision',
    { expectedVersion: (await current()).version, status: 'approved', photosUnbranded: true });
}

const rushJob = { ...datedJob, date: '2026-10-06' };
test('Print now and rush keep their dates while finished jobs await inspection, riders or collection', { skip }, async t => {
  const { db, call, add } = await setup(t, enableFlow);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  await publishRush(call, db, { surchargeMinor: 5000 });
  async function readyTimes() {
    const times = [];
    for (const input of [{ ...documentJob, mode: 'now' }, rushJob]) {
      const map = await call('client', 'POST', flow + '/shops', input);
      const card = map.shops.find(shop => shop.supplierId === 'supplier');
      assert.ok(card?.selectable && card.readyAt, input.mode);
      assert.equal(card.rush, input.mode === 'dated');
      times.push(card.readyAt);
    }
    return times;
  }
  const empty = await readyTimes();
  await db.transaction(async () => {
    const store = await loadStore(db);
    const source = fixture();
    for (const state of ['supplier_self_qc', 'ready_for_dispatch', 'rider_assigned', 'awaiting_collection']) {
      store.orders.push({ ...structuredClone(source.orders[0]), id: state, state });
      store.orderJobs.push({ ...source.orderJobs[0], id: 'job_' + state, orderId: state,
        state: state === 'ready_for_dispatch' ? state : 'needs_qa', estimatedHours: 24 });
    }
    await saveStore(db, store);
  });
  assert.deepEqual(await readyTimes(), empty);
});

test('a correction keeps its 30 hours so the shop can promise a second job but not a third', { skip }, async t => {
  const { db, call } = await setup(t, enableFlow);
  const place = async () => {
    const { path, quote } = await agreedJob(call);
    const { quoteId } = await quote('pickup');
    return call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId, payment: { method: 'qr' } });
  };
  const { orderId } = await place();
  const first = '/orders/' + orderId;
  await call('client', 'POST', first + '/payments/initial/submit', { method: 'qr_manual', reference: 'CORRECTION-001' });
  await call('ops', 'POST', first + '/payments/initial/confirm', {});
  await call('ops', 'POST', first + '/transition', { state: 'client_correction', note: 'Replace the artwork' });
  const held = (await loadStore(db)).orders.find(o => o.id === orderId);
  assert.equal(held.state, 'client_correction');
  const selection = await sendBody(call);
  await place();
  const map = () => call('client', 'POST', flow + '/shops', datedJob);
  const third = await map();
  assert.equal(third.pick, null);
  assert.equal(third.shops[0].unavailabilityReason, 'deadline_not_met');
  assert.equal((await call('client', 'POST', requests, selection, 409)).error, 'order_flow_changed');
  await call('client', 'POST', first + '/transition', { state: 'needs_qa' });
  await call('ops', 'POST', first + '/transition', qaPass);
  const resumed = await loadStore(db);
  assert.equal(resumed.orders.length, 2);
  assert.deepEqual(resumed.orderJobs.map(row => row.estimatedHours), [30, 30]);
  assert.equal(resumed.orders.find(o => o.id === orderId).readyBy, held.readyBy);
  assert.equal((await map()).pick, null);
});

test('one flow returns the earliest rush time and honors the map estimate through Pay', { skip }, async t => {
  const { db, call } = await setup(t, enableFlow);
  await publishRush(call, db, { surchargeMinor: 5000 });
  const { shops: [card] } = await call('client', 'POST', flow + '/shops', rushJob);
  const { id } = (await call('client', 'POST', requests, { ...rushJob, supplierId: card.supplierId,
    selectionToken: card.selectionToken }, 201)).deal;
  const supplier = shopRequests + '/' + id, client = requests + '/' + id;
  const terms = { expectedVersion: 1, unitMinor: 25000, readyAt: card.readyAt };
  for (const action of ['offer-preview', 'reply']) {
    const early = await call('supplier', 'POST', supplier + '/' + action, { ...terms,
      ...(action === 'reply' ? { action: 'offer', fileChecked: true } : {}),
      readyAt: new Date(Date.parse(card.readyAt) - 60000).toISOString() }, 409);
    assert.equal(early.error, 'deadline_not_met');
    assert.equal(early.earliestReadyAt, card.readyAt);
  }
  const store = await loadStore(db);
  const post = async (minute, actor, path, input) => (await routeOrderFlow({ store, user: actors[actor], id: createId, audit,
    req: { method: 'POST', headers: { 'idempotency-key': createId('key') } }, url: new URL(path, 'http://test'),
    now: () => new Date(Date.parse(AT) + minute * 60000).toISOString(), readBody: async () => input })).body;
  store.orderJobs.push({ id: 'new-work', supplierId: card.supplierId, state: 'production', estimatedHours: 1 });
  let suggestion;
  await assert.rejects(post(2, 'supplier', supplier + '/offer-preview', terms), e => {
    suggestion = e.details.earliestReadyAt;
    return e.code === 'deadline_not_met' && suggestion > card.readyAt;
  });
  assert.equal(Date.parse(suggestion) % 300000, 0);
  // The queue is still longer when the printer taps Use this time four minutes later.
  const revised = await post(6, 'supplier', supplier + '/offer-preview', { ...terms, readyAt: suggestion });
  assert.ok(revised.shopPayMinor > 0);
  store.orderJobs.pop();
  const preview = await post(3, 'supplier', supplier + '/offer-preview', terms);
  const { deal } = await post(4, 'supplier', supplier + '/reply', { ...terms, action: 'offer', fileChecked: true });
  assert.equal(deal.shopPayMinor, preview.shopPayMinor);
  const accepted = await post(5, 'client', client + '/reply', { expectedVersion: 2, action: 'accept', offerId: deal.events[0].id });
  assert.equal(accepted.deal.readyAt, card.readyAt);
  assert.equal(accepted.deal.expiresAt, deal.acceptBy);
  const { quoteId } = await post(6, 'client', client + '/quote', { expectedVersion: 3, fulfillmentMode: 'pickup' });
  await post(7, 'client', client + '/checkout', { expectedVersion: 3, quoteId, payment: { method: 'qr' } });
  assert.equal(store.orders[0].readyBy, card.readyAt);
});

const qaPass = { state: 'supplier_assigned', qaChecklist: { artwork: true, spec: true, quantity: true, address: true } };
async function datedReceipt(t) {
  const ctx = await setup(t, enableFlow);
  const { call, db } = ctx;
  await publishRush(call, db, { surchargeMinor: 5000 });
  const { path, quote, deal } = await agreedJob(call, { ...rushJob, specialInstructions: 'Keep the border' });
  const { quoteId } = await quote('pickup');
  const { orderId } = await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId, payment: { method: 'qr' } });
  const orderPath = '/orders/' + orderId;
  await call('client', 'POST', orderPath + '/payments/initial/submit', { method: 'qr_manual', reference: 'DATED-001' });
  return { ...ctx, orderPath, orderId, deal };
}

test('one flow releases one accepted job after receipt and artwork pass, without a second shop decision', { skip }, async t => {
  const { call, db, api, orderPath, orderId, deal } = await datedReceipt(t);
  const transition = orderPath + '/transition';
  await call('ops', 'POST', orderPath + '/payments/initial/confirm', {});
  assert.equal((await call('supplier', 'GET', '/jobs')).jobs.length, 0);
  await call('ops', 'POST', transition, { ...qaPass, qaChecklist: { ...qaPass.qaChecklist, artwork: false } }, 400);
  assert.equal((await loadStore(db)).orders[0].shopAcceptance, undefined);
  const results = await Promise.all([1, 2].map(() => api('ops', 'POST', transition, qaPass)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const [job] = (await call('supplier', 'GET', '/jobs')).jobs;
  assert.equal(job.id, orderId);
  assert.equal(job.state, 'payment_authorized');
  assert.equal(job.shopAcceptance.status, 'accepted');
  assert.equal(job.shopAcceptance.acceptedBy, 'supplier');
  assert.equal(job.readyBy, deal.readyAt);
  const store = await loadStore(db);
  assert.equal(store.orderJobs[0].state, 'approved_for_production');
  const notices = store.notifications.filter(n => n.orderId === orderId);
  for (const type of ['shop_job_may_start', 'order_supplier_accepted']) assert.equal(notices.filter(n => n.type === type).length, 1, type);
  assert.ok(!notices.some(n => n.type === 'shop_job_assigned'));
  await call('supplier', 'POST', transition, { state: 'payment_authorized' }, 409);
  await call('supplier', 'POST', orderPath + '/decline', { reason: 'No capacity' }, 409);
  await call('supplier', 'POST', transition, { state: 'production' });
});

test('one flow negotiated cash delivery clears the agreed shop at QA and keeps collection due', { skip }, async t => {
  const { call, db } = await setup(t, paymentSetup);
  const { id } = (await call('client', 'POST', requests, await sendBody(call), 201)).deal;
  const { deal } = await call('supplier', 'POST', shopRequests + '/' + id + '/reply',
    { action: 'offer', expectedVersion: 1, fileChecked: true, readyAt, unitMinor: 25000 });
  const path = requests + '/' + id;
  await call('client', 'POST', path + '/reply', { action: 'accept', expectedVersion: 2, offerId: deal.events[0].id });
  const { quoteId } = await call('client', 'POST', path + '/quote', { expectedVersion: 3, fulfillmentMode: 'delivery', addressId: 'dest' });
  const { orderId } = await call('client', 'POST', path + '/checkout', { expectedVersion: 3, quoteId, payment: { method: 'cash' } });
  await call('ops', 'POST', '/orders/' + orderId + '/transition', { ...qaPass, state: 'approved_for_matching' });
  const [order] = (await loadStore(db)).orders;
  assert.equal(order.shopAcceptance.status, 'accepted');
  assert.equal(order.paymentStatus, 'cash_due');
  assert.equal(order.payments.initial.status, 'not_submitted');
  assert.equal(order.readyBy, readyAt);
});

test('one flow rejected payment or failed artwork never releases the shop', { skip }, async t => {
  const { call, db, orderPath } = await datedReceipt(t);
  await call('ops', 'POST', orderPath + '/payments/initial/reject', { reason: 'Transfer not found' });
  await call('ops', 'POST', orderPath + '/transition', qaPass, 409);
  assert.equal((await loadStore(db)).orders[0].shopAcceptance, undefined);
  await call('client', 'POST', orderPath + '/payments/initial/submit', { method: 'qr_manual', reference: 'DATED-002' });
  await call('ops', 'POST', orderPath + '/payments/initial/confirm', {});
  await call('ops', 'POST', orderPath + '/transition', { state: 'client_correction', note: 'Replace the artwork' });
  const store = await loadStore(db);
  assert.equal(store.orders[0].fileCheck.status, 'failed');
  assert.equal(store.orders[0].shopAcceptance, undefined);
  assert.equal((await call('supplier', 'GET', '/jobs')).jobs.length, 0);
});

test('one flow cancellation racing receipt confirmation cannot release or resurrect a cancelled order', { skip }, async t => {
  const { api, db, orderPath, call } = await datedReceipt(t);
  const [cancel, confirm] = await Promise.all([
    api('ops', 'POST', orderPath + '/transition', { state: 'cancelled', reason: 'Withdrawn' }),
    api('ops', 'POST', orderPath + '/payments/initial/confirm', {}),
  ]);
  assert.equal(confirm.status, 200);
  assert.ok(cancel.status === 200 || cancel.body.error === 'payment_decision_pending');
  if (cancel.status === 409) await call('ops', 'POST', orderPath + '/transition', { state: 'cancelled', reason: 'Withdrawn' });
  await call('ops', 'POST', orderPath + '/transition', qaPass, 409);
  const store = await loadStore(db);
  assert.equal(store.orders[0].state, 'cancelled');
  assert.equal(store.orders[0].shopAcceptance, undefined);
  assert.ok(!store.notifications.some(n => n.type === 'shop_job_may_start'));
});

test('one flow uses only a published speed and exempts a rush refusal', { skip }, async t => {
  const { db, call } = await setup(t, enableFlow);
  const calendar = () => call('client', 'POST', flow + '/calendar', { ...job, days: 5 });
  assert.equal((await calendar()).days[1].priceMinor, null);
  await publishRush(call, db, { surchargeMinor: 5000 });
  const days = await calendar();
  assert.equal(days.days[1].status, 'rush');
  assert.equal(days.days[1].priceMinor, 94250);
  assert.equal(days.days.at(-1).priceMinor, 87000);
  const { id } = (await call('client', 'POST', requests, await sendBody(call, rushJob), 201)).deal;
  const detail = await call('supplier', 'GET', shopRequests + '/' + id);
  assert.equal(detail.deal.rush, true);
  const client = await call('client', 'GET', requests + '/' + id);
  const list = (await call('supplier', 'GET', shopRequests)).requests;
  for (const card of [list.find(r => r.id === id), detail.deal]) {
    assert.equal(card.regularShopPayMinor, 60000);
    assert.equal(card.rushShopPayMinor, 5000);
    assert.equal(card.shopPayMinor, 65000);
    assert.equal(card.usualProductionDays, 3);
    assert.equal(card.usualProductionHours, null);
    assert.equal(card.estimatedReadyAt, client.request.shop.readyAt);
    assert.equal(card.neededBy, null);
  }
  for (const response of [client, await call('client', 'GET', requests)]) {
    assert.doesNotMatch(JSON.stringify(response), /shopPayMinor|usualProduction/i);
  }
  assert.ok(detail.request.usualReadyAt.startsWith('2026-10-08'));
  await call('supplier', 'POST', shopRequests + '/' + id + '/reply', { action: 'decline', reason: 'too_rush', expectedVersion: 1 });
  const store = await loadStore(db);
  assert.equal(store.orders.length, 0);
  assert.equal(store.supplierPerformanceEvents.length, 0);
  assert.equal(expressOfferOutcomes(store, 'supplier', AT).length, 0);
});

test('one flow offer preview refuses fixed Print now requests', { skip }, async t => {
  const { call, add } = await setup(t, enableFlow);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const input = await sendBody(call, { ...documentJob, mode: 'now' });
  const { deal } = await call('client', 'POST', requests, input, 201);
  const result = await call('supplier', 'POST', shopRequests + '/' + deal.id + '/offer-preview',
    { expectedVersion: deal.version, unitMinor: 350, readyAt }, 409);
  assert.equal(result.error, 'express_fixed_price');
});

test('one flow offer preview is private, read-only and matches the sent price with finishing and rush', { skip }, async t => {
  const { db, call } = await setup(t, enableFlow);
  await publishRush(call, db, { surchargeMinor: 5000 });
  const current = async () => (await loadStore(db)).catalogItems.find(i => i.templateData?.addProductsServiceId === job.serviceId);
  const item = await current();
  await call('supplier', 'POST', '/me/catalog-items/' + item.id + '/option-groups', {
    expectedVersion: item.version, name: 'Fold', kind: 'addon', options: [{ label: 'Half fold', priceModifierMinor: 500 }]
  }, 201);
  await call('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision',
    { expectedVersion: (await current()).version, status: 'approved', photosUnbranded: true });
  const { services } = await call('client', 'GET', flow + '/services?categoryCode=marketing_collateral');
  const fold = services.find(s => s.serviceId === job.serviceId).controls.find(c => c.label === 'Fold');
  const input = { ...rushJob, specs: { ...job.specs, [fold.key]: fold.options[0].id } };
  const { id } = (await call('client', 'POST', requests, await sendBody(call, input), 201)).deal;
  const path = shopRequests + '/' + id, preview = path + '/offer-preview';
  const terms = { expectedVersion: 1, unitMinor: 25000, readyAt: '2026-10-06T04:00:00.000Z' };
  const before = await loadStore(db);
  await call('client', 'POST', preview, terms, 403);
  await call('replacement', 'POST', preview, terms, 404);
  await call('client', 'POST', requests + '/' + id + '/offer-preview', terms, 404);
  assert.equal((await call('supplier', 'POST', preview, { ...terms, expectedVersion: 2 }, 409)).error, 'request_version_conflict');
  assert.equal((await call('supplier', 'POST', preview, { ...terms, unitMinor: 0 }, 400)).error, 'invalid_shop_price');
  assert.equal((await call('supplier', 'POST', preview, { ...terms, readyAt }, 409)).error, 'deadline_not_met');
  const result = await call('supplier', 'POST', preview, terms, 200, 'preview');
  assert.deepEqual(result, { shopPayMinor: 56000 }); // two packs with a fold, plus one rush surcharge
  const noKey = await routeOrderFlow({ store: before, user: actors.supplier, req: { method: 'POST', headers: {} },
    url: new URL(preview, 'http://test'), now: () => AT, id: createId, readBody: async () => terms });
  assert.deepEqual(noKey, { status: 200, body: result });
  assert.deepEqual(await call('supplier', 'POST', preview, { ...terms, unitMinor: 26000 }, 200, 'preview'), { shopPayMinor: 58000 });
  const after = await loadStore(db);
  for (const key of ['orderFlowRequests', 'notifications', 'auditLog', 'orders', 'carts', 'cartLines']) {
    assert.deepEqual(after[key], before[key], key);
  }
  const offer = { ...terms, action: 'offer' };
  assert.equal((await call('supplier', 'POST', path + '/reply', offer, 409)).error, 'file_review_required');
  const { deal } = await call('supplier', 'POST', path + '/reply', { ...offer, fileChecked: true });
  assert.equal(deal.shopPayMinor, result.shopPayMinor);
  assert.equal(deal.events[0].shopPayMinor, result.shopPayMinor);
  assert.deepEqual(await call('supplier', 'POST', preview, { ...terms, expectedVersion: 2 }), result);
  await call('client', 'POST', requests + '/' + id + '/reply', { action: 'accept', offerId: deal.events[0].id, expectedVersion: 2 });
  assert.equal((await call('supplier', 'POST', preview, { ...terms, expectedVersion: 3 }, 409)).error, 'request_closed');
});

test('one flow supplier card keeps a negotiated rush reduction signed and private', { skip }, async t => {
  const { db, call } = await setup(t, enableFlow);
  await publishRush(call, db, { surchargeMinor: 5000 });
  const { id } = (await call('client', 'POST', requests, await sendBody(call, rushJob), 201)).deal;
  const { deal } = await call('supplier', 'POST', shopRequests + '/' + id + '/reply', {
    action: 'offer', unitMinor: 25000, fileChecked: true, readyAt: '2026-10-06T04:00:00.000Z', expectedVersion: 1,
  });
  assert.equal(deal.regularShopPayMinor, 60000);
  assert.equal(deal.rushShopPayMinor, -5000);
  assert.equal(deal.shopPayMinor, 55000);
  assert.equal(deal.neededBy, null);
  const { deal: agreed } = await call('client', 'POST', requests + '/' + id + '/reply',
    { action: 'accept', offerId: deal.events[0].id, expectedVersion: 2 });
  assert.doesNotMatch(JSON.stringify(agreed), /shopPayMinor|usualProduction/i);
  const card = (await call('supplier', 'GET', shopRequests)).requests.find(row => row.id === id);
  assert.equal(card.neededBy, agreed.readyAt);
  assert.equal(card.regularShopPayMinor + card.rushShopPayMinor, card.shopPayMinor);
  assert.equal(card.shopPayMinor, deal.shopPayMinor);
});

test('one flow locks a replacement rush rate, duration and current price into checkout', { skip }, async t => {
  const { db, call } = await setup(t, enableFlow);
  await publishRush(call, db, { priceMinor: 40000 });
  const { path, quote, deal } = await agreedJob(call, rushJob);
  assert.equal(deal.shopPayMinor, 80000);
  assert.equal(deal.regularShopPayMinor, 60000);
  assert.equal(deal.rushShopPayMinor, 20000);
  assert.equal(deal.neededBy, (await call('client', 'GET', path)).deal.readyAt);
  const pickup = await quote('pickup');
  assert.equal(pickup.payment.totalMinor, 116000);
  await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId: pickup.quoteId, payment: { method: 'qr' } });
  const store = await loadStore(db);
  assert.equal(store.orderLineItems[0].speedTierSnapshot.id, deal.speedTierId);
  assert.equal(store.orderLineItems[0].turnaroundMinutesSnapshot, 60);
  assert.equal(store.orders[0].supplierSubtotalMinor, 80000);
});

test('one flow only exposes approved finishing choices and prices the selected add-on per pack', { skip }, async t => {
  const { call, db } = await setup(t, enableFlow);
  const current = async () => (await loadStore(db)).catalogItems.find(i => i.templateData?.addProductsServiceId === job.serviceId);
  const item = await current();
  const service = async () => (await call('client', 'GET', flow + '/services?categoryCode=marketing_collateral')).services.find(s => s.serviceId === job.serviceId);
  const path = '/me/catalog-items/' + item.id + '/option-groups';
  await call('supplier', 'PATCH', path + '/' + item.templateData.groupId, { expectedVersion: item.version, name: 'Replace grid' }, 409);
  await call('supplier', 'POST', path, { expectedVersion: item.version, name: 'Fold', kind: 'addon',
    options: [{ label: 'Half fold', priceModifierMinor: 500 }] }, 201);
  const prices = async body => (await call('client', 'POST', flow + '/calendar', body)).finishingPrices;
  assert.ok(!(await service()).controls.some(c => c.label === 'Fold'));
  assert.deepEqual(await prices(job), []);
  await call('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision',
    { expectedVersion: (await current()).version, status: 'approved', photosUnbranded: true });
  const fold = (await service()).controls.find(c => c.label === 'Fold');
  assert.ok(fold?.optional);
  const input = { ...datedJob, specialInstructions: 'Fold before packing', specs: { ...job.specs, [fold.key]: fold.options[0].id } };
  const hint = fromMinor => [{ controlKey: fold.key, optionId: fold.options[0].id, fromMinor }];
  assert.deepEqual(await prices(job), hint(1450));
  assert.deepEqual(await prices(input), hint(1450));
  assert.deepEqual(await prices(rushJob), hint(null));
  assert.deepEqual(await prices({ ...job, quantity: 100 }), hint(null));
  const { path: request, quote } = await agreedJob(call, input);
  const pickup = await quote('pickup');
  assert.equal(pickup.payment.totalMinor, 88450);
  await call('client', 'POST', request + '/checkout', { expectedVersion: 2, quoteId: pickup.quoteId, payment: { method: 'qr' } });
  const stored = await loadStore(db);
  assert.equal(stored.orderLineItems[0].specialInstructions, input.specialInstructions);
  assert.equal(stored.orders[0].supplierSubtotalMinor, 61000);
  assert.ok(stored.orderLineItemOptions.some(o => o.optionLabelSnapshot === 'Half fold'));
});

test('one flow pairs finishing quotes by listing and speed before taking the minimum', { skip }, async t => {
  const { call, db, add } = await setup(t, enableFlow);
  await publishRush(call, db, { surchargeMinor: 5000 });
  await secondPrinter(add);
  for (const supplierId of ['supplier', 'replacement']) {
    const current = async () => (await loadStore(db)).catalogItems.find(i =>
      i.supplierId === supplierId && i.templateData?.addProductsServiceId === job.serviceId);
    const item = await current();
    await call(supplierId, 'POST', '/me/catalog-items/' + item.id + '/option-groups', {
      expectedVersion: item.version, name: 'Fold', kind: 'addon', options: [
        { label: 'Half fold', priceModifierMinor: supplierId === 'supplier' ? 500 : 1000 },
        { label: 'Gate fold', sortOrder: 1, priceModifierMinor: supplierId === 'supplier' ? 4000 : 0 }
      ] }, 201);
    await call('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision',
      { expectedVersion: (await current()).version, status: 'approved', photosUnbranded: true });
  }
  const prices = async body => (await call('client', 'POST', flow + '/calendar', body)).finishingPrices
    .map(hint => hint.fromMinor).sort((a, b) => a - b);
  // Cheapest overall and cheapest finish are at different printers.
  assert.deepEqual(await prices(datedJob), [0, 1450]);
  assert.deepEqual(await prices(rushJob), [1450, 11600]);
  // The larger finish crosses the fee bracket at PHP 2,000.
  assert.deepEqual(await prices({ ...rushJob, quantity: 600 }), [4350, 33000]);
  assert.deepEqual(await prices({ ...datedJob, date: '2026-10-11' }), [null, null]);
  const store = await loadStore(db);
  store.users.find(u => u.id === 'replacement').reviewData = true;
  const { body } = await routeOrderFlow({ store, user: actors.client, req: { method: 'POST' },
    url: new URL(flow + '/calendar', 'http://test'), readBody: async () => datedJob, now: () => AT, id: createId });
  assert.deepEqual(body.finishingPrices.map(h => h.fromMinor).sort((a, b) => a - b), [1450, 11600]);
});

test('one flow keeps the poster limit off a same-name sign from another shop', { skip }, async t => {
  const { call } = await setup(t, s => {
    enableFlow(s);
    s.addProductsServices.find(p => p.id === 'ap_posters_standees').bigOrderLimit = { quantity: 20, unit: 'pcs' };
    s.supplierServices.find(p => p.id === 'service_replacement').categoryCode = 'recognition_awards_signage';
    Object.assign(s.catalogItems.find(i => i.id === 'item_supplier'), { name: 'Menu board', subcategoryCode: 'posters_standees' });
    Object.assign(s.catalogItems.find(i => i.id === 'item_replacement'), { name: 'Menu board', subcategoryCode: 'business_store_signages' });
  });
  const { services } = await call('client', 'GET', flow + '/services?q=Menu%20board');
  const service = services.find(s => s.serviceId === 'listing_marketing_piece');
  const products = service.controls.find(c => c.key === 'box').options;
  assert.equal(new Set(products.map(p => p.id)).size, 2);
  assert.equal(new Set(products.map(p => p.label)).size, 2);
  const shops = (box, quantity) => call('client', 'POST', flow + '/shops',
    { ...datedJob, serviceId: service.serviceId, quantity, specs: { box } });
  const byShop = new Map();
  for (const product of products) byShop.set((await shops(product.id, 19)).pick.supplierId, product.id);
  const poster = await shops(byShop.get('supplier'), 20);
  assert.equal(poster.target, 'admin');
  assert.equal(poster.triggers[0].serviceId, 'ap_posters_standees');
  assert.equal((await shops(byShop.get('replacement'), 20)).pick.supplierId, 'replacement');
});

test('one flow sized Admin intake counts pieces and keeps the confirmed size through checkout', { skip }, async t => {
  const { call, client, reply, db } = await setup(t, s => {
    enableFlow(s);
    s.addProductsServices.find(p => p.id === 'ap_tarpaulins_banners').bigOrderLimit = { quantity: 10, unit: 'pcs' };
    s.files.find(f => f.fileId === 'art').detected = { kind: 'pdf', pageCount: 1, measureUnit: 'mm', widthMilli: 609600, heightMilli: 914400 };
    for (const item of s.catalogItems) Object.assign(item, { name: 'Outdoor banner', subcategoryCode: 'tarpaulins_outdoor_banners',
      pricingUnit: 'per_area', measureUnit: 'ft', printerMaxWidthFeet: item.supplierId === 'supplier' ? 8 : 3 });
  });
  const { services } = await call('client', 'GET', flow + '/services?categoryCode=marketing_collateral');
  const banner = services.find(s => s.serviceId === 'listing_tarpaulin_ft');
  const measurement = { width: 4000, height: 6000, unit: banner.measureUnit };
  const input = { ...datedJob, serviceId: banner.serviceId, specs: { box: banner.controls[0].options[0].id },
    quantity: 10, measurement, sizeOverrideFileIds: ['art'] };
  assert.ok((await call('client', 'POST', flow + '/shops', { ...input, quantity: 9 })).pick);
  for (const route of ['/shops', '/calendar']) {
    const result = await call('client', 'POST', flow + route, input);
    assert.equal(result.target, 'admin');
    assert.equal(result.triggers[0].orderedQuantity, 10);
  }
  const big = { ...input, target: 'admin', need: 'Event banners' };
  await client('/requests', { ...big, quantity: 9 }, 409);
  for (const invalid of [undefined, { ...measurement, width: 0 }, { ...measurement, height: 1.5 }, { ...measurement, unit: 'in' }]) {
    assert.equal((await client('/requests', { ...big, measurement: invalid }, 400)).error, 'invalid_measurement');
  }
  assert.equal((await client('/requests', { ...big, sizeOverrideFileIds: [] }, 409)).error, 'size_confirmation_required');
  const { version } = await call('client', 'GET', '/settings');
  await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Check rollout', oneOrderFlow: { enabled: false } });
  assert.equal((await client('/requests', big, 409)).error, 'service_unavailable');
  await call('admin', 'PATCH', '/settings', { expectedVersion: version + 1, reason: 'Resume Preview', oneOrderFlow: { enabled: true } });
  const { id } = (await client('/requests', big, 201)).deal;
  const queue = '/ops/big-orders/' + id;
  assert.deepEqual((await call('ops', 'GET', queue)).bigOrder.request.measurement, measurement);
  assert.deepEqual((await call('ops', 'GET', '/ops/order-flow/requests/' + id)).request.job.measurement, measurement);
  await call('supplier', 'GET', '/supplier/order-flow/requests/' + id, null, 404);
  await call('ops', 'POST', queue + '/assign', { expectedVersion: 1 });
  const offer = { expectedVersion: 1, action: 'offer', readyAt, addressId: null, fileChecked: true, shopConfirmed: true };
  assert.equal((await reply('ops', id, { ...offer, supplierId: 'replacement' }, 409)).error, 'shop_ineligible');
  const card = await reply('ops', id, { ...offer, supplierId: 'supplier' });
  await reply('client', id, { expectedVersion: 2, action: 'accept', offerId: card.deal.events[0].id });
  await client('/requests/' + id + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } });
  const stored = await loadStore(db);
  assert.equal(stored.orders[0].supplierSubtotalMinor, 240000);
  const released = { ...stored.orders[0], fileCheck: { status: 'passed' } };
  for (const viewer of [actors.supplier, actors.ops]) {
    const [line] = publicOrderFor(released, viewer, stored).productionItems;
    assert.deepEqual(line.measurement, { widthMilli: 4000, heightMilli: 6000, unit: 'ft' });
    assert.deepEqual(line.sizeOverrideFileIds, ['art']);
  }
});

test('one flow sized listings require a size choice, apply printer width and retain the override', { skip }, async t => {
  const { call, db } = await setup(t, s => {
    enableFlow(s);
    s.files.find(f => f.fileId === 'art').detected = { kind: 'pdf', pageCount: 1, measureUnit: 'mm', widthMilli: 609600, heightMilli: 914400 };
    Object.assign(s.catalogItems.find(i => i.id === 'item_supplier'), { name: 'Outdoor banner', subcategoryCode: 'tarpaulins_outdoor_banners',
      pricingUnit: 'per_area', measureUnit: 'ft', printerMaxWidthFeet: 8 });
    Object.assign(s.catalogItems.find(i => i.id === 'item_replacement'), { name: 'Sintra board', subcategoryCode: 'posters_standees' });
  });
  const { file } = await call('client', 'GET', '/files/art');
  assert.equal(file.detected.printSize.widthFeet, 2);
  assert.equal(file.detected.printSize.heightInches, 36);
  const search = await call('client', 'GET', flow + '/services?q=foam%20board');
  assert.ok(search.services.some(s => s.serviceId === 'listing_marketing_piece'));
  const services = await call('client', 'GET', flow + '/services?categoryCode=marketing_collateral');
  const banner = services.services.find(s => s.serviceId === 'listing_tarpaulin_ft');
  const input = { ...datedJob, serviceId: banner.serviceId, quantity: 1, specs: { box: banner.controls[0].options[0].id },
    measurement: { width: 4000, height: 6000 } };
  assert.equal((await call('client', 'POST', flow + '/shops', input, 409)).error, 'size_confirmation_required');
  input.sizeOverrideFileIds = ['art'];
  const large = await call('client', 'POST', flow + '/shops', { ...input, measurement: { width: 9000, height: 6000 } });
  assert.equal(large.pick, null);
  const { path, quote } = await agreedJob(call, input);
  const pickup = await quote('pickup');
  assert.equal(pickup.payment.totalMinor, 34800);
  await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId: pickup.quoteId, payment: { method: 'qr' } });
  const stored = await loadStore(db);
  assert.deepEqual(stored.orderLineItems[0].structuredSpecSnapshot.sizeOverrideFileIds, ['art']);
  const order = stored.orders[0];
  const client = publicOrderFor(order, actors.client, stored);
  assert.equal('oneOrderFlow' in client, false);
  assert.deepEqual(client.productionItems[0].measurement, { widthMilli: 4000, heightMilli: 6000, unit: 'ft' });
  const released = { ...order, fileCheck: { status: 'passed' } };
  assert.deepEqual(publicOrderFor(released, actors.supplier, stored).productionItems[0].sizeOverrideFileIds, ['art']);
  assert.ok(publicOrderFor(released, actors.rider, stored).productionItems.every(line => !line.sizeOverrideFileIds));
});

test('one flow PDF upload and metadata agree on the physical print size', { skip }, async t => {
  const bytes = await readFile(new URL('./fixtures/artwork-check/page.pdf', import.meta.url));
  const { call } = await setup(t, enableFlow, { storageHandler(req, res) {
    req.resume();
    req.on('end', () => {
      const headers = { ETag: '"fixture"', 'Content-Type': 'application/pdf' };
      if (req.method === 'HEAD') headers['Content-Length'] = bytes.length;
      res.writeHead(200, headers);
      res.end(req.method === 'GET' ? bytes : undefined);
    });
  } });
  const form = new FormData();
  form.append('purpose', 'artwork');
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), 'page.pdf');
  const { file } = await call('client', 'POST', '/files', form, 201);
  assert.ok(file.detected.printSize.widthInches > 0);
  const read = await call('client', 'GET', '/files/' + file.fileId);
  assert.deepEqual(read.file.detected.printSize, file.detected.printSize);
});

test('one flow review clients see only review printers and cannot select a live shop', { skip }, async t => {
  const { call, add, db } = await setup(t, s => {
    paymentSetup(s);
    for (const u of s.users) if (['client', 'supplier'].includes(u.id)) u.reviewData = true;
  });
  await secondPrinter(add);
  const result = await call('client', 'POST', flow + '/shops', datedJob);
  assert.deepEqual(result.shops.map(c => c.supplierId), ['supplier']);
  const body = await sendBody(call);
  await call('client', 'POST', requests, { ...body, supplierId: 'replacement' }, 409);
  const { path, quote } = await agreedJob(call);
  const notices = (await loadStore(db)).notifications.filter(n => n.oneOrderFlow);
  assert.deepEqual(notices.map(n => n.userId).sort(), ['client', 'supplier']);
  assert.ok(notices.every(n => n.reviewData));
  const delivery = await quote('delivery');
  assert.deepEqual(delivery.payment.methods, ['qr']);
  await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId: delivery.quoteId, payment: { method: 'cash' } }, 409);
});

test('one flow accepts an agreed board price without changing the public volume break', { skip }, async t => {
  const { call, db } = await setup(t, s => {
    enableFlow(s);
    Object.assign(s.catalogItems.find(i => i.id === 'item_supplier'), { name: 'Sintra board', subcategoryCode: 'posters_standees' });
    s.catalogPriceTiers = [{ id: 'board_bulk', catalogItemId: 'item_supplier', minQuantity: 2,
      unitPriceMinor: 800, createdAt: AT, updatedAt: AT }];
  });
  const board = (await call('client', 'GET', flow + '/services?q=sintra')).services[0];
  const input = { ...datedJob, serviceId: board.serviceId, quantity: 2, specs: { box: board.controls[0].options[0].id } };
  const { id } = (await call('client', 'POST', requests, await sendBody(call, input), 201)).deal;
  const { deal } = await call('supplier', 'POST', shopRequests + '/' + id + '/reply',
    { expectedVersion: 1, action: 'offer', unitMinor: 900, fileChecked: true, readyAt });
  const path = requests + '/' + id;
  await call('client', 'POST', path + '/reply', { expectedVersion: 2, action: 'accept', offerId: deal.events[0].id });
  const { quoteId } = await call('client', 'POST', path + '/quote', { expectedVersion: 3, fulfillmentMode: 'pickup' });
  await call('client', 'POST', path + '/checkout', { expectedVersion: 3, quoteId, payment: { method: 'qr' } });
  const stored = await loadStore(db);
  assert.equal(stored.orders[0].supplierSubtotalMinor, 1800);
  assert.equal(stored.catalogPriceTiers.find(t => t.catalogItemId === 'item_supplier').unitPriceMinor, 800);
});

test('one flow keeps the same measured document when Print now cannot finish before closing', { skip }, async t => {
  const { db, add } = await setup(t, enableFlow);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const store = await loadStore(db);
  const probe = async (route, fields) => (await routeOrderFlow({ store, user: actors.client, req: { method: 'POST' },
    url: new URL(flow + route, 'http://test'), readBody: async () => ({ ...documentJob, ...fields }),
    now: () => '2026-10-05T09:55:00.000Z', id: createId })).body;
  const calendar = await probe('/calendar', { days: 3 });
  assert.equal(calendar.expressAvailable, false);
  assert.equal(calendar.earliestDay, '2026-10-06');
  const now = await probe('/shops', { mode: 'now' });
  assert.equal(now.pick, null);
  assert.equal(now.earliestDay, calendar.earliestDay);
  const dated = await probe('/shops', { mode: 'dated', date: now.earliestDay });
  assert.equal(dated.pick.supplierId, 'supplier');
  assert.equal(dated.shops[0].price.totalMinor, calendar.days[1].priceMinor);
});

test('one flow dated requests wait for the shop opening and keep a running timer across closing', { skip }, async t => {
  const { db, add } = await setup(t, enableFlow);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const { defaultShopSchedule } = await import('../src/availability.js');
  const { approvalSnapshotSha256 } = await import('../src/approval-proof.js');
  const { expireOrderFlowRequests, orderFlowExpiryDue } = await import('../src/order-flow.js');
  const initial = await loadStore(db);
  for (const [scenario, sent, start] of [
    ['night', '2026-10-05T14:00:00.000Z', '2026-10-06T00:00:00.000Z'],
    ['Sunday', '2026-10-11T01:00:00.000Z', '2026-10-12T00:00:00.000Z'],
    ['holiday', '2026-10-05T01:00:00.000Z', '2026-10-07T01:30:00.000Z'],
    ['before closing', '2026-10-05T09:55:00.000Z', '2026-10-05T09:55:00.000Z'],
  ]) await t.test(scenario, async () => {
    let store = scenario === 'night' ? await loadStore(db) : structuredClone(initial);
    const profile = store.supplierProfiles.find(p => p.userId === 'supplier');
    profile.schedule = defaultShopSchedule();
    if (scenario === 'holiday') {
      profile.schedule.closures.push({ startDay: '2026-10-05', endDay: '2026-10-06' });
      profile.schedule.week.find(w => w.weekday === 3).opensMinute = 570;
    }
    const run = async (at, actor, path, body) => (await routeOrderFlow({
      store, user: actors[actor], req: { method: body ? 'POST' : 'GET', headers: { 'idempotency-key': createId('tap') } },
      url: new URL(path, 'http://test'), readBody: async () => body, presign: async () => ({ url: 'signed' }),
      now: () => at, id: createId, audit,
    })).body;
    const calendar = await run(sent, 'client', flow + '/calendar', { ...documentJob, days: 12 });
    assert.equal(calendar.expressAvailable, false);
    assert.ok(calendar.earliestDay);
    const immediate = await run(sent, 'client', flow + '/shops', { ...documentJob, mode: 'now' });
    assert.equal(immediate.pick, null);
    assert.equal(immediate.earliestDay, calendar.earliestDay);
    const input = { ...documentJob, date: calendar.earliestDay };
    const map = await run(sent, 'client', flow + '/shops', input);
    assert.equal(map.pick.supplierId, 'supplier');
    const [card] = map.shops;
    assert.equal(card.isOpenNow, sent === start);
    assert.equal(card.selectable, true);
    assert.equal(card.acceptStartsAt, start);
    const listing = store.catalogItems.find(item => item.templateData?.addProductsServiceId === input.serviceId);
    // Only the client price belongs in the digest, never supplier pay.
    assert.equal(card.selectionToken, approvalSnapshotSha256([
      actors.client.id, input.serviceId, input.specs, input.quantity, input.fileIds, input.artworkLinks,
      undefined, undefined, undefined, '', input.mode, input.date, card.supplierId, listing.id, listing.version,
      card.speedTierId, card.price.totalMinor,
    ]));
    const { deal } = await run(sent, 'client', requests, { ...input, supplierId: card.supplierId, selectionToken: card.selectionToken });
    const deadline = new Date(Date.parse(start) + 900000).toISOString();
    assert.equal(deal.acceptStartsAt, start);
    assert.equal(deal.acceptBy, deadline);
    assert.equal(deal.expiresAt, deadline);
    const notice = store.notifications.find(n => n.orderFlowRequestId === deal.id && n.appRole === 'supplier');
    assert.equal(notice.body.includes('Manila'), sent !== start);
    for (const [actor, path] of [['client', requests], ['supplier', shopRequests]]) {
      const list = await run(sent, actor, path);
      const detail = await run(sent, actor, path + '/' + deal.id);
      for (const row of [list.requests[0], detail.deal]) {
        assert.equal(row.acceptStartsAt, start);
        assert.equal(row.acceptBy, deadline);
      }
    }
    const reply = at => run(at, 'supplier', shopRequests + '/' + deal.id + '/reply',
      { action: 'accept', expectedVersion: 1, fileChecked: true });
    if (scenario === 'night') {
      await db.transaction(() => saveStore(db, store));
      assert.equal(await orderFlowExpiryDue(db, sent), false);
      assert.equal(await orderFlowExpiryDue(db, start), true);
      store = await loadStore(db);
    }
    const tick = { at: start, id: createId, audit };
    assert.equal(expireOrderFlowRequests(store, tick), sent !== start);
    assert.equal(expireOrderFlowRequests(store, tick), false);
    if (scenario === 'night') {
      await db.transaction(() => saveStore(db, store));
      assert.equal(await orderFlowExpiryDue(db, start), false);
      assert.equal(expireOrderFlowRequests(await loadStore(db), tick), false);
    }
    const reminders = store.notifications.filter(n => n.appRole === 'supplier' && n.title.includes('timer started'));
    assert.equal(reminders.length, sent === start ? 0 : 1);
    if (reminders.length) assert.equal(reminders[0].at, start);
    await assert.rejects(reply(deadline), { code: 'request_closed' });
    const accepted = await reply(new Date(Date.parse(start) + 600000).toISOString());
    assert.equal(accepted.deal.status, 'agreed');
    assert.equal(accepted.deal.acceptBy, deadline);
  });
});

function timedPay(store, path, at, action, body) {
  return routeOrderFlow({ store, req: { method: 'POST', headers: { 'idempotency-key': createId('pay') } },
    url: new URL(path + '/' + action, 'http://test'), now: () => at, user: actors.client, id: createId, audit,
    readBody: async () => ({ expectedVersion: 2, ...body }) }).then(result => result.body);
}

for (const [kind, input, expiresAt] of [
  ['documents', documentJob, '2026-10-12T00:00:00.000Z'],
  ['today', { ...documentJob, date: '2026-10-05' }, '2026-10-05T06:15:00.000Z'],
  ['rush', rushJob, '2026-10-06T05:30:00.000Z'],
]) test('one flow checkout 30 minutes later and at the actual Pay boundary for ' + kind, { skip }, async t => {
  const { call, db, add } = await setup(t, enableFlow);
  if (kind === 'rush') await publishRush(call, db, { surchargeMinor: 5000 });
  else await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const { path, deal, quote } = await agreedJob(call, input);
  assert.equal(deal.readyAt, input.date + 'T08:00:00.000Z');
  assert.equal(deal.expiresAt, expiresAt);
  const agreed = await quote('pickup');
  assert.equal(agreed.expiresAt, expiresAt);
  const payment = { quoteId: agreed.quoteId, payment: { method: 'qr' } };
  const original = await loadStore(db);
  const times = ['2026-10-05T00:30:00.000Z', new Date(Date.parse(expiresAt) - 1).toISOString()];
  if (kind === 'rush') times.push('2026-10-05T17:00:00.000Z');
  for (const at of times) {
    const store = structuredClone(original);
    const refreshed = await timedPay(store, path, at, 'quote', { fulfillmentMode: 'pickup' });
    assert.equal(refreshed.quoteId, agreed.quoteId);
    await timedPay(store, path, at, 'checkout', payment);
    assert.equal(store.orders[0].promiseBy, deal.readyAt);
    assert.equal(store.orders[0].totalMinor, agreed.payment.totalMinor);
  }
  await assert.rejects(timedPay(original, path, expiresAt, 'checkout', payment), { code: 'request_closed' });
  assert.equal(original.orders.length, 0);
});

async function addFlowVoucher(db, code, valueMinor, endsAt = null, terms = {}) {
  const { issueVoucher } = await import('../src/vouchers.js');
  return db.transaction(async () => {
    const store = await loadStore(db);
    const campaign = { id: code, code, name: code, purpose: 'manual', mode: 'assigned', status: 'active',
      valueMinor, totalLimit: 10, perAccountLimit: 1, validityDays: endsAt ? null : 7, endsAt, createdAt: AT, updatedAt: AT, ...terms };
    store.voucherCampaigns.push(campaign);
    const { voucher } = issueVoucher(store, campaign, 'client', { id: createId, at: AT });
    await saveStore(db, store);
    return voucher.id;
  });
}

for (const discount of [0, 500]) test('one flow pins the agreed voucher discount of ' + discount + ' when a larger voucher arrives', { skip }, async t => {
  const { db, call } = await setup(t, paymentSetup);
  const locked = discount ? await addFlowVoucher(db, 'ORIGINAL', discount) : null;
  const { path, deal, quote } = await agreedJob(call);
  const first = await quote('delivery');
  const newer = await addFlowVoucher(db, 'LARGER', 1500);
  const next = await quote('delivery');
  assert.equal(deal.agreedMinor, 87000 - discount);
  assert.equal(next.payment.totalMinor, deal.agreedMinor + next.payment.deliveryFeeMinor);
  assert.equal(next.quoteId, first.quoteId);
  assert.equal(next.priceChange, undefined);
  await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId: first.quoteId, payment: { method: 'cash' } });
  const store = await loadStore(db);
  assert.equal(store.orders[0].voucher?.id ?? null, locked);
  assert.equal(store.orders[0].totalMinor, first.payment.totalMinor);
  assert.equal(store.vouchers.find(v => v.id === newer).status, 'available');
  assert.equal(store.voucherRedemptions.length, discount ? 1 : 0);
});

test('one flow expired voucher requires a new quote and explicit consent to the exact new total', { skip }, async t => {
  const { db, call } = await setup(t, paymentSetup);
  const until = '2026-10-05T00:10:00.000Z';
  await addFlowVoucher(db, 'EXPIRING', 500, until);
  const { path, quote } = await agreedJob(call);
  const original = await quote('pickup');
  await addFlowVoucher(db, 'ANOTHER', 400);
  const store = await loadStore(db);
  const pay = (quoteId, acceptedTotalMinor) => timedPay(store, path, until, 'checkout',
    { quoteId, acceptedTotalMinor, payment: { method: 'qr' } });
  await assert.rejects(pay(original.quoteId), { code: 'order_flow_changed' });
  const next = await timedPay(store, path, until, 'quote', { fulfillmentMode: 'pickup' });
  assert.deepEqual(next.priceChange, { reason: 'voucher_unavailable', previousPrintMinor: 86500, printMinor: 87000 });
  assert.notEqual(next.quoteId, original.quoteId);
  assert.equal(next.payment.totalMinor, 87000);
  await assert.rejects(pay(next.quoteId), { code: 'price_confirmation_required' });
  await assert.rejects(pay(next.quoteId, 86500), { code: 'price_confirmation_required' });
  assert.equal(store.orders.length, 0);
  await pay(next.quoteId, next.payment.totalMinor);
  await db.transaction(() => saveStore(db, store));
  const saved = await loadStore(db);
  assert.equal(saved.orders[0].supplierSubtotalMinor, 60000);
  assert.equal(saved.orders[0].totalMinor, 87000);
  assert.equal(saved.voucherReservations.length, 0);
  assert.equal(saved.orderFlowRequests[0].acceptedPriceChange.acceptedTotalMinor, 87000);
});

test('dated QR reminds once and releases the job and voucher 15 minutes after the 24-hour deadline', { skip }, async t => {
  const { datedPaymentDue, checkDatedPayment } = await import('../src/dated-payment-window.js');
  const { call, db } = await setup(t, paymentSetup);
  const voucherId = await addFlowVoucher(db, 'TIMEOUT', 500);
  const { path, quote } = await agreedJob(call);
  const { quoteId } = await quote('pickup');
  const { orderId } = await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId, payment: { method: 'qr' } });
  const before = await loadStore(db);
  const order = before.orders[0];
  const submitBy = '2026-10-06T00:00:00.000Z';
  assert.equal(order.payments.initial.submitBy, submitBy);
  assert.equal(publicOrderFor(order, actors.client, before).payments.initial.submitBy, submitBy);
  assert.equal(before.voucherReservations[0].status, 'reserved');
  const reminder = '2026-10-05T23:00:00.000Z';
  assert.equal(await datedPaymentDue(db, '2026-10-05T22:59:59.999Z'), false);
  assert.equal(await datedPaymentDue(db, reminder), true);
  const tick = at => checkDatedPayment(before, order, { at, id: createId, audit });
  assert.equal(tick(reminder), true);
  assert.equal(tick('2026-10-05T23:59:59.999Z'), false);
  await db.transaction(() => saveStore(db, before));
  assert.equal(await datedPaymentDue(db, reminder), false);
  const cancelAt = '2026-10-06T00:15:00.000Z';
  for (const at of [submitBy, '2026-10-06T00:14:59.999Z']) {
    assert.equal(await datedPaymentDue(db, at), false);
    assert.equal(tick(at), false);
  }
  assert.equal(await datedPaymentDue(db, cancelAt), true);
  const late = await apiForTest(t, domainClockEnv(cancelAt));
  // Wait for the timer to win before checking that submissions cannot reopen the order.
  for (let n = 0; n < 100 && await datedPaymentDue(db, cancelAt); n++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await datedPaymentDue(db, cancelAt), false);
  const submit = () => late('client', 'POST', '/orders/' + orderId + '/payments/initial/submit',
    { method: 'qr_manual', reference: 'TOO-LATE' });
  for (const result of await Promise.all(Array.from({ length: 4 }, submit))) {
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'payment_order_cancelled');
  }
  const saved = await loadStore(db);
  const cancelled = saved.orders[0];
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.cancelledBy, null);
  assert.equal(cancelled.cancelledAt, cancelAt);
  assert.equal(cancelled.payments.initial.status, 'not_submitted');
  assert.equal(cancelled.timeline.filter(e => e.state === 'cancelled').length, 1);
  assert.ok(saved.orderJobs.length && saved.orderJobs.every(job => job.state === 'cancelled'));
  assert.equal(saved.voucherReservations[0].status, 'released');
  assert.equal(saved.vouchers.find(v => v.id === voucherId).status, 'available');
  assert.equal(saved.voucherRedemptions.length, 0);
  assert.equal(saved.notifications.filter(n => n.orderId === orderId && n.appRole === 'client' && n.type === 'order_flow_update').length, 1);
  const notices = saved.notifications.filter(n => n.orderId === orderId && n.appRole === 'client' && n.type === 'order_cancelled');
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /If you already sent money, contact GRIDGO with your payment reference/);
  const printerNotices = saved.notifications.filter(n => n.appRole === 'supplier' && n.userId === order.supplierId
    && n.at === cancelAt && (n.orderId === orderId || n.orderFlowRequestId === before.orderFlowRequests[0].id));
  assert.equal(printerNotices.length, 1);
  assert.match(printerNotices[0].body, /cancelled/i);
  assert.equal(saved.auditLog.filter(e => e.action === 'order_flow.payment_expired').length, 1);
  assert.equal(await datedPaymentDue(db, cancelAt), false);
});

test('dated QR uses the earlier shop cutoff and preserves a timely receipt through review and rejection', { skip }, async t => {
  const { datedPaymentDue, checkDatedPayment } = await import('../src/dated-payment-window.js');
  const { call, db, add } = await setup(t, enableFlow);
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const { path, quote, deal } = await agreedJob(call, { ...documentJob, date: '2026-10-05' });
  const { quoteId } = await quote('pickup');
  const { orderId } = await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId, payment: { method: 'qr' } });
  const deadline = '2026-10-05T06:15:00.000Z';
  assert.equal(deal.expiresAt, deadline);
  const store = await loadStore(db);
  const order = store.orders[0];
  assert.equal(order.payments.initial.submitBy, deadline);
  const ctx = { at: '2026-10-05T06:30:00.000Z', id: createId, audit };
  for (const change of [{ oneOrderFlow: false }, { cash: {} }, { expressOrder: {} }, { bigOrder: {} }]) {
    assert.equal(checkDatedPayment(store, { ...order, ...change }, ctx), false);
  }
  delete order.payments.initial.submitBy;
  assert.equal(checkDatedPayment(store, order, { ...ctx, at: deadline }), false);
  assert.equal(checkDatedPayment(store, order, ctx), true, 'older orders also have a grace period');
  const payments = '/orders/' + orderId + '/payments/initial/';
  const early = await apiForTest(t, domainClockEnv('2026-10-05T06:14:59.999Z'));
  const receipt = await early('client', 'POST', payments + 'submit', { method: 'qr_manual', reference: 'IN-TIME' });
  assert.equal(receipt.status, 200);
  for (const stage of ['review', 'rejected']) {
    if (stage === 'rejected') await call('ops', 'POST', payments + 'reject', { reason: 'Transfer not found' });
    assert.equal(await datedPaymentDue(db, ctx.at), false);
    const saved = await loadStore(db);
    assert.equal(checkDatedPayment(saved, saved.orders[0], ctx), false);
  }
});

test('dated QR checkout ten seconds before cutoff allows 30 minutes to pay plus grace and releases the review shop', { skip }, async t => {
  const { datedPaymentDue } = await import('../src/dated-payment-window.js');
  const { call, db, add } = await setup(t, s => {
    enableFlow(s);
    for (const user of s.users) if (['client', 'supplier'].includes(user.id)) user.reviewData = true;
  });
  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const { path, quote } = await agreedJob(call, { ...documentJob, date: '2026-10-05' });
  const { quoteId } = await quote('pickup');
  const place = await apiForTest(t, domainClockEnv('2026-10-05T06:14:50.000Z'));
  const result = await place('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId, payment: { method: 'qr' } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const midpoint = '2026-10-05T06:29:50.000Z', cancelAt = '2026-10-05T06:59:50.000Z';
  assert.equal((await loadStore(db)).orders[0].payments.initial.submitBy, '2026-10-05T06:44:50.000Z');
  assert.equal(await datedPaymentDue(db, '2026-10-05T06:29:49.999Z'), false);
  for (const at of [midpoint, cancelAt]) {
    assert.equal(await datedPaymentDue(db, at), true);
    await apiForTest(t, domainClockEnv(at));
    // Boot starts a lifecycle pass independently of the first HTTP read.
    for (let n = 0; n < 100 && await datedPaymentDue(db, at); n++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await datedPaymentDue(db, at), false);
  }
  const store = await loadStore(db);
  assert.equal(store.orders[0].state, 'cancelled');
  assert.equal(store.orderFlowRequests[0].paymentReminderAt, midpoint);
  assert.equal(store.orders[0].cancelledAt, cancelAt);
  const updates = store.notifications.filter(n => n.oneOrderFlow && [midpoint, cancelAt].includes(n.at));
  assert.deepEqual(updates.map(n => n.userId), ['client', 'supplier']);
  assert.ok(updates.every(n => n.reviewData));
});

test('dated QR keeps the first of four receipts saved during grace and never cancels it', { skip }, async t => {
  const { datedPaymentDue, checkDatedPayment } = await import('../src/dated-payment-window.js');
  const { call, db } = await setup(t, paymentSetup);
  const { path, quote } = await agreedJob(call);
  const { quoteId } = await quote('pickup');
  const { orderId } = await call('client', 'POST', path + '/checkout', { expectedVersion: 2, quoteId, payment: { method: 'qr' } });
  const duringGrace = '2026-10-06T00:14:59.999Z', cancelAt = '2026-10-06T00:15:00.000Z';
  // A missed reminder must not fire with a deadline already in the past.
  assert.equal(await datedPaymentDue(db, duringGrace), false);
  const pending = await loadStore(db);
  assert.equal(checkDatedPayment(pending, pending.orders[0], { at: duringGrace, id: createId, audit }), false);
  const api = await apiForTest(t, domainClockEnv(duringGrace));
  const payments = await Promise.all(Array.from({ length: 4 }, (_, i) =>
    api('client', 'POST', '/orders/' + orderId + '/payments/initial/submit',
      { method: 'qr_manual', reference: 'GRACE-' + i })));
  assert.deepEqual(payments.map(p => p.status).sort(), [200, 409, 409, 409]);
  const saved = await loadStore(db);
  const order = saved.orders[0];
  assert.equal(order.state, 'initial_payment_review');
  assert.equal(order.payments.initial.reference, 'GRACE-' + payments.findIndex(p => p.status === 200));
  assert.equal(await datedPaymentDue(db, cancelAt), false);
  assert.equal(checkDatedPayment(saved, order, { at: cancelAt, id: createId, audit }), false);
  assert.equal(saved.auditLog.filter(e => e.action === 'order_flow.payment_expired').length, 0);
});

const handoffOn = s => { s.settings.newOrderFlow.enabled = false; enableFlow(s); };
const largeJob = { ...job, quantity: 1000, target: 'admin', need: 'Print for an event', date: submission.date };

test('one flow sends a large order to Admin and follows it to a confirmed payment with category orders off', { skip }, async t => {
  const { call, client, reply, db } = await setup(t, s => {
    handoffOn(s);
    s.addProductsServices.find(p => p.id === 'ap_tarpaulins_banners').bigOrderLimit = { quantity: 10, unit: 'pcs' };
    s.files.find(f => f.fileId === 'art').detected = { kind: 'pdf', pageCount: 1, measureUnit: 'mm', widthMilli: 609600, heightMilli: 914400 };
    for (const item of s.catalogItems) Object.assign(item, { name: 'Outdoor banner', subcategoryCode: 'tarpaulins_outdoor_banners',
      pricingUnit: 'per_area', measureUnit: 'ft', printerMaxWidthFeet: 8 });
  });
  const { services } = await call('client', 'GET', flow + '/services?categoryCode=marketing_collateral');
  const banner = services.find(s => s.serviceId === 'listing_tarpaulin_ft');
  const measurement = { width: 4000, height: 6000, unit: banner.measureUnit };
  const input = { ...datedJob, serviceId: banner.serviceId, specs: { box: banner.controls[0].options[0].id },
    quantity: 10, measurement, sizeOverrideFileIds: ['art'] };
  assert.equal((await call('client', 'POST', flow + '/calendar', input)).target, 'admin');

  const big = { ...input, target: 'admin', need: 'Event banners' };
  const { id } = (await client('/requests', big, 201, 'large-send')).deal;
  assert.equal((await client('/requests', big, 201, 'large-send')).deal.id, id);
  assert.equal((await client('/requests', { ...big, need: 'Other' }, 409, 'large-send')).error, 'idempotency_key_conflict');
  const sent = await loadStore(db);
  assert.deepEqual(sent.orderFlowRequests.map(r => r.id), [id]);
  assert.equal(sent.orders.length, 0);
  assert.deepEqual(sent.notifications.filter(n => n.orderFlowRequestId === id).map(n => n.type),
    ['ops_big_order_queued', 'ops_big_order_queued']);
  const [listed] = (await client('/requests')).requests;
  assert.deepEqual([listed.id, listed.actionBy], [id, 'admin']);

  const queue = '/ops/big-orders/' + id;
  assert.deepEqual((await call('ops', 'GET', '/ops/big-orders')).items.map(i => i.requestId), [id]);
  assert.deepEqual((await call('ops', 'GET', queue)).bigOrder.request.measurement, measurement);
  await call('ops', 'POST', queue + '/assign', { expectedVersion: 1 });
  await call('ops', 'POST', queue + '/notes', { expectedVersion: 2, note: 'staff only' });
  const detail = await call('ops', 'GET', '/ops/order-flow/requests/' + id);
  assert.match(detail.request.job.files[0].file.downloadUrl, /X-Amz-Signature=/);
  const offer = { action: 'offer', readyAt, supplierId: 'supplier', addressId: null, fileChecked: true, shopConfirmed: true };
  const first = await reply('ops', id, { ...offer, expectedVersion: 1 });
  await reply('client', id, { expectedVersion: 2, action: 'counter', offerId: first.deal.events[0].id,
    totalMinor: first.deal.events[0].totalMinor - 100, date: submission.date });
  const second = await reply('ops', id, { ...offer, expectedVersion: 3 });
  const accepted = await reply('client', id, { expectedVersion: 4, action: 'accept',
    offerId: second.deal.events.find(e => e.status === 'open').id });
  const seen = JSON.stringify([accepted, await client('/requests/' + id + '?include=request')]);
  assert.doesNotMatch(seen, /staff only|shopPayMinor|downloadUrl/);

  const pay = { expectedVersion: 5, payment: { method: 'qr' } };
  const { orderId } = await client('/requests/' + id + '/checkout', pay, 200, 'large-pay');
  assert.equal((await client('/requests/' + id + '/checkout', pay, 200, 'large-pay')).orderId, orderId);
  assert.deepEqual((await client('/requests')).requests, []);
  const [queued] = (await call('ops', 'GET', '/ops/big-orders')).items;
  assert.deepEqual([queued.orderId, queued.bigOrder.noteCount], [orderId, 1]);
  const path = '/orders/' + orderId;
  await call('client', 'POST', path + '/payments/initial/submit', { method: 'qr_manual', reference: 'LARGE-001' });
  await call('ops', 'POST', path + '/payments/initial/confirm', {});
  const stored = await loadStore(db);
  assert.equal(stored.orders.length, 1);
  const [order] = stored.orders;
  assert.equal(order.payments.initial.status, 'confirmed');
  assert.equal(order.state, 'needs_qa');
  assert.equal(order.totalMinor, accepted.deal.agreedMinor);
  assert.equal(order.promiseBy, readyAt);
  assert.equal((await call('client', 'GET', path)).order.id, orderId);
});

test('one flow Admin intake refuses others, opens no shop route and lets the owner cancel or replace', { skip }, async t => {
  const { call, client, reply, db } = await setup(t, handoffOn);
  for (const body of [submission, { ...submission, quantity: 1000 }, { ...largeJob, target: undefined }, {}]) {
    assert.equal((await client('/requests', body, 404)).error, 'not_found');
  }
  await client('/requests', { ...largeJob, quantity: 900 }, 409);
  await client('/services?categoryCode=marketing_collateral', null, 404);
  await client('/shops', job, 404);
  const first = (await client('/requests', largeJob, 201)).deal.id;
  const { id } = (await client('/requests', { ...largeJob, need: 'Revised', replaces: first, expectedVersion: 1 }, 201)).deal;
  assert.deepEqual((await client('/requests')).requests.map(r => r.id), [id]);

  const path = base + '/requests/' + id;
  await call('other', 'GET', path, null, 404);
  await call('other', 'POST', path + '/reply', { expectedVersion: 1, action: 'cancel' }, 404);
  await call('other', 'POST', path + '/checkout', { expectedVersion: 1, payment: { method: 'qr' } }, 404);
  assert.deepEqual((await call('other', 'GET', base + '/requests')).requests, []);
  await call('supplier', 'GET', path, null, 403);
  await call('supplier', 'POST', base + '/requests', largeJob, 403);
  for (const user of ['client', 'supplier']) {
    await call(user, 'GET', '/ops/order-flow/requests/' + id, null, 403);
    await call(user, 'GET', '/ops/big-orders', null, 403);
  }
  await call('supplier', 'GET', '/supplier/order-flow/requests', null, 404);
  await call('supplier', 'GET', '/supplier/order-flow/requests/' + id, null, 404);
  assert.equal((await loadStore(db)).orderFlowRequests.length, 2);

  await reply('ops', id, { expectedVersion: 1, action: 'cancel' }, 400);
  await reply('client', id, { expectedVersion: 9, action: 'cancel' }, 409);
  assert.equal((await reply('client', id, { expectedVersion: 1, action: 'cancel' })).deal.status, 'declined');
  assert.equal((await reply('client', id, { expectedVersion: 2, action: 'cancel' }, 409)).error, 'request_closed');
  assert.deepEqual((await client('/requests')).requests, []);
  assert.equal((await call('ops', 'GET', '/ops/big-orders/' + id)).bigOrder.bigOrder.status, 'closed');
  assert.equal((await loadStore(db)).notifications.filter(n => n.orderFlowRequestId === id && n.title === 'Request cancelled').length, 2);
});

test('one flow Admin intake checks the design link on send and Pay', { skip }, async t => {
  const { db } = await setup(t, handoffOn);
  const store = await loadStore(db);
  const links = [{ formatCode: 'canva_link', url: 'https://www.canva.com/design/fixture/view' }];
  const run = async (actor, path, body, probe) => {
    const args = { req: { method: 'POST', headers: { 'idempotency-key': createId('test') } }, url: new URL(path, 'http://test'),
      store, user: actor, readBody: async () => body, now: () => AT, id: createId, audit: () => {}, presign: async () => 'signed' };
    if (probe) await prepareFlowLinks(args.req, path, body, store, actor, probe);
    return (await routeOrderFlow(args)).body;
  };
  const ok = async () => ({ ok: true });
  const body = { ...largeJob, artworkLinks: links };
  await assert.rejects(run(actors.client, base + '/requests', body), { code: 'artwork_check_required' });
  await assert.rejects(run(actors.client, base + '/requests', body, async () => ({ ok: false })), { code: 'artwork_link_check_failed' });
  // A shop send is refused without a network check.
  await assert.rejects(run(actors.client, base + '/requests', { ...submission, artworkLinks: links },
    () => assert.fail('probed a closed route')), { code: 'not_found' });
  const { id } = (await run(actors.client, base + '/requests', body, ok)).deal;
  store.orderFlowRequests[0].bigOrder.assignedAdminId = actors.ops.id;
  const path = '/order-flow/requests/' + id;
  const card = await run(actors.ops, '/ops' + path + '/reply', { expectedVersion: 1, action: 'offer', readyAt,
    supplierId: 'supplier', addressId: null, fileChecked: true, shopConfirmed: true });
  await run(actors.client, '/me' + path + '/reply', { expectedVersion: 2, action: 'accept', offerId: card.deal.events[0].id });
  const pay = { expectedVersion: 3, payment: { method: 'qr' } };
  await assert.rejects(run(actors.client, '/me' + path + '/checkout', pay), { code: 'artwork_check_required' });
  await run(actors.client, '/me' + path + '/checkout', pay, ok);
  assert.deepEqual(store.orderLineItems[0].artworkLinks, links);
});

test('every switch combination opens only its own request routes', { skip }, async t => {
  const { call, client, api, db } = await setup(t, enableFlow);
  const large = (await client('/requests', largeJob, 201)).deal;
  const shop = (await client('/requests', submission, 201)).deal;
  const { expireOrderFlowRequests, orderFlowExpiryDue } = await import('../src/order-flow.js');
  const send = base + '/requests';
  const probes = {
    list: ['client', 'GET', send],
    services: ['client', 'GET', base + '/services?categoryCode=marketing_collateral'],
    shops: ['client', 'POST', base + '/shops', job],
    sendShop: ['client', 'POST', send, submission],
    sendLarge: ['client', 'POST', send, largeJob],
    large: ['client', 'GET', send + '/' + large.id],
    shop: ['client', 'GET', send + '/' + shop.id],
    // A stale version reaches the request without changing it.
    reply: ['client', 'POST', send + '/' + large.id + '/reply', { expectedVersion: 99, action: 'message', text: 'Hi' }],
    checkout: ['client', 'POST', send + '/' + large.id + '/checkout', { expectedVersion: 99 }],
    supplier: ['supplier', 'GET', '/supplier/order-flow/requests'],
    supplierShop: ['supplier', 'GET', '/supplier/order-flow/requests/' + shop.id],
    opsLarge: ['ops', 'GET', '/ops/order-flow/requests/' + large.id],
    queue: ['ops', 'GET', '/ops/big-orders?status=all'],
    queueLarge: ['ops', 'GET', '/ops/big-orders/' + large.id],
    oneServices: ['client', 'GET', flow + '/services?categoryCode=marketing_collateral'],
    oneCalendar: ['client', 'POST', flow + '/calendar', { ...job, quantity: 1000 }],
    oneSendLarge: ['client', 'POST', flow + '/requests', largeJob],
    limits: ['client', 'GET', '/me/big-order-limits'],
  };
  const off = Object.fromEntries(Object.keys(probes).map(key => [key, '404 not_found']));
  const old = { ...off, list: '200 shop', services: '200', shops: '200', sendShop: '201', sendLarge: '409 order_flow_target_changed',
    large: '404 request_not_found', shop: '200', reply: '404 request_not_found', checkout: '404 request_not_found',
    supplier: '200', supplierShop: '200' };
  const one = { oneServices: '200', oneCalendar: '200', oneSendLarge: '400 invalid_request' };
  const admin = { large: '200', reply: '409 request_version_conflict', checkout: '409 request_version_conflict',
    sendLarge: '201', opsLarge: '200', queue: '200 large', queueLarge: '200', limits: '200' };
  const both = { ...old, ...admin, list: '200 large,shop' };
  const bigOnly = { limits: '200', queue: '200', queueLarge: '404 big_order_not_found' };
  const cases = [
    ['', off, []],
    ['bigOrders', { ...off, ...bigOnly }, []],
    ['oneOrderFlow', { ...off, ...one }, []],
    // An earlier shop request looks like any unknown ID.
    ['oneOrderFlow,bigOrders', { ...off, ...admin, ...one, list: '200 large', shop: '404 request_not_found' }, ['large']],
    ['newOrderFlow', old, ['shop']],
    ['newOrderFlow,bigOrders', both, ['large', 'shop']],
    ['newOrderFlow,oneOrderFlow', { ...old, ...one }, ['shop']],
    ['newOrderFlow,oneOrderFlow,bigOrders', { ...both, ...one }, ['large', 'shop']],
  ];
  const named = rows => rows.map(r => r.requestId ?? r.id).flatMap(id => id === large.id ? ['large'] : id === shop.id ? ['shop'] : []).sort().join(',');
  for (const [on, expected, expiring] of cases) await t.test('on: ' + (on || 'none'), async () => {
    const { version } = await call('admin', 'GET', '/settings');
    await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Switch matrix',
      ...Object.fromEntries(['newOrderFlow', 'oneOrderFlow', 'bigOrders'].map(key => [key, { enabled: on.split(',').includes(key) }])) });
    const actual = {};
    for (const [name, [user, method, path, body]] of Object.entries(probes)) {
      const res = await api(user, method, path, body);
      const rows = name === 'list' ? res.body.requests : name === 'queue' ? res.body.items : null;
      actual[name] = [res.status, res.body.error ?? named(rows ?? [])].filter(Boolean).join(' ');
    }
    assert.deepEqual(actual, expected);
    // The preflight and the sweep must agree on which requests can end.
    const store = await loadStore(db);
    const at = large.expiresAt;
    expireOrderFlowRequests(store, { at, id: createId, audit });
    assert.equal(named(store.orderFlowRequests.filter(r => r.status === 'expired')), expiring.join(','));
    for (const [name, { id }] of Object.entries({ large, shop })) {
      const due = await db.transaction(async () => {
        await db.query('CREATE TEMP TABLE kept ON COMMIT DROP AS SELECT id, status FROM order_flow_requests');
        await db.query("UPDATE order_flow_requests SET status='declined' WHERE id<>$1", [id]);
        const result = await orderFlowExpiryDue(db, at);
        await db.query('UPDATE order_flow_requests r SET status=k.status FROM kept k WHERE k.id=r.id');
        return result;
      });
      assert.equal(due, expiring.includes(name), name);
    }
  });
});

test('a large request pauses with its switches, keeps its deadline and expires once when they return', { skip }, async t => {
  const { call, client, reply, db } = await setup(t, handoffOn);
  const { id, expiresAt } = (await client('/requests', largeJob, 201)).deal;
  const set = async patch => {
    const { version } = await call('admin', 'GET', '/settings');
    await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Pause', ...patch });
  };
  for (const key of ['oneOrderFlow', 'bigOrders']) {
    await set({ [key]: { enabled: false } });
    await client('/requests/' + id, null, 404);
    await reply('client', id, { expectedVersion: 1, action: 'cancel' }, 404);
    await set({ [key]: { enabled: true } });
    const { deal } = await client('/requests/' + id);
    assert.deepEqual([deal.status, deal.version, deal.expiresAt], ['waiting', 1, expiresAt]);
  }
  const { expireOrderFlowRequests, orderFlowExpiryDue } = await import('../src/order-flow.js');
  const store = await loadStore(db);
  const sweep = at => expireOrderFlowRequests(store, { at, id: createId, audit });
  store.settings.oneOrderFlow.enabled = false;
  assert.equal(sweep(expiresAt), false);
  store.settings.oneOrderFlow.enabled = true;
  assert.equal(sweep(AT), false);
  assert.equal(sweep(expiresAt), true);
  assert.equal(sweep(expiresAt), false);
  await db.transaction(() => saveStore(db, store));
  assert.equal(await orderFlowExpiryDue(db, expiresAt), false);
  const notices = (await loadStore(db)).notifications.filter(n => n.orderFlowRequestId === id && n.title === 'Print request expired');
  assert.deepEqual(notices.map(n => n.appRole).sort(), ['client', 'ops_admin', 'super_admin']);
});

test('design preview keeps one large request through concurrent sends, a policy edit and checkout with live switches off', { skip }, async t => {
  const { call, client, db, reply, add } = await setup(t, s => {
    Object.assign(s.settings, { designPreview: { enabled: true }, newOrderFlow: { enabled: false },
      oneOrderFlow: { enabled: false }, bigOrders: { enabled: false } });
  }, { policyEditor: 'admin' });
  await db.query("INSERT INTO design_preview_accounts(user_id, enabled) VALUES ('client',true), ('ops',true), ('admin',true)");
  const policy = '/ops/big-order-limits';
  const edit = policy + '/ap_flyers/preview';
  const change = { expectedVersion: 1, reason: 'Exercise preview policy', bigOrderLimit: { quantity: 1200, unit: 'pcs' } };
  assert.equal((await call('ops', 'GET', policy)).canEdit, false);
  assert.equal((await call('admin', 'GET', policy)).canEdit, true);
  await call('ops', 'PATCH', edit, change, 403);
  await call('admin', 'PATCH', edit, { ...change, bigOrderLimit: null }, 400);
  await call('admin', 'PATCH', edit, { ...change, reason: '' }, 400);
  await call('other', 'GET', '/me/big-order-limits', null, 404);
  const limits = await call('client', 'GET', '/me/big-order-limits');
  assert.equal(limits.limits.find(row => row.serviceId === 'ap_business_cards').bigOrderLimit.quantity, 500);
  const check = body => call('client', 'POST', '/me/big-order-limits/check', body);
  assert.equal((await check({ serviceId: 'ap_flyers', quantity: 999 })).isBigOrder, false);
  assert.equal((await check({ serviceId: 'ap_flyers', quantity: 1000 })).isBigOrder, true);
  assert.equal((await check({ express: 'plans', pages: 4, quantity: 25 })).isBigOrder, true);
  await call('client', 'POST', '/me/big-order-limits/check', { express: 'plans', pages: 0, quantity: 25 }, 400);
  const services = await client('/services?categoryCode=marketing_collateral');
  assert.ok(services.services.some(row => row.serviceId === job.serviceId && row.status === 'open'));
  const [sent, duplicate] = await Promise.all(['one', 'two'].map(key => client('/requests', largeJob, 201, key)));
  const { id, bigOrderDecision } = sent.deal;
  assert.equal(duplicate.deal.id, id);
  assert.equal((await client('/requests')).requests.length, 1);
  const path = '/requests/' + id;
  assert.equal((await client(path + '?include=request')).request.date, largeJob.date);
  const queue = '/ops/big-orders';
  assert.equal((await call('ops', 'GET', queue + '?tab=requests')).items[0].requestId, id);
  assert.equal((await call('admin', 'PATCH', edit, change)).limit.version, 2);
  await call('admin', 'PATCH', edit, change, 409);
  assert.equal((await check({ serviceId: 'ap_flyers', quantity: 1000 })).isBigOrder, false);
  assert.equal((await client('/requests', largeJob, 201)).deal.id, id);
  await call('ops', 'POST', queue + '/' + id + '/assign', { expectedVersion: 1 });
  const offer = await reply('ops', id, { expectedVersion: 1, action: 'offer', readyAt, fileChecked: true,
    supplierId: 'supplier', addressId: null, shopConfirmed: true });
  const accepted = await reply('client', id, { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  assert.deepEqual(accepted.deal.payment.methods, ['qr']);
  const checkout = method => ({ expectedVersion: 3, payment: { method } });
  assert.equal((await client(path + '/checkout', checkout('cash'), 409)).error, 'payment_method_not_allowed');
  const placed = await client(path + '/checkout', checkout('qr'));
  assert.equal((await call('ops', 'GET', queue + '?tab=in_progress')).items[0].orderId, placed.orderId);
  const store = await loadStore(db);
  assert.deepEqual(store.orders[0].bigOrderDecision, bigOrderDecision);
  assert.equal(store.orders[0].payoutMilestones.length, 3);
  assert.equal(store.addProductsServices.find(row => row.id === job.serviceId).bigOrderLimit.quantity, 1000);
  const changes = store.auditLog.filter(row => row.action === 'design_preview.big_order_limit_update');
  assert.deepEqual(changes.map(row => [row.actorId, row.reason, row.detail.current.quantity]), [['admin', change.reason, 1200]]);
  assert.equal(store.notifications.filter(row => row.orderFlowRequestId === id && row.type === 'ops_big_order_queued').length, 2);

  await add({ addProductsServiceId: 'ap_document_printing', readyTime: 15, prices: [{ optionKey: 'bw.a4', priceMinor: 300 }] });
  const docs = { ...largeJob, serviceId: 'ap_document_printing', quantity: 249, pages: 1000,
    specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' } };
  await client('/requests', docs, 409);
  const large = await client('/requests', { ...docs, quantity: 250, pages: 1 }, 201);
  assert.equal(large.deal.bigOrderDecision.triggers[0].orderedQuantity, 1000);
  await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id IN ('client','ops','admin')");
  await call('ops', 'GET', queue, null, 404);
  await call('admin', 'PATCH', edit, change, 404);
  await client('/requests/' + large.deal.id, null, 404);
  assert.deepEqual((await call('client', 'GET', '/orders/' + placed.orderId)).order.bigOrderDecision, bigOrderDecision);
});

test('design preview Admin intake validates and keeps shirt sizes and masked instructions through checkout', { skip }, async t => {
  const { db, call, client, reply, add } = await setup(t, s => {
    Object.assign(s.settings, { designPreview: { enabled: true }, newOrderFlow: { enabled: false },
      oneOrderFlow: { enabled: false }, bigOrders: { enabled: false } });
    s.supplierServices.push({ ...s.supplierServices[0], id: 'shirts', categoryCode: 'corporate_event_merch' });
    s.supplierServiceFileFormats.push({ supplierServiceId: 'shirts', formatCode: 'pdf' });
  });
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true),('ops',true)");
  await add({ addProductsServiceId: 'ap_shirts', readyTime: '4_7_days', unit: { code: 'shirt' },
    prices: [{ optionKey: 'plain_shirt.front_only', priceMinor: 25000 }] });
  const input = { ...largeJob, serviceId: 'ap_shirts', quantity: 50, specs: { box: 'plain_shirt.front_only' },
    sizeCounts: { S: 10, M: 5, L: 15, XL: 20 }, specialInstructions: 'Fold separately @example' };
  assert.equal((await client('/requests', { ...input, sizeCounts: { S: 49 } }, 400)).error, 'invalid_order_specs');
  assert.equal((await client('/requests', { ...input, specialInstructions: 'x'.repeat(301) }, 400)).error, 'invalid_special_instructions');
  const { id } = (await client('/requests', input, 201)).deal;
  const check = item => {
    assert.deepEqual(item.sizeCounts, input.sizeCounts);
    assert.equal(item.specialInstructions, 'Fold separately [masked]');
  };
  check((await client('/requests/' + id + '?include=request')).request.job);
  check((await call('ops', 'GET', '/ops/big-orders/' + id)).bigOrder.request);
  await call('ops', 'POST', '/ops/big-orders/' + id + '/assign', { expectedVersion: 1 });
  const offer = await reply('ops', id, { expectedVersion: 1, action: 'offer', readyAt, fileChecked: true,
    supplierId: 'supplier', addressId: null, shopConfirmed: true });
  await reply('client', id, { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  const { orderId } = await client('/requests/' + id + '/checkout', { expectedVersion: 3, payment: { method: 'qr' } });
  check((await call('client', 'GET', '/orders/' + orderId)).order.productionItems[0]);
  const store = await loadStore(db);
  check(publicOrderFor({ ...store.orders[0], fileCheck: { status: 'passed' } }, actors.supplier, store).productionItems[0]);
  assert.equal(store.orders[0].oneOrderFlow, undefined);
});

test('preview Express resumes after switch-off, hides the staff record and confirms QR with counter cash enabled', { skip }, async t => {
  const { db, call, client, reply, add } = await setup(t, s => {
    Object.assign(s.settings, { designPreview: { enabled: true }, newOrderFlow: { enabled: false },
      oneOrderFlow: { enabled: false }, bigOrders: { enabled: false }, cash: { ...s.settings.cash, enabled: true } });
    s.shopMoneyEvents.push({ id: 'counter', key: 'policy:supplier:1', kind: 'policy', supplierId: 'supplier',
      at: AT, data: { counterCashEnabled: true, version: 1 } });
    s.files.push({ fileId: 'preview_proof', ownerId: 'client', purpose: 'payment_proof', state: 'ready',
      objectKey: 'private/preview-proof', originalFilename: 'receipt.png', declaredContentType: 'image/png',
      detectedContentType: 'image/png', size: 100, createdAt: AT, references: [] });
  });
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true),('ops',true)");
  await add(documentTable);
  const toggle = async enabled => {
    const { version } = await call('admin', 'GET', '/settings');
    await call('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Check preview access', designPreview: { enabled } });
  };
  const { deal } = await client('/requests', { ...documents, target: 'admin', quantity: 250, need: 'Print event copies' }, 201);
  const path = '/requests/' + deal.id, queue = '/ops/big-orders/' + deal.id;
  await call('ops', 'POST', queue + '/assign', { expectedVersion: 1 });
  await call('ops', 'POST', queue + '/notes', { expectedVersion: 2, note: 'Private queue note' });
  await toggle(false);
  await client(path, null, 404);
  await call('ops', 'GET', queue, null, 404);
  await reply('client', deal.id, { expectedVersion: 1, action: 'cancel' }, 404);
  await toggle(true);
  assert.deepEqual((await client(path)).deal, deal);
  const offer = await reply('ops', deal.id, { action: 'offer', expectedVersion: 1, readyAt, unitMinor: 100,
    supplierId: 'supplier', addressId: null, shopConfirmed: true, fileChecked: true });
  const accepted = await reply('client', deal.id, { expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id });
  assert.deepEqual(accepted.deal.payment.methods, ['qr']);
  const checkout = method => client(path + '/checkout', { expectedVersion: 3, looksRight: true,
    expressConfirmation: accepted.deal.payment.expressConfirmation, payment: { method } }, method === 'cash' ? 409 : 200);
  assert.equal((await checkout('cash')).error, 'payment_method_not_allowed');
  const { orderId } = await checkout('qr');
  const orderPath = '/orders/' + orderId;
  const read = async actor => (await call(actor, 'GET', orderPath)).order;
  const hidden = order => {
    assert.equal(order.id, orderId);
    assert.equal(order.bigOrder, undefined);
    assert.equal(order.bigOrderDecision, undefined);
    assert.doesNotMatch(JSON.stringify(order), /Private queue note/);
  };
  assert.deepEqual((await read('ops')).bigOrderDecision, deal.bigOrderDecision);
  assert.equal((await read('ops')).bigOrder.notes[0].note, 'Private queue note');
  hidden(await read('admin'));
  hidden((await call('admin', 'GET', '/orders')).orders.find(row => row.id === orderId));
  await toggle(false);
  hidden(await read('ops'));
  const own = await read('client');
  assert.deepEqual(own.bigOrderDecision, deal.bigOrderDecision);
  assert.equal(own.bigOrder.notes, undefined);
  assert.equal(own.expressOrder.payment.options.defaultMethod, 'qr_ph');
  assert.deepEqual(own.expressOrder.payment.options.methods.find(row => row.method === 'cash_at_pickup'),
    { method: 'cash_at_pickup', available: false, reason: 'big_order_online_only' });
  const pay = orderPath + '/express/pay';
  assert.equal((await call('client', 'POST', pay, { method: 'cash_at_pickup' }, 409)).error, 'express_cash_unavailable');
  await call('client', 'POST', pay, { method: 'qr_ph', proofFileId: 'preview_proof', reference: 'LARGE-EXPRESS-001' });
  await call('ops', 'POST', orderPath + '/payments/initial/confirm', {});
  const [order] = (await loadStore(db)).orders;
  assert.equal(order.payments.initial.status, 'confirmed');
  assert.equal(order.state, 'payment_authorized');
  assert.equal(order.totalMinor, accepted.deal.agreedMinor);
  assert.deepEqual(order.bigOrderDecision, deal.bigOrderDecision);
  await toggle(true);
  assert.equal((await read('ops')).bigOrder.notes[0].note, 'Private queue note');
});
