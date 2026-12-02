import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { defaultTaxonomy } from '../src/taxonomy.js';

const skip = !process.env.DATABASE_URL;
const detail = '/ops/shops/supplier/map-visibility';
const map = '/catalog/shops';
const express = '/express/shops?lat=14.6&lng=120.98&sort=nearest';
const visible = {clients: true, shops: true, riders: true, version: 1};

function ok(result, status = 200) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

test('staff visibility writes persist per audience with history while active pickup and staff assignment stay available', {skip}, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  const order = store.orders[0];
  order.state = 'rider_assigned';
  order.riderId = 'rider';
  const offer = {...structuredClone(order), id: 'offer', state: 'ready_for_dispatch', riderId: null};
  store.orders.push(offer);
  store.approvalCases.push({...store.approvalCases[0], id: 'case_rider', userId: 'rider', kind: 'rider'});
  store.taxonomy = defaultTaxonomy();
  store.settings.featuredPrints = {version: 1, catalogItemIds: ['item_supplier']};
  store.supplierServices.push({...store.supplierServices[0], id: 'service_documents',
    categoryCode: 'document_publication', turnaroundHours: 1, standardTurnaroundHours: 1});
  store.supplierServiceFileFormats.push({supplierServiceId: 'service_documents', formatCode: 'pdf'});
  const documents = {...store.catalogItems[0], id: 'documents', supplierServiceId: 'service_documents', subcategoryCode: 'document_printing',
    pricingUnit: 'per_page', express: true, printLayouts: ['fit_to_paper']};
  store.catalogItems.push(documents);
  store.files.push({...store.files[0], fileId: 'photo_documents', objectKey: 'private/photo_documents'});
  store.catalogItemPhotos.push({...store.catalogItemPhotos[0], catalogItemId: documents.id, fileId: 'photo_documents'});
  for (const [fileId, purpose, type] of [['artwork', 'artwork', 'application/pdf'], ['receipt', 'payment_proof', 'image/png']]) {
    store.files.push({fileId, purpose, ownerId: 'client', state: 'ready', objectKey: `private/${fileId}`,
      originalFilename: fileId, declaredContentType: type, detectedContentType: type, size: 100, createdAt: AT,
      ...(purpose === 'artwork' ? {artworkCheck: {status: 'passed', checkedAt: AT}} : {})});
  }
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(AT));
  const ids = async (actor, path = map) => ok(await api(actor, 'GET', path)).shops.map(shop => shop.supplierId);

  assert.equal((await api(null, 'GET', detail)).status, 401);
  for (const actor of ['client', 'supplier', 'rider']) {
    assert.equal((await api(actor, 'GET', detail)).status, 403);
    assert.equal((await api(actor, 'PATCH', detail, {expectedVersion: 1, clients: false})).status, 403);
  }
  assert.deepEqual(ok(await api('ops', 'GET', detail)).mapVisibility, visible);
  assert.deepEqual(ok(await api('admin', 'GET', '/ops/shops/map-visibility')).shops.find(shop => shop.supplierId === 'supplier').mapVisibility, visible);
  for (const actor of [null, 'client', 'replacement', 'rider']) assert.ok((await ids(actor)).includes('supplier'));
  assert.ok((await ids('client', express)).includes('supplier'));
  const clientOrder = ok(await api('client', 'GET', '/orders/order')).order;
  const {cart} = ok(await api('client', 'POST', '/me/carts', {fulfillmentMode: 'delivery', defaultDropoff: order.dropoff}), 201);
  const matchRequest = {subcategoryCode: 'flyers', cartId: cart.id, excludedSupplierIds: ['replacement']};
  const selection = ok(await api('client', 'POST', '/me/matches', matchRequest));
  const deadlinePath = '/me/deadline-days?subcategoryCode=document_printing&days=7';
  const deadlineDays = ok(await api('client', 'GET', deadlinePath));

  const hiddenFromClients = ok(await api('ops', 'PATCH', detail, {
    expectedVersion: 1, clients: false, reason: '  Map pilot  ',
  }));
  assert.deepEqual(hiddenFromClients.mapVisibility, {...visible, clients: false, version: 2});
  assert.deepEqual(hiddenFromClients.history.map(({actorId, actorRole, at, reason, before, after}) =>
    ({actorId, actorRole, at, reason, before, after})), [
    {actorId: 'ops', actorRole: 'ops_admin', at: AT, reason: 'Map pilot', before: visible, after: hiddenFromClients.mapVisibility},
  ]);
  assert.equal((await api('admin', 'PATCH', detail, {expectedVersion: 1, clients: true})).status, 409);
  assert.equal((await api('admin', 'PATCH', detail, {expectedVersion: 2, clients: 'false'})).status, 400);
  for (const actor of [null, 'client']) assert.deepEqual(await ids(actor), ['replacement']);
  assert.deepEqual(await ids('client', express), []);
  assert.equal(ok(await api('client', 'GET', map + '/supplier')).shop.supplierId, 'supplier');
  assert.equal(ok(await api('client', 'GET', '/catalog/items/item_supplier')).item.id, 'item_supplier');
  assert.equal(ok(await api('client', 'GET', '/catalog/media/photo_supplier')).fileId, 'photo_supplier');
  assert.deepEqual(ok(await api('client', 'GET', '/shops/supplier/ratings')), {summary: null});
  assert.deepEqual(ok(await api('client', 'GET', '/featured-prints')).items.map(item => item.id), ['item_supplier']);
  assert.deepEqual(ok(await api('client', 'GET', deadlinePath)), deadlineDays);
  const quote = ok(await api('client', 'POST', '/me/catalog-quotes', {catalogItemId: 'item_supplier', quantity: 1}));
  assert.equal(quote.quote.catalogItemId, 'item_supplier');
  ok(await api('client', 'GET', '/me/print-layout-check?catalogItemId=item_supplier'));
  const matched = ok(await api('client', 'POST', '/me/matches', matchRequest));
  assert.deepEqual(matched.listings.map(listing => listing.id), ['item_supplier']);
  const added = ok(await api('client', 'POST', `/me/carts/${cart.id}/lines`, {
    selectToken: selection.listings[0].selectToken, matchRequestId: selection.matchRequestId, optionIds: [], quantity: 1,
    artworkFileId: 'artwork',
  }), 201);
  const groupPath = `/me/carts/${cart.id}/groups/${added.cart.lines[0].id}/listings`;
  assert.ok(ok(await api('client', 'GET', groupPath)).listings.some(item => item.id === 'item_supplier'));
  const placed = ok(await api('client', 'POST', `/me/carts/${cart.id}/checkout`, {
    payment: {method: 'qr_manual', proofFileId: 'receipt', reference: 'map-visibility-test'},
  }), 201);
  assert.equal((await loadStore(db)).orders.find(row => row.id === placed.order.id).supplierId, 'supplier');
  for (const actor of ['replacement', 'rider', 'ops']) assert.ok((await ids(actor)).includes('supplier'));

  const hiddenFromShops = ok(await api('admin', 'PATCH', detail, {expectedVersion: 2, shops: false}));
  assert.deepEqual(hiddenFromShops.mapVisibility, {clients: false, shops: false, riders: true, version: 3});
  assert.deepEqual(hiddenFromShops.history.map(row => [row.actorRole, row.reason]), [['super_admin', null], ['ops_admin', 'Map pilot']]);
  assert.deepEqual(await ids('replacement'), ['replacement']);
  assert.ok((await ids('rider')).includes('supplier'));
  assert.ok((await ids('supplier')).includes('supplier'));

  const allHidden = ok(await api('admin', 'PATCH', detail, {expectedVersion: 3, riders: false}));
  assert.deepEqual(allHidden.mapVisibility, {clients: false, shops: false, riders: false, version: 4});
  for (const actor of ['replacement', 'rider']) {
    assert.deepEqual(await ids(actor), ['replacement']);
    assert.equal(ok(await api(actor, 'GET', map + '/supplier')).shop.supplierId, 'supplier');
    assert.equal(ok(await api(actor, 'GET', '/catalog/items/item_supplier')).item.id, 'item_supplier');
  }
  assert.ok((await ids('ops', '/ops/catalog/shops')).includes('supplier'));
  assert.deepEqual(ok(await api('rider', 'GET', '/orders/order')).order.pickup, order.pickup);
  const dispatch = ok(await api('rider', 'GET', '/dispatch/offers')).offers;
  assert.deepEqual(dispatch.find(row => row.id === order.id).pickup, order.pickup);
  const unaccepted = dispatch.find(row => row.id === offer.id);
  assert.equal(unaccepted.pickup, null);
  assert.equal(unaccepted.supplierId, undefined);
  assert.equal(ok(await api('rider', 'GET', '/orders/offer')).order.pickup, null);
  const accepted = ok(await api('rider', 'POST', '/dispatch/offer/accept', {offerId: unaccepted.dispatchOffer.id}));
  assert.deepEqual(accepted.order.pickup, order.pickup);
  assert.deepEqual(ok(await api('client', 'GET', '/orders/order')).order, clientOrder);
  const assignment = ok(await api('ops', 'GET', '/orders/order/eligible-suppliers'));
  assert.ok(assignment.candidates.some(row => row.supplier.id === order.supplierId && row.eligible));

  const restored = ok(await api('admin', 'PATCH', detail, {
    expectedVersion: 4, clients: true, shops: true, riders: true,
  }));
  assert.deepEqual(restored.mapVisibility, {...visible, version: 5});
  const unchanged = ok(await api('ops', 'PATCH', detail, {expectedVersion: 5, clients: true}));
  assert.deepEqual(restored, unchanged);
  assert.deepEqual(ok(await api('ops', 'GET', detail)), restored);
  assert.equal((await loadStore(db)).auditLog.filter(row => row.action === 'shop_map_visibility.update').length, 4);
  for (const actor of ['client', 'replacement', 'rider']) assert.ok((await ids(actor)).includes('supplier'));
  assert.ok((await ids('client', express)).includes('supplier'));
});

test('Test Operations can change review shops and read changes by other review staff', {skip}, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  for (const user of store.users) {
    if (['client', 'ops', 'supplier'].includes(user.id)) user.reviewData = true;
  }
  store.users.push({...store.users.find(user => user.id === 'ops'), id: 'next_ops', clerkUserId: 'clerk_next_ops',
    name: 'Second reviewer', email: 'next_ops@example.invalid'});
  store.userRoleMemberships.push({userId: 'next_ops', role: 'ops_admin', createdAt: AT});
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(AT));
  const list = ok(await api('ops', 'GET', '/ops/shops/map-visibility'));
  assert.deepEqual(list.shops.map(shop => shop.supplierId), ['supplier']);
  const other = '/ops/shops/replacement/map-visibility';
  assert.equal((await api('ops', 'GET', other)).status, 404);
  assert.equal((await api('ops', 'PATCH', other, {expectedVersion: 1, clients: false})).status, 404);
  const changed = ok(await api('ops', 'PATCH', detail, {expectedVersion: 1, clients: false}));
  assert.equal(changed.history[0].actorId, 'ops');
  assert.deepEqual(ok(await api('client', 'GET', map)).shops, []);
  assert.equal(ok(await api('client', 'GET', map + '/supplier')).shop.supplierId, 'supplier');
  assert.equal((await api(null, 'GET', map + '/supplier')).status, 404);
  assert.equal((await api('client', 'GET', map + '/replacement')).status, 404);
  assert.deepEqual(ok(await api('ops', 'GET', detail)), changed);
  const restored = ok(await api('next_ops', 'PATCH', detail, {expectedVersion: 2, clients: true}));
  assert.deepEqual(restored.history.map(row => row.actorId), ['next_ops', 'ops']);
  for (const actor of ['ops', 'next_ops']) assert.deepEqual(ok(await api(actor, 'GET', detail)), restored);
});
