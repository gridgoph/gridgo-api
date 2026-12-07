import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, loadStore, saveStore } from '../src/postgres-store.js';
import { setupOrders, instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT } from './fixtures/reschedule.js';
import { createHash } from 'node:crypto';

// GET /me/production-lapses reads the shop's own lapses and their orders,
// instead of the complete store, with the same answer.
const skip = !process.env.DATABASE_URL;
const at = Date.parse(AT);
const ago = hours => new Date(at - hours * 3600000).toISOString();
const PATH = '/me/production-lapses';

async function setupLapses(database) {
  await setupOrders(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const lapse = (id, orderId, supplierId, detected, extra = {}) => store.productionLapses.push({ id, orderId, supplierId,
      tier: 'severe', deadlineAt: ago(detected + 30), detectedAt: ago(detected), rateBps: 500, deductionMinor: 0,
      remainingBalanceMinor: 10000, policy: { warningsOnly: false, deductionsEnabled: true }, ...extra });
    // Same detectedAt on two lapses: the stable sort keeps their stored order.
    lapse('z_tie', 'a_active', 'supplier', 5);
    lapse('a_tie', 'm_offer', 'supplier', 5, { tier: 'minor' });
    lapse('history', 'z_history', 'supplier', 50);
    lapse('closed', 'held_offer', 'supplier', 70, { closedAt: ago(60), policy: { warningsOnly: true, deductionsEnabled: false } });
    lapse('exempt', 'pickup_offer', 'supplier', 80);
    lapse('other_shop', 'unrelated', 'replacement', 6);
    lapse('dual_lapse', 'dual_order', 'dual', 7);
    store.orders.find(order => order.id === 'm_offer').express = true;
    store.orders.find(order => order.id === 'pickup_offer').productionTimeCorrection = { penaltyExempt: true };
    // A same-day line makes a scheduling warning only (schedulingWarningOnly).
    Object.assign(store.orderLineItems.find(line => line.orderId === 'held_offer'),
      { turnaroundMinutesSnapshot: 120, turnaroundDaysSnapshot: null, productionDayMinutesSnapshot: 600 });
    store.users.push({ id: 'teammate', role: 'supplier', email: 'teammate@example.invalid', name: 'Team Mate',
      clerkUserId: 'clerk_teammate', verificationStatus: 'approved', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'teammate', role: 'supplier', createdAt: AT });
    store.shopMemberships.push({ shopId: 'supplier', userId: 'teammate', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
    // Not plain callers: a shop whose own owner row was removed, and a home printshop.
    const own = store.shopMemberships.find(row => row.shopId === 'replacement' && row.userId === 'replacement');
    if (own) own.status = 'removed';
    else store.shopMemberships.push({ shopId: 'replacement', userId: 'replacement', role: 'owner', status: 'removed', createdAt: AT, updatedAt: AT });
    store.supplierProfiles = store.supplierProfiles.filter(row => row.userId !== 'dual');
    store.supplierProfiles.push({ userId: 'dual', shopName: 'Fixture private shop', contactName: 'Fixture private contact',
      shop: { lat: 7.1, lng: 125.6, label: 'Fixture private address' },
      homePrinter: { barangay: 'Fixture district', street: 'Fixture street', starterApprovedAt: AT }, updatedAt: AT });
    await saveStore(database, store);
  });
  // An in-place update moves a tied lapse's row version later in the heap,
  // while its index entry keeps the old position. The complete read returns
  // rows in heap order; the scoped read must keep that order for the tie.
  await database.query(`UPDATE production_lapses SET data = data || '{}'::jsonb WHERE id = 'z_tie'`);
}

const CALLERS = [null, 'missing', 'client', 'other', 'supplier', 'replacement', 'rider', 'ops', 'admin',
  'test_ops', 'review_supplier', 'dual', 'suspended', 'staff', 'teammate'];
const HEADERS = [{}, { 'x-gridgo-role': 'supplier' }, { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' }, { 'x-gridgo-role': 'client' }];

test('the shop lapse list is a targeted read of the caller\'s own lapses', { skip }, async t => {
  assert.equal(isHotReadPath(PATH), true);
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupLapses(database);
  const { db, queries } = instrument(database);
  const store = await loadHotReadStore(db, 'clerk_supplier', PATH, { at: AT });
  assert.ok(!queries.some(q => /\bFROM (notifications|audit_log|location_pings|notification_push_outbox)\b/.test(q.sql)));
  assert.deepEqual(store.productionLapses.map(row => row.id).sort(), ['a_tie', 'closed', 'exempt', 'history', 'z_tie']);
  assert.deepEqual(store.orders.map(row => row.id).sort(), ['a_active', 'held_offer', 'm_offer', 'pickup_offer', 'z_history']);
  await assert.rejects(database.transaction(() => saveStore(database, store)), /read-only/);
});

// The immutable performance launch row is set by migration. A clock pinned
// before it and one after it cover both lapse status policies.
// Both clocks are pinned: the fixture time and a day after the persisted launch.
for (const when of ['before launch', 'after launch']) {
  test(`shop lapse HTTP bytes equal the complete-store route (${when})`, { skip }, async t => {
    const database = createDatabase(process.env); t.after(() => database.close());
    await setupLapses(database);
    const launch = (await database.query('SELECT launched_at FROM supplier_performance_launch')).rows[0]?.launched_at;
    const clock = when === 'before launch' ? at : Date.parse(launch) + 86400000;
    assert.ok(launch && (when === 'before launch') === (clock < Date.parse(launch)), `launch ${launch}`);
    const old = await parityApiForTest(t, true, clock, { stableFixture: true });
    const scoped = await parityApiForTest(t, false, clock, { stableFixture: true,
      planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
    let count = 0, lists = 0;
    for (const who of CALLERS) for (const headers of HEADERS) for (const query of ['', '?limit=1', '?cursor=bad']) {
      const expected = await old(who, 'GET', PATH + query, null, { raw: true, headers });
      const actual = await scoped(who, 'GET', PATH + query, null, { raw: true, headers });
      const label = `${who} ${JSON.stringify(headers)} ${query}`;
      assert.equal(actual.status, expected.status, label);
      assert.equal(actual.body, expected.body, label);
      if (expected.status === 200 && JSON.parse(expected.body).lapses.length) lists++;
      count++;
    }
    assert.ok(lists >= 4, `${lists} non-empty lists compared`);
    t.diagnostic(`${count} exact HTTP comparisons, ${lists} non-empty`);
  });
}

test('the shop lapse list answers without the complete store', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupLapses(database);
  // A cash order among the lapses: its wallets are not part of this answer.
  await database.query(`UPDATE orders SET data = data || '{"cash": true}'::jsonb WHERE id = 'a_active'`);
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true, rejectFullLoad: true });
  const response = await scoped('supplier', 'GET', PATH, null, { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.lapses.map(row => row.id), ['a_tie', 'z_tie', 'history', 'closed', 'exempt'], 'the tie in heap order');
});

// The server's team/device preflight ran before this snapshot. Each change made
// in that gap is seen by the snapshot itself, which then reads the complete
// graph, as the original route did.
test('the lapse read rechecks the caller inside its snapshot', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupLapses(database);
  const complete = (await loadStore(database)).orders.length;
  const read = (options = {}) => loadHotReadStore(database, 'clerk_supplier', PATH, { at: AT, ...options });
  assert.equal((await read()).orders.length, 5, 'the plain owner reads the scoped graph');
  const own = `shop_id = 'supplier' AND user_id = 'supplier'`;
  if (!(await database.query(`SELECT 1 FROM shop_memberships WHERE ${own}`)).rowCount) {
    await database.query(`INSERT INTO shop_memberships(shop_id, user_id, role, status, created_at, updated_at) VALUES ('supplier', 'supplier', 'owner', 'active', $1, $1)`, [AT]);
  }
  assert.equal((await read()).orders.length, 5, 'with its active owner row');
  const hash = createHash('sha256').update('session_gap').digest('hex');
  for (const [label, change, undo, options] of [
    ['owner row demoted', `UPDATE shop_memberships SET role = 'staff' WHERE ${own}`, `UPDATE shop_memberships SET role = 'owner' WHERE ${own}`],
    ['owner row removed', `UPDATE shop_memberships SET status = 'removed' WHERE ${own}`, `UPDATE shop_memberships SET status = 'active' WHERE ${own}`],
    ['joined another shop', `INSERT INTO shop_memberships(shop_id, user_id, role, status, created_at, updated_at) VALUES ('replacement', 'supplier', 'staff', 'active', now(), now())`,
      `DELETE FROM shop_memberships WHERE shop_id = 'replacement' AND user_id = 'supplier'`],
    ['device bound', `INSERT INTO shop_worker_sessions(shop_id, user_id, session_hash, failed_attempts, expires_at, updated_at) VALUES ('supplier', 'supplier', '${hash}', 0, now(), now())`,
      'DELETE FROM shop_worker_sessions', { sessionHash: hash }],
    ['review data', `UPDATE users SET review_data = true WHERE id = 'supplier'`, `UPDATE users SET review_data = false WHERE id = 'supplier'`],
    ['acting as a client', null, null, { role: 'client' }],
    ['another shop selected', null, null, { shopId: 'replacement' }],
  ]) {
    if (change) await database.query(change);
    try {
      assert.equal((await read(options)).orders.length, complete, label);
    } finally {
      if (undo) await database.query(undo);
    }
  }
  assert.equal((await read()).orders.length, 5, 'plain again');
});
