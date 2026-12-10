import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, loadStore, saveStore } from '../src/postgres-store.js';
import { setupOrders, instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT, fixture } from './fixtures/reschedule.js';
import { teamStats } from '../src/shop-team-stats.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { createPayoutMilestones } from '../src/operational-model.js';
import { testOperationsView } from '../src/test-operations.js';
import { routeApprovalProof } from '../src/approval-proof.js';

const resourcePaths = [
  '/orders/a_active/reschedule-request', '/orders/a_active/change-requests',
  '/orders/a_active/change-requests/change', '/orders/a_active/delivery-pin',
  '/orders/a_active/approval-proof', '/orders/a_active/approval-proof/download', '/orders/a_active/share',
];
const teamPaths = ['/me/shop-memberships', '/me/shop-team', '/me/shop-team/stats', '/me/shop-team/settings', '/me/shop-team/working', '/me/shop-team/invites', '/me/shop-team/members',
  '/ops/shops/supplier/team'];
const skip = !process.env.DATABASE_URL;

test('order subresources and team reads use targeted dispatch without admitting write-capable call reads', () => {
  for (const path of [...resourcePaths, ...teamPaths]) assert.equal(isHotReadPath(path), true, path);
  for (const path of ['/orders/a_active/calls', '/orders/a_active/share/prepare',
    '/orders/a_active/reschedule-request/answer', '/me/shop-team/pin-staff',
    '/orders/a_active/eligible-suppliers']) assert.equal(isHotReadPath(path), false, path);
});

test('a personal client with a shop membership keeps scoped Browse, Orders, and file reads', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupOrders(db);
  await db.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
    VALUES('supplier','client','staff','active',$1,$1)`, [AT]);
  const baseline = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const path of ['/orders', '/orders/a_active', '/orders/a_active/refund-requests', '/orders/a_active/survey',
    '/orders/review/refund-requests', '/orders/review/survey', '/taxonomy', '/catalog/shops', '/files/art_a_active']) {
    const before = await baseline('client', 'GET', path);
    const after = await scoped('client', 'GET', path);
    assert.equal(after.status, before.status, path);
    assert.deepEqual(after.body, before.body, path);
  }
});

test('subresource and team graphs reject saves and avoid unrelated history', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupOrders(database);
  for (const path of [...resourcePaths, ...teamPaths]) {
    const { db, queries } = instrument(database);
    const store = await loadHotReadStore(db, 'clerk_supplier', path, { at: '2026-10-05T00:00:00.000Z' });
    assert.ok(!queries.some(q => /\bFROM (notifications|audit_log|location_pings|notification_push_outbox)\b/.test(q.sql)), path);
    assert.ok(queries.every(q => /\bWHERE\b/.test(q.sql)), path);
    await assert.rejects(database.transaction(() => saveStore(database, store)), /read-only/);
  }
});

async function setupResources(database) {
  const store = await setupOrders(database);
  const order = store.orders.find(row => row.id === 'a_active');
  order.rescheduleRequest = { id: 'reschedule', supplierId: 'replacement', status: 'declined',
    originalReadyBy: order.readyBy, proposedReadyBy: order.readyBy, requestedAt: AT, reason: 'Fixture' };
  order.deliveryPin = { status: 'confirmed', point: order.dropoff, confirmedAt: AT };
  order.approvalProofs = [{ id: 'proof', phase: 'checkout', status: 'approved', method: 'one_tap', at: AT,
    account: { id: 'client' }, device: { id: 'fixture' }, snapshot: { orderId: order.id }, snapshotSha256: 'fixture' }];
  store.testerInviteCodes.push({ clientId: 'client', code: 'FIXTURE', createdAt: AT });
  for (const [shopId, userId, status] of [['supplier', 'staff', 'active'], ['supplier', 'dual', 'pending'],
    ['supplier', 'other', 'removed'], ['replacement', 'staff', 'active']]) {
    store.shopMemberships.push({ shopId, userId, role: 'staff', status, createdAt: AT, updatedAt: AT });
  }
  store.shopTeamSettings.push({ shopId: 'supplier', jobsHandledBy: 'me_and_staff', showRankingToStaff: false, updatedAt: AT });
  store.shopTeamMemberSettings.push({ shopId: 'supplier', userId: 'staff', manager: true, jobAlerts: false });
  await database.transaction(() => saveStore(database, store));
}

test('subresource and team HTTP status and bytes equal the full path across roles and absent orders', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupResources(database);
  const baseline = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const targeted = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true,
    planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
  let compared = 0;
  const compare = async (who, path, headers = {}) => {
    const opts = { raw: true, headers };
    const old = await baseline(who, 'GET', path, null, opts);
    const current = await targeted(who, 'GET', path, null, opts);
    assert.equal(current.status, old.status, `${who} ${path} ${JSON.stringify(headers)}`);
    assert.equal(current.body, old.body, `${who} ${path} ${JSON.stringify(headers)}`);
    compared++;
  };
  for (const who of [null, 'missing', 'client', 'supplier', 'replacement', 'rider', 'ops', 'admin',
    'test_ops', 'review_client', 'dual', 'staff', 'suspended']) {
    for (const path of resourcePaths) for (const orderId of ['a_active', 'review', 'missing', 'multi', 'unreleased', 'unrelated', 'held_offer']) {
      await compare(who, path.replace('a_active', orderId));
    }
    for (const path of teamPaths) await compare(who, path);
  }
  for (const role of ['client', 'supplier', 'ops_admin', 'invalid']) {
    for (const path of [...resourcePaths, ...teamPaths]) await compare('dual', path, { 'x-gridgo-role': role });
  }
  for (const shopId of ['supplier', 'replacement', 'missing']) for (const path of teamPaths) {
    await compare('staff', path, { 'x-gridgo-shop-id': shopId });
  }
  assert.ok(compared > 400);
});

test('team read graphs retain shared-device binding, locks, expiry and role isolation', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupResources(database);
  const store = await loadStore(database), hash = text => createHash('sha256').update(text).digest('hex');
  store.shopMemberships.push({ shopId: 'supplier', userId: 'ops', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  store.shopPinStaff.push({ id: 'pin_staff', shopId: 'supplier', name: 'Fixture', role: 'staff', status: 'active',
    pinHash: 'fixture', pinVersion: 1, failedAttempts: 0, jobAlerts: true, createdAt: AT, updatedAt: AT });
  store.shopWorkerSessions.push({ shopId: 'supplier', userId: 'ops', sessionHash: hash('session_ops'),
    pinStaffId: 'pin_staff', pinVersion: 1, tokenHash: hash('fixture-worker'), expiresAt: '2026-10-05T00:30:00.000Z',
    failedAttempts: 0, updatedAt: AT });
  await database.transaction(() => saveStore(database, store));
  const baseline = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const targeted = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  const compare = async (headers, status) => {
    for (const path of ['/me/shop-team/settings', '/me/shop-team/working', '/me/shop-memberships']) {
      const old = await baseline('ops', 'GET', path, null, { headers, raw: true });
      const current = await targeted('ops', 'GET', path, null, { headers, raw: true });
      assert.equal(current.status, old.status, path);
      assert.equal(current.body, old.body, path);
      if (path === '/me/shop-team/settings') assert.equal(current.status, status);
    }
  };
  await compare({ 'x-gridgo-worker-token': 'fixture-worker' }, 200);
  await compare({}, 403);
  await compare({ 'x-gridgo-worker-token': 'wrong' }, 403);
  await compare({ 'x-gridgo-worker-token': 'fixture-worker', 'x-gridgo-role': 'ops_admin' }, 403);
  await compare({ 'x-gridgo-worker-token': 'fixture-worker', 'x-gridgo-shop-id': 'replacement' }, 403);
  await database.query('UPDATE shop_worker_sessions SET expires_at=$1', [AT]);
  await compare({ 'x-gridgo-worker-token': 'fixture-worker' }, 403);
  await database.query("UPDATE shop_pin_staff SET status='removed'");
  await compare({ 'x-gridgo-worker-token': 'fixture-worker' }, 403);
});

test('converted HTTP paths answer with a forbidden whole-store loader, including shared team devices', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupResources(database);
  const api = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const path of resourcePaths.filter(path => !path.endsWith('/download'))) {
    const result = await api('client', 'GET', path);
    assert.equal(result.status, path.endsWith('/delivery-pin') ? 409 : 200, path + JSON.stringify(result.body));
  }
  for (const path of teamPaths.filter(path => path !== '/ops/shops/supplier/team')) {
    const result = await api('staff', 'GET', path, null, { headers: { 'x-gridgo-shop-id': 'supplier' } });
    assert.equal(result.status, 200, path);
  }
  assert.equal((await api('ops', 'GET', '/ops/shops/supplier/team')).status, 200);
});

test('history growth leaves subresource and team read budgets and decoded facts flat', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupResources(database);
  const sample = async () => {
    const result = [];
    for (const path of [...resourcePaths, ...teamPaths]) {
      const { db, queries } = instrument(database);
      const store = await loadHotReadStore(db, 'clerk_supplier', path, { at: AT });
      result.push({ path, store, budget: queries.map(({ sql, rows }) => ({ sql, rows })) });
    }
    return result;
  };
  const before = await sample();
  await database.query(`INSERT INTO notifications(id,user_id,type,created_at,position,data)
    SELECT 'resource_notice_'||i,'ops','general',$1,i,'{}' FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO audit_log(id,at,action,position,data)
    SELECT 'resource_audit_'||i,$1,'fixture.history',i,'{}' FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
    SELECT 'resource_ping_'||i,'a_active','rider',7,125,$1,i FROM generate_series(1,2000) i`, [AT]);
  // Converted team reads must not hydrate unrelated action history.
  await database.query(`INSERT INTO order_actions(id,order_id,actor_user_id,actor_name,actor_role,action,at,shop_id)
    SELECT 'resource_action_'||i,'unrelated','replacement','Fixture','owner','order.accepted',$1,'replacement'
    FROM generate_series(1,2000) i`, [AT]);
  assert.deepEqual(await sample(), before);
});

test('team metrics preserve week boundaries, legacy actions and the first duplicate acceptance', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupResources(database);
  // The first acceptance is the earliest `at`, then the lower id. z_first is
  // earlier than a_duplicate although its id sorts later; c_tie is stored
  // before b_tie at an equal time. A wrong choice gives 35 or 22, not 3.
  for (const [id, orderId, shopId, seconds, at] of [
    ['z_first', 'a_active', 'supplier', 4, '2026-10-04T23:59:59.000Z'], ['a_duplicate', 'a_active', 'supplier', 100, AT],
    ['c_tie', 'held_offer', 'supplier', 60, AT], ['b_tie', 'held_offer', 'supplier', 3, AT],
    ['legacy', 'order', null, 2, AT], ['prior_week', 'm_offer', 'supplier', 1, '2026-10-04T15:59:59.999Z'],
    ['future', 'multi', 'supplier', 1, '2026-10-05T00:00:00.001Z'],
  ]) await database.query(`INSERT INTO order_actions(id,order_id,actor_user_id,actor_name,actor_role,action,at,shop_id,acceptance_milliseconds)
    VALUES($1,$2,'supplier','Fixture','owner','order.accepted',$3,$4,$5)`, [id, orderId, at, shopId, seconds * 1000]);
  assert.equal(isHotReadPath('/me/shop-team/stats'), true);
  assert.equal(isHotReadPath('/me/shop-team'), true);
  const api = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  const check = async () => {
    const before = teamStats(await loadStore(database), 'supplier', 'owner', AT);
    assert.equal(before.members.find(row => row.userId === 'supplier').averageAcceptSeconds, 3);
    const response = await api('supplier', 'GET', '/me/shop-team/stats');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, before);
  };
  // Read order must not decide. ANALYZE flips the read to a hash right anti
  // join that reverses rows per order; CLUSTER rewrites the heap in id order.
  await database.query('ANALYZE order_actions');
  await check();
  await database.query('CLUSTER order_actions USING order_actions_pkey');
  await database.query('ANALYZE order_actions');
  await check();
});

test('subresource reads keep identity and order facts in one repeatable-read snapshot', { skip }, async t => {
  const database = createDatabase(process.env), writer = createDatabase(process.env);
  t.after(() => database.close()); t.after(() => writer.close());
  await setupResources(database);
  let changed = false;
  const db = { ...database, query: async (sql, values) => {
    const result = await database.query(sql, values);
    if (!changed && /SELECT .* FROM orders WHERE id = \$1/.test(sql)) {
      changed = true;
      await writer.transaction(async () => {
        await writer.query("DELETE FROM user_role_memberships WHERE user_id='client'");
        await writer.query("UPDATE orders SET data=jsonb_set(data,'{deliveryPin,status}','\"changed\"') WHERE id='a_active'");
      });
    }
    return result;
  } };
  const snapshot = await loadHotReadStore(db, 'clerk_client', '/orders/a_active/delivery-pin', { at: AT });
  assert.equal(changed, true);
  assert.equal(snapshot.orders[0].deliveryPin.status, 'confirmed');
  assert.ok(snapshot.userRoleMemberships.some(row => row.userId === 'client' && row.role === 'client'));
  const fresh = await loadHotReadStore(database, 'clerk_client', '/orders/a_active/delivery-pin', { at: AT });
  assert.equal(fresh.orders[0].deliveryPin.status, 'changed');
  assert.ok(!fresh.userRoleMemberships.some(row => row.userId === 'client'));
});

test('cash-order subresources retain HTTP answers without reading unrelated rider wallets', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await resetDatabase(database, 'TRUNCATE users, platform_settings RESTART IDENTITY CASCADE');
  const store = fixture(), order = store.orders[0];
  Object.assign(order, { cash: { version: 1, limitMinor: 150000, noShowWaitSeconds: 600 },
    paymentPlan: 'cash_delivery', payoutPlanVersion: 3, riderCommissionBps: 8000, onlineDueMinor: 0,
    state: 'rider_assigned', riderId: 'rider', riderAssignedAt: AT, paymentStatus: 'cash_due' });
  order.payments.initial.method = 'cash'; order.payments.initial.status = 'not_submitted';
  order.payoutMilestones = createPayoutMilestones(order, { version: 3 });
  store.orderJobs[0].riderCommissionBps = 8000;
  await database.transaction(() => saveStore(database, store));
  const baseline = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const targeted = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const path of resourcePaths.map(path => path.replace('a_active', 'order'))) {
    for (const who of ['client', 'supplier', 'ops']) {
      const old = await baseline(who, 'GET', path, null, { raw: true });
      const current = await targeted(who, 'GET', path, null, { raw: true });
      assert.equal(current.status, old.status, `${who} ${path}`);
      assert.equal(current.body, old.body, `${who} ${path}`);
    }
  }
});

test('review-only approval reads retain reused file metadata through its other visible reference', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupResources(database);
  const fixtureStore = await loadStore(database);
  fixtureStore.supplierServices.push({ ...structuredClone(fixtureStore.supplierServices[0]), id: 'review_service', supplierId: 'review_supplier' });
  fixtureStore.catalogItems.push({ ...structuredClone(fixtureStore.catalogItems[0]), id: 'review_item',
    supplierId: 'review_supplier', supplierServiceId: 'review_service' });
  const references = [['order', 'review_offer'], ['user', 'review_client'],
    ['supplier_catalog_item', 'review_item']];
  fixtureStore.orders.find(row => row.id === 'review').proofFileIds = references.map(([type]) => `reused_review_${type}`);
  for (const [type, id] of references) fixtureStore.files.push({
    ...structuredClone(fixtureStore.files.find(row => row.fileId === 'art_a_active')),
    fileId: `reused_review_${type}`, objectKey: `private/reused_review_${type}`,
    references: [{ type, id, field: 'proof' }],
  });
  await database.transaction(() => saveStore(database, fixtureStore));
  const full = await loadStore(database);
  const scoped = await loadHotReadStore(database, 'clerk_test_ops', '/orders/review/approval-proof', { at: AT });
  const read = store => {
    const user = store.users.find(row => row.id === 'test_ops');
    return routeApprovalProof({ req: { method: 'GET' }, url: new URL('http://test/orders/review/approval-proof'),
      store: testOperationsView(store, user), user });
  };
  assert.deepEqual(await read(scoped), await read(full));
});

test('team reads retain home-printer masking for a member who owns a different home shop', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupResources(database);
  const store = await loadStore(database);
  store.supplierProfiles.push({ userId: 'dual', shopName: 'Fixture private shop', contactName: 'Fixture private contact',
    shop: { lat: 7.1, lng: 125.6, label: 'Fixture private address' },
    homePrinter: { barangay: 'Fixture district', street: 'Fixture street', starterApprovedAt: AT }, updatedAt: AT });
  await database.transaction(() => saveStore(database, store));
  const baseline = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const targeted = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  const path = '/me/shop-team/members';
  const old = await baseline('supplier', 'GET', path);
  const current = await targeted('supplier', 'GET', path);
  assert.equal(old.body.members.find(row => row.userId === 'dual').name, 'Fixture district');
  assert.equal(current.status, old.status);
  assert.deepEqual(current.body, old.body);
});
