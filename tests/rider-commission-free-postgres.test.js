import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, id } from './fixtures/reschedule.js';
import { parityApiForTest, readParityEnv } from './fixtures/read-parity.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import { readCommissionFree, commissionReminderDue, queueCommissionReminders } from '../src/rider-commission-free.js';
import { enqueueNotificationPushes } from '../src/push-outbox.js';
import { up as commissionMigration } from '../migrations/1795812000000_rider_commission_free.js';

const FIRST = '2026-11-27T01:00:00.000Z';
const skip = !process.env.DATABASE_URL;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

async function setup(t, enabled = true, fulfillmentMode = 'delivery') {
  const db = createDatabase(process.env); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories RESTART IDENTITY CASCADE');
  const s = fixture(); s.settings.riderCommissionFreeEnabled = enabled; s.settings.riderCommissionBps = 8700;
  s.approvalCases.push({ id: 'rider_case', userId: 'rider', kind: 'rider', status: 'approved',
    version: 1, applicationRevision: 1, createdAt: FIRST, updatedAt: FIRST, riderReview: { status: 'approved' } });
  await addDelivery(db, s, 'order', 8500, fulfillmentMode);
  return { db, api: await parityApiForTest(t, false, Date.parse(FIRST)) };
}
async function addDelivery(db, store, name, riderCommissionBps = 8500, fulfillmentMode = 'delivery') {
  const fresh = fixture();
  const o = { ...fresh.orders[0], id: name, riderCommissionBps, fulfillmentMode, state: 'out_for_delivery', riderId: 'rider', riderAssignedAt: FIRST,
    riderProgress: { riderId: 'rider', assignedAt: FIRST, events: { arrived: FIRST } } };
  store.orders = [...store.orders.filter(r => r.id !== name), o];
  store.orderJobs = [...store.orderJobs.filter(r => r.orderId !== name), { ...fresh.orderJobs[0], id: `job_${name}`, orderId: name,
    riderCommissionBps, fulfillmentMode, riderId: 'rider', state: 'out_for_delivery' }];
  store.orderLineItems = [...store.orderLineItems.filter(r => r.orderId !== name), { ...fresh.orderLineItems[0], id: `line_${name}`, orderId: name, jobId: `job_${name}` }];
  if (fulfillmentMode === 'pickup') {
    // Legacy hub-collection orders predate checkout jobs; the rider still
    // completes a transport leg before the client collects at the counter.
    store.orderJobs = store.orderJobs.filter(r => r.orderId !== name);
    store.orderLineItems.find(r => r.orderId === name).jobId = null;
  }
  store.files.push({ fileId: `drop_${name}`, purpose: 'delivery_photo', ownerId: 'rider', state: 'ready',
    objectKey: `private/drop_${name}`, originalFilename: 'delivery.png', declaredContentType: 'image/png',
    detectedContentType: 'image/png', size: 100, createdAt: FIRST, references: [{ type: 'order', id: name, field: 'deliveryPhotoFileIds' }] });
  await db.transaction(() => saveStore(db, store));
}
const deliver = (api, name = 'order', extra = {}) => api('rider', 'POST', `/dispatch/${name}/delivery`,
  { evidenceType: 'photo', evidenceFileId: `drop_${name}`, ...extra });

test('signed-out commission-free read exposes only the current switch and follows Super Admin changes', { skip }, async t => {
  const { db, api } = await setup(t, false);
  const read = async enabled => {
    const response = await api(null, 'GET', '/rider-commission-free?includeSettings=true');
    assert.deepEqual(ok(response), { riderCommissionFreeEnabled: enabled });
    assert.equal(response.headers.get('cache-control'), 'no-store');
  };
  await read(false);
  for (const enabled of [true, false]) {
    const settings = ok(await api('admin', 'GET', '/settings'));
    const body = { expectedVersion: settings.version, reason: 'Incentive release test', riderCommissionFreeEnabled: enabled };
    assert.equal((await api(null, 'PATCH', '/settings', body)).status, 401);
    assert.equal((await api('ops', 'PATCH', '/settings', body)).status, 403);
    ok(await api('admin', 'PATCH', '/settings', body));
    await read(enabled);
  }
  for (const path of ['/settings', '/me/rider-commission-free', '/ops/riders/rider/commission-free']) {
    assert.equal((await api(null, 'GET', path)).status, 401);
  }
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    assert.equal((await api(null, method, '/rider-commission-free', { riderCommissionFreeEnabled: true })).status, 401);
  }
  await read(false);
  assert.equal((await db.query('SELECT count(*)::int n FROM rider_commission_periods')).rows[0].n, 0);
});

test('public commission-free read uses release defaults for missing settings and never seeds them', { skip }, async t => {
  const { db } = await setup(t, false);
  const { rows: [row] } = await db.query("SELECT version, settings-'riderCommissionFreeEnabled' AS settings FROM platform_settings WHERE singleton");
  for (const [NODE_ENV, enabled] of [['production', false], ['', false], ['development', true], ['test', true]]) {
    await db.transaction(() => db.query(`INSERT INTO platform_settings(singleton,version,settings) VALUES(true,$1,$2)
      ON CONFLICT(singleton) DO UPDATE SET settings=EXCLUDED.settings`, [row.version, row.settings]));
    const api = await apiForTest(t, { ...readParityEnv(false, Date.parse(FIRST), { stableFixture: true }), NODE_ENV,
      CORS_ALLOWED_ORIGINS: 'https://app.example.invalid', MINIO_PUBLIC_URL: 'https://storage.example.invalid' }, { startupWork: false });
    assert.deepEqual(ok(await api(null, 'GET', '/rider-commission-free')), { riderCommissionFreeEnabled: enabled });
    await db.transaction(() => db.query('DELETE FROM platform_settings'));
    assert.deepEqual(ok(await api(null, 'GET', '/rider-commission-free')), { riderCommissionFreeEnabled: enabled });
    assert.equal((await db.query('SELECT count(*)::int n FROM platform_settings')).rows[0].n, 0);
  }
});

test('approved rider starts only on successful delivery; order/job snapshots and role-safe reads persist', { skip }, async t => {
  const { db, api } = await setup(t);
  const before = ok(await api('rider', 'GET', '/me/rider-commission-free')).commissionFree;
  assert.equal(before.state, 'before_first_delivery');
  assert.equal((await db.query('SELECT count(*)::int n FROM rider_commission_periods')).rows[0].n, 0);
  assert.equal((await deliver(api, 'order', { evidenceFileId: 'missing' })).status, 400);
  assert.equal((await db.query('SELECT count(*)::int n FROM rider_commission_periods')).rows[0].n, 0);
  const completed = ok(await deliver(api)).order;
  assert.equal(completed.riderCommissionBps, 10000); assert.equal(completed.riderPayoutMinor, 1000);
  assert.equal(completed.platformDeliveryShareMinor, 0);
  const store = await loadStore(db);
  assert.equal(store.orders[0].riderCommissionFree.previousRateBps, 8500);
  assert.equal(store.orderJobs[0].riderCommissionBps, 10000);
  const active = ok(await api('rider', 'GET', '/me/rider-wallet')).wallet.commissionFree;
  assert.equal(active.state, 'active'); assert.equal(active.day, 1);
  assert.equal(active.commissionFreeEndDate, '2026-12-04T15:59:59.999Z');
  const rows = ok(await api('rider', 'GET', '/me/rider-wallet')).deliveries;
  assert.equal(rows[0].gridgoDeliveryShareMinor, 0); assert.equal(rows[0].serviceFeeCustodyMinor, 0);
  for (const actor of ['ops', 'admin']) assert.deepEqual(ok(await api(actor, 'GET', '/ops/riders/rider/commission-free')).commissionFree, active);
  for (const actor of ['client', 'supplier']) {
    assert.equal((await api(actor, 'GET', '/ops/riders/rider/commission-free')).status, 403);
    const order = ok(await api(actor, 'GET', '/orders/order')).order;
    assert.equal(order.riderCommissionFree, undefined); assert.equal(order.riderCommissionBps, undefined);
  }
  assert.equal((await api('rider', 'POST', '/me/rider-commission-free', { commissionFreeEndDate: '2030-01-01' })).status, 404);
  assert.equal((await api('ops', 'PATCH', '/ops/riders/rider/commission-free', { commissionFreeEndDate: '2030-01-01' })).status, 404);
  assert.equal((await deliver(api)).status, 409);
  assert.equal((await db.query('SELECT count(*)::int n FROM rider_commission_periods')).rows[0].n, 1);
  assert.ok(store.notifications.some(n => n.userId === 'admin' && n.type === 'rider_commission_free_started'));
});

test('last Manila millisecond qualifies, midnight restores configured checkout rate, and past earnings stay fixed', { skip }, async t => {
  const { db, api } = await setup(t);
  ok(await deliver(api));
  await addDelivery(db, await loadStore(db), 'last');
  const last = await parityApiForTest(t, false, Date.parse('2026-12-04T15:59:59.999Z'));
  assert.equal(ok(await deliver(last, 'last')).order.riderCommissionBps, 10000);
  const s = await loadStore(db);
  await addDelivery(db, s, 'ended', 8700);
  const ended = await parityApiForTest(t, false, Date.parse('2026-12-04T16:00:00.000Z'));
  const delivered = ok(await deliver(ended, 'ended')).order;
  assert.equal(delivered.riderCommissionBps, 8700); assert.equal(delivered.riderPayoutMinor, 870);
  assert.equal(ok(await ended('rider', 'GET', '/me/rider-commission-free')).commissionFree.state, 'ended');
  assert.equal(ok(await ended('rider', 'GET', '/orders/order')).order.riderPayoutMinor, 1000);
  assert.equal((await db.query('SELECT count(*)::int n FROM rider_commission_periods')).rows[0].n, 1);
});

test('one immutable period survives rider-profile and role replacement and follows the Clerk person', { skip }, async t => {
  const { db, api } = await setup(t); ok(await deliver(api));
  const initial = await readCommissionFree(db, { clerkUserId: 'clerk_rider' }, {}, FIRST);
  await db.transaction(async () => {
    await db.query("DELETE FROM rider_profiles WHERE user_id='rider'");
    await db.query("DELETE FROM user_role_memberships WHERE user_id='rider' AND role='rider'");
    await db.query("INSERT INTO user_role_memberships(user_id,role,created_at) VALUES('rider','rider',$1)", [FIRST]);
  });
  assert.deepEqual(await readCommissionFree(db, { id: 'different_profile_id', clerkUserId: 'clerk_rider' }, {}, FIRST), initial);
  for (const sql of ["UPDATE rider_commission_periods SET end_at=end_at+interval '1 day'", 'DELETE FROM rider_commission_periods', 'TRUNCATE rider_commission_periods']) {
    await assert.rejects(db.transaction(() => db.query(sql)), { code: '23514' });
  }
  await assert.rejects(db.transaction(() => db.query("UPDATE orders SET rider_commission_bps=8500 WHERE id='order'")), { code: '23514' });
  await assert.rejects(db.transaction(() => db.query("UPDATE orders SET data=jsonb_set(data,'{riderCommissionFree,completedAt}','\"2026-12-03T00:00:00Z\"') WHERE id='order'")), { code: '23514' });
});

test('production gate prevents benefits without moving the first-delivery dates; setting authorization and validation', { skip }, async t => {
  const { db, api } = await setup(t, false);
  assert.equal(ok(await deliver(api)).order.riderCommissionBps, 8500);
  const period = ok(await api('admin', 'GET', '/ops/riders/rider/commission-free')).commissionFree;
  assert.equal(period.enabled, false); assert.equal(period.commissionFreeStartDate, '2026-11-27');
  const settings = ok(await api('admin', 'GET', '/settings'));
  const body = { expectedVersion: settings.version, reason: 'Incentive release test', riderCommissionFreeEnabled: true };
  assert.equal((await api('ops', 'PATCH', '/settings', body)).status, 403);
  assert.equal((await api('admin', 'PATCH', '/settings', { ...body, riderCommissionFreeEnabled: 1 })).status, 400);
  ok(await api('admin', 'PATCH', '/settings', body));
  assert.equal(ok(await api('rider', 'GET', '/me/rider-commission-free')).commissionFree.commissionFreeStartDate, period.commissionFreeStartDate);
  assert.equal(ok(await api('rider', 'GET', '/orders/order')).order.riderCommissionBps, 8500);
});

test('day-before reminder queues once with durable staff inbox rows and rolls back atomically', { skip }, async t => {
  const { db, api } = await setup(t); ok(await deliver(api));
  assert.equal(await commissionReminderDue(db, '2026-12-02T15:59:59.999Z'), false);
  const at = '2026-12-02T16:00:00.000Z';
  assert.equal(await commissionReminderDue(db, at), true);
  const sweep = () => db.transaction(async () => {
    const store = await loadStore(db);
    store.deviceTokens.push({ id: 'rider-device', userId: 'rider', token: 'rider-commission-test-token', platform: 'android', appRole: 'rider', createdAt: at, updatedAt: at });
    if (await queueCommissionReminders(db, store, { at, id })) {
      await saveStore(db, store);
      await enqueueNotificationPushes(db, store, store.notifications.filter(n => n.type === 'rider_commission_free_ending'));
    }
  });
  await assert.rejects(db.transaction(async () => {
    const store = await loadStore(db); await queueCommissionReminders(db, store, { at, id }); throw new Error('rollback');
  }), /rollback/);
  assert.equal(await commissionReminderDue(db, at), true);
  await Promise.all([sweep(), sweep()]);
  assert.equal(await commissionReminderDue(db, at), false);
  const store = await loadStore(db);
  for (const actor of ['rider', 'ops', 'admin']) assert.equal(store.notifications.filter(n => n.userId === actor
    && n.type === (actor === 'rider' ? 'rider_commission_free_ending' : 'ops_rider_commission_free_ending')).length, 1);
  assert.equal((await db.query("SELECT count(*)::int n FROM notification_push_outbox o JOIN notifications n ON n.id=o.notification_id WHERE n.type='rider_commission_free_ending' AND o.user_id='rider'")).rows[0].n, 1);
});

test('the migration backfills the first historical delivery without changing historical money', { skip }, async t => {
  const { db } = await setup(t, true, 'pickup');
  await db.transaction(async () => {
    await db.query(`UPDATE orders SET data=jsonb_set(data,'{deliveryEvidence}',
      '{"riderId":"rider","recordedAt":"2026-11-01T16:00:00Z"}'::jsonb) WHERE id='order'`);
    let sql; commissionMigration({ sql: value => { sql = value; } });
    const start = sql.indexOf('INSERT INTO rider_commission_periods');
    const end = sql.indexOf('GROUP BY u.clerk_user_id;', start) + 'GROUP BY u.clerk_user_id;'.length;
    await db.query(sql.slice(start, end));
  });
  const period = await readCommissionFree(db, { clerkUserId: 'clerk_rider' }, { riderCommissionFreeEnabled: true }, FIRST);
  assert.equal(period.commissionFreeStartDate, '2026-11-02'); assert.equal(period.state, 'ended');
  assert.equal((await db.query("SELECT rider_commission_bps FROM orders WHERE id='order'")).rows[0].rider_commission_bps, 8500);
});

test('the completed trip to the hub starts the period before client collection', { skip }, async t => {
  const { db, api } = await setup(t, true, 'pickup');
  const order = ok(await deliver(api)).order;
  assert.equal(order.state, 'awaiting_collection'); assert.equal(order.riderCommissionBps, 10000);
  assert.equal(ok(await api('rider', 'GET', '/me/rider-commission-free')).commissionFree.state, 'active');
  assert.equal((await db.query('SELECT count(*)::int n FROM rider_commission_periods')).rows[0].n, 1);
});

test('historical counter collection after a no-show does not consume a rider period', { skip }, async t => {
  const { db } = await setup(t);
  await db.transaction(async () => {
    await db.query(`UPDATE orders SET data=data || $1::jsonb WHERE id='order'`, [JSON.stringify({
      cashProgress: { noShowApprovedAt: FIRST }, timeline: [{ state: 'delivered', at: FIRST, by: 'ops' }],
    })]);
    let sql; commissionMigration({ sql: value => { sql = value; } });
    const start = sql.indexOf('INSERT INTO rider_commission_periods');
    const end = sql.indexOf('GROUP BY u.clerk_user_id;', start) + 'GROUP BY u.clerk_user_id;'.length;
    await db.query(sql.slice(start, end));
  });
  assert.equal((await db.query('SELECT count(*)::int n FROM rider_commission_periods')).rows[0].n, 0);
});
