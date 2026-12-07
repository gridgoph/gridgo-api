import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, loadStore, saveStore } from '../src/postgres-store.js';
import { setupOrders, instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT } from './fixtures/reschedule.js';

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
    await saveStore(database, store);
  });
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
for (const [when, clock] of [['before launch', at], ['after launch', Date.now() + 86400000]]) {
  test(`shop lapse HTTP bytes equal the complete-store route (${when})`, { skip }, async t => {
    const database = createDatabase(process.env); t.after(() => database.close());
    await setupLapses(database);
    const launch = (await database.query('SELECT launched_at FROM supplier_performance_launch')).rows[0]?.launched_at;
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
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true, rejectFullLoad: true });
  const response = await scoped('supplier', 'GET', PATH, null, { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.lapses.map(row => row.id), ['z_tie', 'a_tie', 'history', 'closed', 'exempt']);
});
