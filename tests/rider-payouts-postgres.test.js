import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { RIDER_PAYOUT_CONSENT } from '../src/rider-payout-account.js';
import { AT, fixture } from './fixtures/reschedule.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { resetDatabase } from './fixtures/reset-database.js';

const skip = !process.env.DATABASE_URL;
const before = '2026-11-28T06:59:59.000Z';
const cutoff = '2026-11-28T07:00:00.000Z';
const tomorrow = '2026-11-29T07:00:00.000Z';
const wallet = '/me/rider-wallet';
const payouts = '/ops/rider-payouts';
const responseBody = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};

function image(fileId, purpose, ownerId, references = []) {
  return { fileId, purpose, ownerId, references, state: 'ready', objectKey: `private/${fileId}`,
    originalFilename: 'proof.png', declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, createdAt: AT };
}

async function setup(t, { names = ['order'], commissionFree = false, qr = true, review = false } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.riderCommissionFreeEnabled = commissionFree;
  store.settings.shopMoney = { payoutTime: '15:00', weeklyNettingEnabled: true };
  const [order] = store.orders;
  const [line] = store.orderLineItems;
  const [job] = store.orderJobs;
  store.orders = names.map(id => ({ ...structuredClone(order), id, state: 'out_for_delivery', riderId: 'rider',
    riderAssignedAt: AT, riderProgress: { riderId: 'rider', assignedAt: AT, events: { arrived: AT } } }));
  store.orderJobs = names.map(id => ({ ...structuredClone(job), id: `job_${id}`, orderId: id, riderId: 'rider', state: 'out_for_delivery' }));
  store.orderLineItems = names.map(id => ({ ...structuredClone(line), id: `line_${id}`, orderId: id, jobId: `job_${id}` }));
  store.users.push({ id: 'testops', clerkUserId: 'clerk_testops', role: 'ops_admin', email: ['testops', 'example.invalid'].join('@'), reviewData: true, name: 'Test staff', createdAt: AT });
  store.users.push({ id: 'other_rider', clerkUserId: 'clerk_other_rider', role: 'rider',
    email: ['other_rider', 'example.invalid'].join('@'), name: 'Second rider', verificationStatus: 'approved', createdAt: AT });
  store.userRoleMemberships.push({ userId: 'testops', role: 'ops_admin', createdAt: AT });
  store.userRoleMemberships.push({ userId: 'other_rider', role: 'rider', createdAt: AT });
  store.approvalCases.push({ id: 'rider_case', userId: 'rider', kind: 'rider', status: 'approved',
    version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
  if (review) for (const user of store.users.filter(user => ['client', 'rider', 'supplier'].includes(user.id))) user.reviewData = true;
  for (const order of store.orders) {
    if (review) order.payments.initial = { ...order.payments.initial, simulated: true, confirmationSource: 'review_data' };
    if (order.id === 'edge') order.handover = { version: 1, otp: '123456', createdAt: AT };
    store.files.push(image(`delivery_${order.id}`, 'delivery_photo', 'rider', [{ type: 'order', id: order.id, field: 'deliveryPhotoFileIds' }]));
  }
  store.files.push(image('qr', 'rider_payout_qr', 'rider',
    qr ? [{ type: 'rider_payout_account', id: 'rider', field: 'qr' }] : []),
    image('new_qr', 'rider_payout_qr', 'rider'), image('receipt', 'payout_receipt', 'ops'),
    image('test_receipt', 'payout_receipt', 'testops'));
  if (qr) store.riderPayoutAccounts.push({ riderId: 'rider', qrFileId: 'qr', accountName: 'Original name',
    holder: 'mine', consentWording: RIDER_PAYOUT_CONSENT, updatedAt: AT, version: 1 });
  await db.transaction(() => saveStore(db, store));
  const at = time => parityApiForTest(t, false, Date.parse(time), { stableFixture: true });
  return { db, at };
}

const deliver = (api, orderId = 'order', extra = {}) => api('rider', 'POST', `/dispatch/${orderId}/delivery`,
  { evidenceType: 'signature', evidenceFileId: `delivery_${orderId}`, ...extra });
const prepare = (api, staff = 'ops') => api(staff, 'POST', `${payouts}/run`, {});
const list = async (api, staff = 'ops', query = '') => responseBody(await api(staff, 'GET', payouts + query)).payouts;
const summary = async api => responseBody(await api('rider', 'GET', wallet)).wallet.payouts;
const history = async api => responseBody(await api('rider', 'GET', '/me/rider-payouts')).payouts;
const mark = (api, row, action, input, staff = 'ops') => api(staff, 'POST', `${payouts}/${row.id}/${action}`, input);
const changeQr = (api, expectedVersion, qrFileId) => api('rider', 'PATCH', '/me/rider/payout-account',
  { expectedVersion, qrFileId, accountName: 'New name', holder: 'family', consent: { accepted: true, wording: RIDER_PAYOUT_CONSENT } });

test('signed deliveries earn the commission-free share and the shared cutoff excludes equality', { skip }, async t => {
  const { db, at } = await setup(t, { names: ['order', 'edge', 'second'], commissionFree: true });
  const early = await at(before);
  const due = await at(cutoff);
  const next = await at(tomorrow);
  assert.equal((await deliver(early, 'order', { evidenceFileId: 'missing' })).status, 400);
  assert.equal((await summary(early)).toBePaid.amountMinor, 0);
  responseBody(await deliver(early));
  assert.equal((await deliver(early)).status, 409);
  responseBody(await deliver(early, 'second'));
  assert.equal((await summary(early)).toBePaid.amountMinor, 2000);
  assert.equal(responseBody(await prepare(early)).run, null);
  assert.equal((await deliver(due, 'edge', { otp: '654321' })).body.error, 'handover_otp_mismatch');
  responseBody(await deliver(due, 'edge', { otp: '123456', evidenceType: 'photo' }));

  // Two replicas preparing the same due date still create one payout.
  const runs = await Promise.all([prepare(due), prepare(due)]);
  assert.deepEqual(responseBody(runs[0]).run, responseBody(runs[1]).run);
  const [row] = await list(due);
  assert.equal(row.status, 'pending');
  assert.equal(row.cutoffAt, cutoff);
  assert.equal(row.deliveryCount, 2);
  assert.equal(row.amountMinor, 2000);
  assert.equal(row.payoutAccount.accountName, 'Original name');
  assert.deepEqual(row.orders.map(order => order.orderId), ['order', 'second']);
  assert.equal((await db.query("SELECT count(*) FROM shop_money_events WHERE kind='settlement_run'")).rows[0].count, 0);
  const payment = { amountMinor: 2000, receiptFileId: 'receipt', reference: 'TRANSFER-1' };
  assert.equal((await mark(due, row, 'mark-paid', { ...payment, amountMinor: 1 })).status, 409);
  assert.equal((await mark(due, row, 'mark-paid', { ...payment, receiptFileId: 'qr' })).status, 400);
  assert.equal((await mark(due, row, 'mark-paid', { ...payment, reference: '' })).status, 400);
  assert.equal(responseBody(await mark(due, row, 'mark-paid', payment)).payout.status, 'paid');
  assert.equal(responseBody(await mark(due, row, 'mark-paid', payment)).replayed, true);
  assert.equal((await mark(due, row, 'mark-failed', { reason: 'Duplicate' })).status, 409);
  assert.equal((await summary(due)).paid.amountMinor, 2000);
  assert.equal((await summary(due)).toBePaid.amountMinor, 1000);
  assert.deepEqual(Object.fromEntries(responseBody(await due('rider', 'GET', wallet)).deliveries
    .map(row => [row.orderId, row.payoutStatus])), { edge: 'to_be_paid', order: 'paid', second: 'paid' });
  const [paid] = await history(due);
  assert.equal(paid.reference, 'TRANSFER-1');
  assert.equal(paid.paidAt, cutoff);
  assert.deepEqual(paid.orders.map(row => row.orderId), ['order', 'second']);
  assert.equal(paid.payoutAccount, undefined);
  assert.equal((await due('rider', 'GET', '/files/receipt')).status, 200);
  assert.equal((await due('client', 'GET', '/files/receipt')).status, 403);
  assert.equal((await due('other_rider', 'GET', '/files/receipt')).status, 403);
  assert.deepEqual(responseBody(await due('other_rider', 'GET', '/me/rider-payouts?riderId=rider')).payouts, []);
  assert.deepEqual(await list(due, 'testops', '?includeReviewData=1'), []);
  assert.equal((await due('testops', 'GET', '/files/qr')).status, 404);
  assert.equal((await mark(due, row, 'mark-paid', { ...payment, simulated: true }, 'testops')).status, 404);
  await db.transaction(() => db.query("UPDATE users SET role='ops_admin', account_type=NULL WHERE id='other'"));
  assert.equal((await due('other', 'GET', payouts)).status, 403);
  assert.equal((await due('other', 'GET', '/files/qr')).status, 403);
  assert.equal((await due('other', 'GET', '/files/receipt')).status, 403);
  const stored = await loadStore(db);
  assert.equal(stored.auditLog.find(entry => entry.action === 'rider.payout_prepared' && entry.entityId === row.id)?.actorId, 'ops');
  const notices = stored.notifications.filter(n => n.type === 'rider_payout_paid');
  assert.equal(notices.filter(n => n.userId === 'rider' && n.body === 'GRIDGO paid you ₱20.00 for 2 deliveries. Ref: TRANSFER-1.').length, 1);
  responseBody(await prepare(next));
  const [edge] = await list(next);
  assert.deepEqual(edge.orders.map(row => row.orderId), ['edge']);
  const { version } = responseBody(await next('admin', 'GET', '/settings'));
  const settingsChange = { expectedVersion: version, reason: 'Adjusted settlement schedule', shopMoney: { payoutTime: '15:30' } };
  assert.equal((await next('ops', 'PATCH', '/settings', settingsChange)).status, 403);
  responseBody(await next('admin', 'PATCH', '/settings', settingsChange));
  assert.equal((await list(next))[0].cutoffAt, tomorrow);
  assert.equal((await summary(next)).nextCutoffAt, '2026-11-30T07:30:00.000Z');
});

test('missing QR and refused transfer carry over on successive dates using the next QR revision', { skip }, async t => {
  const { at } = await setup(t, { qr: false });
  const early = await at(before);
  const due = await at(cutoff);
  const next = await at(tomorrow);
  const later = await at('2026-11-30T07:00:00.000Z');
  responseBody(await deliver(early));
  responseBody(await prepare(due));
  const [missing] = await list(due);
  assert.equal(missing.status, 'failed');
  assert.equal(missing.failureCode, 'missing_payout_qr');
  assert.equal(missing.amountMinor, 850);
  assert.equal((await summary(due)).failed.amountMinor, 850);
  assert.equal((await summary(due)).toBePaid.amountMinor, 850);
  responseBody(await changeQr(due, 0, 'qr'), 201);
  responseBody(await prepare(due));
  assert.equal((await list(due)).length, 1);

  responseBody(await prepare(next));
  const [pending] = await list(next);
  assert.equal(pending.payoutAccount.qr.fileId, 'qr');
  responseBody(await changeQr(next, 1, 'new_qr'));
  assert.equal((await list(next))[0].payoutAccount.qr.fileId, 'qr');
  assert.equal((await mark(next, pending, 'mark-failed', { reason: ' ' })).status, 400);
  const failed = responseBody(await mark(next, pending, 'mark-failed', { reason: 'Transfer rejected' })).payout;
  assert.equal(failed.failureCode, 'transfer_failed');
  assert.equal(failed.failureReason, 'Transfer rejected');
  assert.equal((await history(next))[0].failureReason, undefined);
  assert.equal((await history(next))[0].failureMessage, "We couldn't pay you today. Check your payout QR.");
  assert.equal((await summary(next)).failed.amountMinor, 850);
  assert.equal(responseBody(await mark(next, pending, 'mark-failed', { reason: 'Transfer rejected' })).replayed, true);

  responseBody(await prepare(later));
  const [retry] = await list(later);
  assert.equal(retry.payoutAccount.qr.fileId, 'new_qr');
  assert.equal(retry.amountMinor, 850);
  assert.equal((await summary(later)).failed.amountMinor, 0);
});

test('open rider-related issues hold earnings and block a prepared payout until cleared', { skip }, async t => {
  const { at } = await setup(t, { names: ['order', 'held', 'shop_issue'] });
  const early = await at(before);
  const due = await at(cutoff);
  const next = await at(tomorrow);
  for (const id of ['order', 'held', 'shop_issue']) responseBody(await deliver(early, id));
  const issue = async (api, id, kind) => responseBody(await api('client', 'POST', `/orders/${id}/issues`,
    { kind, description: 'Check the handover evidence.' }), 201).issue;
  const held = await issue(early, 'held', 'damage');
  await issue(early, 'shop_issue', 'material_quality');
  assert.equal((await summary(early)).onHold.amountMinor, 850);
  assert.equal((await summary(early)).toBePaid.amountMinor, 1700);
  assert.equal(responseBody(await early('rider', 'GET', wallet)).deliveries.find(row => row.orderId === 'held').payoutStatus, 'on_hold');
  responseBody(await prepare(due));
  const [row] = await list(due);
  assert.deepEqual(row.orders.map(order => order.orderId), ['order', 'shop_issue']);
  const lateIssue = await issue(due, 'order', 'delivery');
  assert.equal((await list(due))[0].blockedReason, 'rider_dispute_open');
  const proof = { amountMinor: 1700, reference: 'TRANSFER-2', receiptFileId: 'receipt' };
  assert.equal((await mark(due, row, 'mark-paid', proof)).body.error, 'rider_dispute_open');
  responseBody(await due('ops', 'POST', `/issues/${lateIssue.id}/decision`,
    { expectedVersion: 1, fault: 'shop', remedy: 'reprint', reason: 'Reviewed evidence', evidenceIds: ['delivery'],
      costMinor: 850, gridgoCostMinor: 0 }));
  assert.equal(responseBody(await mark(due, row, 'mark-paid', proof)).payout.status, 'paid');
  responseBody(await due('ops', 'POST', `/issues/${held.id}/resolve`, { resolution: 'Reviewed evidence' }));
  assert.equal((await summary(due)).onHold.amountMinor, 0);
  responseBody(await prepare(next));
  assert.deepEqual((await list(next))[0].orders.map(order => order.orderId), ['held']);
});

test('test Operations can record only simulated payouts and only the owner can read rider history', { skip }, async t => {
  const { at } = await setup(t, { review: true, commissionFree: true });
  const early = await at(before);
  const due = await at(cutoff);
  responseBody(await deliver(early));
  // Review deliveries do not earn the real commission-free incentive.
  assert.equal((await summary(early)).toBePaid.amountMinor, 850);
  responseBody(await prepare(due, 'testops'));
  assert.deepEqual(await list(due), []);
  assert.equal((await due(null, 'GET', payouts)).status, 401);
  assert.equal((await due('supplier', 'GET', payouts)).status, 403);
  assert.equal((await due('client', 'GET', '/me/rider-payouts?riderId=rider')).status, 403);
  const [row] = await list(due, 'testops');
  assert.equal(row.simulated, true);
  assert.equal((await list(due, 'ops', '?includeReviewData=1'))[0].id, row.id);
  const payment = { amountMinor: 850, reference: 'TEST-TRANSFER', receiptFileId: 'test_receipt' };
  assert.equal((await mark(due, row, 'mark-paid', payment, 'testops')).status, 409);
  assert.equal(responseBody(await mark(due, row, 'mark-paid', { ...payment, simulated: true }, 'testops')).payout.status, 'paid');
  assert.equal((await history(due))[0].simulated, true);
  assert.equal((await due('testops', 'GET', '/files/test_receipt')).status, 200);
});

test('the shared lifecycle prepares due shop and rider runs without an Operations request', { skip }, async t => {
  const { db, at } = await setup(t);
  const early = await at(before);
  responseBody(await deliver(early));
  const due = await parityApiForTest(t, false, Date.parse(cutoff));
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await db.query('SELECT count(*) AS count FROM rider_payout_runs')).rows[0].count === 2) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await db.query('SELECT count(*) AS count FROM rider_payout_runs WHERE cutoff_at=$1', [cutoff])).rows[0].count, 2);
  assert.equal((await db.query("SELECT count(*) AS count FROM shop_money_events WHERE kind='settlement_run'")).rows[0].count, 1);
  const [row] = await list(due);
  assert.equal(row.status, 'pending');
  assert.equal(row.amountMinor, 850);
});
