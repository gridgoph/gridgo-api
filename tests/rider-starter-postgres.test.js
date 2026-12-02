import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { starterOrderEligible } from '../src/notifications.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { resetDatabase } from './fixtures/reset-database.js';

const DATABASE_URL = process.env.DATABASE_URL;
const kinds = ['drivers_license', 'drivers_license_back', 'plate_photo', 'or_cr', 'motorcycle_photo', 'resume'];
const at = '2026-12-05T04:00:00.000Z';
const date = '2030-01-01';
const casePath = '/approval-cases/case_rider';
const startPath = '/me/rider/start';
const payoutPath = '/me/rider/payout-account';

function ok(response, status = 200) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
}
function readyFile(fileId, purpose = 'rider_verification_document', ownerId = 'rider') {
  return { fileId, ownerId, purpose, state: 'ready', objectKey: 'test/' + fileId, originalFilename: 'photo.png',
    declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, createdAt: AT };
}
function addDocuments(store, selected) {
  for (const kind of selected) {
    store.files.push(readyFile(kind));
    store.riderDocuments.push({ id: 'doc_' + kind, riderId: 'rider', kind, fileId: kind, isCurrent: true,
      ...(kind === 'drivers_license' ? { expiresOn: date } : {}),
      ...(kind === 'motorcycle_photo' ? { description: 'Side view' } : {}), uploadedAt: AT });
  }
}
async function setup(t, prepare = () => {}) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.users.find(row => row.id === 'rider').verificationStatus = 'pending';
  store.riderProfiles.push({ userId: 'rider', vehicleType: 'motorcycle', plateNumber: 'TEST 123', licenseNumber: 'TEST 456', updatedAt: AT });
  store.approvalCases.push({ id: 'case_rider', userId: 'rider', kind: 'rider', status: 'pending',
    version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
  store.files.push(readyFile('qr', 'rider_payout_qr'), readyFile('foreign', 'rider_payout_qr', 'client'));
  store.deviceTokens.push({ id: 'starter-device', token: 'fixture-starter-device-token', userId: 'rider',
    platform: 'android', appRole: 'rider', createdAt: AT, updatedAt: AT });
  prepare(store);
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(at));
  const edit = fn => db.transaction(async () => { const state = await loadStore(db); fn(state); await saveStore(db, state); });
  return { db, api, edit };
}
async function payout(api) {
  const settings = ok(await api('rider', 'GET', payoutPath));
  const input = { expectedVersion: 0, accountName: 'Fixture Rider', holder: 'mine', qrFileId: 'qr',
    consent: { accepted: true, wording: settings.consentWording } };
  assert.equal((await api('rider', 'PATCH', payoutPath, { ...input, qrFileId: 'foreign' })).status, 400);
  assert.equal((await api('rider', 'PATCH', payoutPath, { ...input, consent: { accepted: false } })).status, 400);
  return ok(await api('rider', 'PATCH', payoutPath, input), 201).payoutAccount;
}
async function start(api) {
  const response = ok(await api('rider', 'GET', '/auth/me/rider'));
  return ok(await api('rider', 'POST', startPath, { expectedVersion: response.approvalCase.version,
    consent: { accepted: true, version: response.riderVerification.consentVersion } }));
}
async function staffStatus(api, status, waiting) {
  const list = ok(await api('ops', 'GET', '/users?role=rider'));
  const detail = ok(await api('ops', 'GET', casePath));
  assert.equal(list.users.find(row => row.id === 'rider').documentStatus, status);
  assert.equal(detail.documentStatus, status);
  assert.equal(list.documentStatusCounts.waiting_for_review, waiting);
  return detail;
}

test('Starter intake requires photos, plate, current expiry, private payout destination and consent', { skip: !DATABASE_URL }, async t => {
  const { api, db, edit } = await setup(t);
  const initial = await staffStatus(api, 'needs_documents', 0);
  assert.deepEqual(initial.riderDocuments, []);
  assert.equal((await api(null, 'GET', payoutPath)).status, 401);
  assert.equal((await api(null, 'POST', startPath, {})).status, 401);
  assert.equal((await api('client', 'GET', payoutPath)).status, 403);
  assert.ok(initial.missingDocuments.includes('plate_photo'));
  assert.ok(initial.missingDocuments.includes('payout_qr'));
  assert.equal((await api('ops', 'POST', casePath + '/reject',
    { expectedVersion: 1, requestId: 'test-early-reject', reason: 'No submitted application' })).status, 403);
  const body = { expectedVersion: 1, consent: { accepted: true, version: 1 } };
  assert.equal((await api('rider', 'POST', startPath, body)).body.error, 'rider_documents_incomplete');
  assert.equal((await api('rider', 'GET', '/dispatch/offers')).status, 403);
  assert.equal((await api('client', 'POST', casePath + '/remind', { requestId: 'test-remind' })).status, 403);
  ok(await api('ops', 'POST', casePath + '/remind', { requestId: 'test-remind' }));
  ok(await api('ops', 'POST', casePath + '/remind', { requestId: 'test-remind' }));
  const messages = (await loadStore(db)).notifications.filter(row => row.userId === 'rider' && row.type === 'rider_documents_reminder');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body, 'Please upload your documents in the GRIDGO Rider app.');
  assert.equal((await db.query('SELECT 1 FROM notification_push_outbox WHERE notification_id=$1 AND device_id=$2',
    [messages[0].id, 'starter-device'])).rowCount, 1);
  assert.equal((await payout(api)).qr.fileId, 'qr');
  assert.equal((await api('client', 'GET', '/files/qr')).status, 403);
  assert.equal((await api('ops', 'GET', '/files/qr')).status, 200);
  await edit(store => addDocuments(store, kinds.slice(0, 3)));
  await edit(store => { store.riderDocuments[0].expiresOn = '2026-12-05'; });
  assert.equal((await api('rider', 'POST', startPath, body)).status, 409);
  await edit(store => { store.riderDocuments[0].expiresOn = date; });
  assert.equal((await api('rider', 'POST', startPath, { ...body, consent: { accepted: false } })).body.error, 'consent_required');
  assert.equal((await start(api)).documentStatus, 'starter');
  const detail = await staffStatus(api, 'starter', 0);
  assert.equal(detail.riderPayoutAccount.qr.fileId, 'qr');
  assert.deepEqual(detail.missingDocuments, ['or_cr', 'motorcycle_photo', 'resume']);
  ok(await api('ops', 'POST', casePath + '/suspend', { expectedVersion: detail.approvalCase.version, requestId: 'test-suspend', reason: 'Document concern' }));
  await staffStatus(api, 'suspended', 0);
  assert.equal((await api('rider', 'GET', '/dispatch/offers')).status, 403);
});

test('full review counts only submitted complete riders and tracks requested re-uploads and rejections', { skip: !DATABASE_URL }, async t => {
  const { api } = await setup(t, store => {
    addDocuments(store, kinds);
    store.files.push(readyFile('new-resume'), readyFile('second-resume'));
  });
  await payout(api);
  await start(api);
  let detail = await staffStatus(api, 'starter', 0);
  const submit = () => api('rider', 'POST', '/me/approval-cases/rider/submit', { expectedVersion: detail.approvalCase.version,
    consent: { accepted: true, version: 1 } });
  ok(await submit());
  detail = await staffStatus(api, 'waiting_for_review', 1);
  ok(await api('ops', 'POST', casePath + '/needs-reupload', { expectedVersion: detail.approvalCase.version,
    requestId: 'test-reupload', documents: [{ kind: 'resume', reason: 'Unreadable' }] }));
  detail = await staffStatus(api, 'reupload_requested', 0);
  assert.ok(detail.missingDocuments.includes('resume'));
  ok(await api('rider', 'POST', '/files/new-resume/attach', { riderDocumentType: 'resume' }));
  detail = await staffStatus(api, 'reupload_requested', 0);
  ok(await submit());
  detail = await staffStatus(api, 'waiting_for_review', 1);
  ok(await api('ops', 'POST', casePath + '/reject', { expectedVersion: detail.approvalCase.version, requestId: 'test-reject', reason: 'Document concern' }));
  detail = await staffStatus(api, 'rejected', 0);
  assert.equal(detail.approvalCase.rejectionReason, 'Document concern');
  ok(await api('rider', 'POST', '/files/second-resume/attach', { riderDocumentType: 'resume' }));
  detail = await staffStatus(api, 'waiting_for_review', 1);
  ok(await api('ops', 'POST', casePath + '/approve', { expectedVersion: detail.approvalCase.version, requestId: 'test-approve' }));
  await staffStatus(api, 'approved', 0);
});

function dispatchOrder(base, id, totalMinor, { paid = true } = {}) {
  const order = structuredClone(base);
  order.id = id;
  order.title = 'Printed materials';
  order.quantity = 10;
  order.state = 'ready_for_dispatch';
  order.readyAt = AT;
  order.serviceFeeMinor = totalMinor - order.supplierSubtotalMinor - order.deliveryFeeMinor;
  order.totalMinor = totalMinor;
  order.onlineDueMinor = totalMinor;
  order.payments.initial.amountMinor = totalMinor;
  order.payments.initial.status = paid ? 'confirmed' : 'not_submitted';
  order.paymentAllocations.find(row => row.component === 'service_fee').amountMinor = order.serviceFeeMinor;
  return order;
}

test('Starter offers and acceptance enforce quota on both routes and preserve active trips', { skip: !DATABASE_URL }, async t => {
  const { api, db, edit } = await setup(t, store => {
    addDocuments(store, kinds);
    store.settings.riderCommissionFreeEnabled = true;
    const base = store.orders[0];
    const orders = Array.from({ length: 7 }, (_, index) => dispatchOrder(base, 'starter-' + index, index === 0 ? 150_000 : 12_000));
    store.orders.push(...orders, dispatchOrder(base, 'price-cap', 150_001), dispatchOrder(base, 'unpaid', 12_000, { paid: false }));
  });
  const offers = async () => ok(await api('rider', 'GET', '/dispatch/offers')).offers.filter(row => row.state === 'ready_for_dispatch');
  const me = async () => ok(await api('rider', 'GET', '/auth/me/rider'));
  const used = async () => (await me()).starter.jobsUsed;
  await payout(api);
  await start(api);
  let offer = (await offers())[0];
  assert.equal(offer.id, 'starter-0');
  assert.equal(ok(await api('rider', 'GET', '/orders/' + offer.id)).order.id, offer.id);
  const inbox = ok(await api('rider', 'GET', '/notifications?role=rider'));
  assert.ok(inbox.notifications.some(row => row.type === 'dispatch_available' && row.orderId === offer.id));
  assert.equal((await api('rider', 'POST', '/dispatch/price-cap/accept', {})).status, 409);
  assert.equal((await api('rider', 'POST', '/dispatch/unpaid/accept', {})).status, 409);
  assert.equal((await api('ops', 'POST', '/orders/starter-1/transition', { state: 'rider_assigned', riderId: 'rider' })).status, 409);

  const accept = (id, offerId) => api('rider', 'POST', '/dispatch/' + id + '/accept', { offerId });
  const first = await Promise.all([accept(offer.id, offer.dispatchOffer.id), accept(offer.id, offer.dispatchOffer.id)]);
  assert.deepEqual(first.map(response => response.status).sort(), [200, 409]);
  assert.equal(await used(), 1);
  offer = (await offers())[0];
  assert.equal(offer.id, 'starter-1');
  const legacy = ok(await api('rider', 'POST', '/orders/' + offer.id + '/transition', {
    state: 'rider_assigned', offerId: offer.dispatchOffer.id,
  })).order;
  assert.equal(legacy.state, 'rider_assigned');
  assert.equal(legacy.starterRiderAcceptances, undefined);
  assert.equal(await used(), 2);
  for (let i = 2; i <= 4; i++) {
    offer = (await offers())[0];
    assert.equal(offer.id, 'starter-' + i);
    ok(await accept(offer.id, offer.dispatchOffer.id));
  }
  assert.equal(await used(), 5);
  assert.deepEqual(await offers(), []);
  assert.equal((await me()).capabilities.receiveDispatchOffers, false);
  assert.equal((await me()).capabilities.startTracking, true);
  assert.equal((await accept('starter-5')).status, 409);
  assert.equal((await api('rider', 'POST', '/orders/starter-5/transition', { state: 'rider_assigned' })).status, 409);
  ok(await api('rider', 'POST', '/dispatch/starter-4/location', { lat: 7, lng: 125 }), 201);
  assert.equal(ok(await api('rider', 'GET', '/me/rider-commission-free')).commissionFree.state, 'before_first_delivery');
  await edit(store => {
    const order = store.orders.find(row => row.id === 'starter-4');
    order.state = 'out_for_delivery';
    store.files.push({ ...readyFile('drop', 'delivery_photo'),
      references: [{ type: 'order', id: order.id, field: 'deliveryPhotoFileIds' }] });
  });
  const delivered = ok(await api('rider', 'POST', '/dispatch/starter-4/delivery', { evidenceType: 'photo', evidenceFileId: 'drop' })).order;
  assert.equal(delivered.riderPayoutMinor, 1000);
  assert.equal(ok(await api('rider', 'GET', '/me/rider-commission-free')).commissionFree.day, 1);
  assert.equal(ok(await api('rider', 'GET', '/me/rider-wallet')).deliveries[0].riderPayoutMinor, 1000);
  assert.equal((await api('rider', 'POST', '/me/rider-wallet/topups', {})).status, 403);

  await edit(store => {
    for (const [id, cancelledBy, starterCancellationRole] of [
      ['starter-0', 'client', 'client'], ['starter-1', 'ops', 'ops_admin'], ['starter-2', 'rider', 'rider'],
    ]) {
      const order = store.orders.find(row => row.id === id);
      Object.assign(order, { state: 'cancelled', cancelledAt: at, cancelledBy, cancellationReason: 'Fixture cancellation', starterCancellationRole });
    }
  });
  assert.equal(await used(), 3);
  // The fixture wrote cancellation outcomes directly. An API save runs the
  // same locked dispatch reconciliation as a governed cancellation.
  const account = ok(await api('rider', 'GET', payoutPath));
  ok(await api('rider', 'PATCH', payoutPath, { expectedVersion: account.payoutAccount.version,
    accountName: 'Updated fixture account', holder: 'mine', qrFileId: 'qr',
    consent: { accepted: true, wording: account.consentWording } }));
  for (let i = 5; i <= 6; i++) {
    offer = (await offers())[0];
    assert.equal(offer.id, 'starter-' + i);
    ok(await accept(offer.id, offer.dispatchOffer.id));
  }
  assert.equal(await used(), 5);
  const persisted = await loadStore(db);
  const reminders = persisted.notifications.filter(row => row.userId === 'rider' && row.type === 'rider_starter_documents_reminder');
  assert.equal(reminders.length, 2);
  assert.match(reminders[0].body, /^2 Starter orders left/);
  assert.match(reminders[1].body, /^1 Starter orders left/);
  assert.equal((await db.query('SELECT 1 FROM notification_push_outbox WHERE notification_id=ANY($1::text[]) AND device_id=$2',
    [reminders.map(row => row.id), 'starter-device'])).rowCount, 2);

  let detail = ok(await api('ops', 'GET', casePath));
  assert.equal(detail.starter.jobsUsed, 5);
  ok(await api('rider', 'POST', '/me/approval-cases/rider/submit', { expectedVersion: detail.approvalCase.version,
    consent: { accepted: true, version: 1 } }));
  detail = ok(await api('ops', 'GET', casePath));
  ok(await api('ops', 'POST', casePath + '/approve', { expectedVersion: detail.approvalCase.version, requestId: 'uncap-rider' }));
  assert.equal((await me()).starter.jobsRemaining, null);
  offer = (await offers())[0];
  assert.equal(offer.id, 'price-cap');
  ok(await accept(offer.id, offer.dispatchOffer.id));
  assert.equal(await used(), 5);
});

test('Waiting count spans sign-up pages and test Operations only sees review riders', { skip: !DATABASE_URL }, async t => {
  const { api } = await setup(t, store => {
    addDocuments(store, kinds.slice(0, 2).concat(kinds.slice(3)));
    const newUser = (id, role, reviewData) => {
      store.users.push({ id, role, clerkUserId: 'clerk_' + id, email: id + '@example.invalid', name: id, reviewData, createdAt: AT, ...(role === 'rider' ? { verificationStatus: 'pending' } : {}) });
      store.userRoleMemberships.push({ userId: id, role, createdAt: AT });
    };
    newUser('review_rider', 'rider', true);
    newUser('test_ops', 'ops_admin', true);
    store.approvalCases.push({ id: 'case_review_rider', userId: 'review_rider', kind: 'rider', status: 'pending',
      version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
  });
  ok(await api('rider', 'POST', '/me/approval-cases/rider/submit', { expectedVersion: 1, consent: { accepted: true, version: 1 } }));
  const page = ok(await api('ops', 'GET', '/users?role=rider&limit=1'));
  assert.equal(page.users.length, 1);
  assert.equal(page.documentStatusCounts.waiting_for_review, 1);
  assert.equal(page.documentStatusCounts.needs_documents, 1);
  assert.ok(page.nextCursor);
  const review = ok(await api('test_ops', 'GET', '/users?role=rider&limit=1'));
  assert.deepEqual(review.users.map(row => row.id), ['review_rider']);
  assert.equal(review.documentStatusCounts.waiting_for_review, 0);
  assert.equal((await api('test_ops', 'GET', casePath)).status, 404);
  assert.equal((await api('test_ops', 'POST', casePath + '/remind', { requestId: 'private-reminder' })).status, 404);
});

test('Starter payment policy refuses cash and unsettled balances and applies the effective cap', () => {
  const store = fixture();
  const order = dispatchOrder(store.orders[0], 'boundary', 150_000);
  assert.equal(starterOrderEligible(store, order), true);
  assert.equal(starterOrderEligible(store, { ...order, cash: { method: 'cash' } }), false);
  assert.equal(starterOrderEligible(store, { ...order, directStoreDueMinor: 1 }), false);
  order.payments.final_online = { amountMinor: 500, method: 'qr_manual', status: 'not_submitted' };
  assert.equal(starterOrderEligible(store, order), false);
  order.payments.initial.amountMinor -= 500;
  order.payments.final_online.status = 'confirmed';
  assert.equal(starterOrderEligible(store, order), true);
  order.deliveryPin = { change: { status: 'applied', feeDifferenceMinor: 1 } };
  assert.equal(starterOrderEligible(store, order), false);
  delete order.deliveryPin;
  store.orderChangePayments.push({ orderId: order.id, principalMinor: 1, feeMinor: 0, amountMinor: 1 });
  assert.equal(starterOrderEligible(store, order), false);
});
