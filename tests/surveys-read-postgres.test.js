import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, loadStore, saveStore } from '../src/postgres-store.js';
import { syncSurveys, submitSurvey } from '../src/surveys.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, id } from './fixtures/reschedule.js';
import { instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { createHash } from 'node:crypto';

// GET /me/surveys reads the client's own orders, surveys, tester facts and
// reward vouchers instead of the complete store, with the same answer.
const skip = !process.env.DATABASE_URL;
const PATH = '/me/surveys';
const answers = { fulfillmentStars: 2, fulfillmentTags: ['late'], easeStars: 4, easeTags: ['easy_checkout'], priceFeeling: 3,
  expectedPriceMinor: 10000, qualityStars: 5, recommendScore: 6, improvementNote: 'Fixture' };

async function setupSurveys(database) {
  await resetDatabase(database, 'TRUNCATE users, platform_settings, voucher_campaigns, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  // Pinned to the persisted survey launch, never the host clock (see #592).
  const launch = (await database.query('SELECT launched_at FROM survey_launch')).rows[0].launched_at;
  const store = fixture(), now = Date.parse(launch) + 20 * 86400000, at = new Date(now).toISOString();
  const ago = days => new Date(now - days * 86400000).toISOString();
  store.settings.foundingTesterLaunchAt = '2026-01-01T00:00:00.000Z';
  store.surveyLaunchedAt = launch;
  // 'other' joined before the tester launch (founding tester); 'client' after.
  store.users.find(user => user.id === 'other').createdAt = '2025-06-01T00:00:00.000Z';
  store.users.find(user => user.id === 'client').createdAt = '2026-03-01T00:00:00.000Z';
  store.users.push({ id: 'review_client', role: 'client', reviewData: true, email: 'review_client@example.invalid', name: 'Review Client',
    clerkUserId: 'clerk_review_client', accountType: 'individual', createdAt: '2025-06-01T00:00:00.000Z' });
  store.userRoleMemberships.push({ userId: 'review_client', role: 'client', createdAt: at });
  store.foundingTesters = [{ clientId: 'other', addedAt: ago(30) }];
  const base = store.orders[0];
  const order = (orderId, clientId, state, completedDaysAgo, extra = {}) => {
    const row = orderId === base.id ? base : structuredClone(base);
    Object.assign(row, { id: orderId, clientId, state, issueWindowOpenedAt: ago(completedDaysAgo),
      issueWindowExpiresAt: new Date(Date.parse(ago(completedDaysAgo)) + 86400000).toISOString(), ...extra });
    if (row !== base) {
      store.orders.push(row);
      store.orderLineItems.push({ ...structuredClone(store.orderLineItems[0]), id: `line_${orderId}`, orderId, jobId: `job_${orderId}` });
      store.orderJobs.push({ ...structuredClone(store.orderJobs[0]), id: `job_${orderId}`, orderId });
    }
  };
  order('order', 'client', 'issue_window_open', 0);
  order('submitted', 'client', 'completed', 2);
  order('dismissed', 'client', 'completed', 3);
  order('older', 'client', 'completed', 12);
  order('in_production', 'client', 'production', 0, { issueWindowOpenedAt: undefined, issueWindowExpiresAt: undefined });
  // The founding tester's orders come from a home printshop: the response
  // privacy masks its names, so that client reads the complete graph.
  order('tester_open', 'other', 'issue_window_open', 0, { supplierId: 'replacement' });
  order('tester_submitted', 'other', 'completed', 1, { supplierId: 'replacement' });
  Object.assign(store.supplierProfiles.find(row => row.userId === 'replacement'), { shopName: 'Fixture home shop',
    shop: { lat: 7.1, lng: 125.6, label: 'Fixture private address' },
    homePrinter: { barangay: 'Fixture district', street: 'Fixture street', starterApprovedAt: at } });
  await database.transaction(() => saveStore(database, store));
  await database.transaction(async () => {
    const full = await loadStore(database);
    syncSurveys(full, { id, at: ago(11) });
    syncSurveys(full, { id, at });
    for (const orderId of ['submitted', 'tester_submitted']) submitSurvey(full, full.orders.find(row => row.id === orderId), answers, { id, at });
    full.orderSurveys.find(row => row.orderId === 'dismissed').dismissedAt = at;
    await saveStore(database, full);
  });
  // An in-place update moves an order's row version later in the heap while
  // its index entry keeps the old position: the list keeps heap order.
  await database.query(`UPDATE orders SET data = data || '{}'::jsonb WHERE id = 'order'`);
  return now;
}

const CALLERS = [null, 'missing', 'client', 'other', 'review_client', 'supplier', 'rider', 'ops', 'admin'];
const HEADERS = [{}, { 'x-gridgo-role': 'client' }, { 'x-gridgo-role': 'supplier' }];

test('the client survey list is a targeted read', { skip }, async t => {
  assert.equal(isHotReadPath(PATH), true);
  const database = createDatabase(process.env); t.after(() => database.close());
  const now = await setupSurveys(database);
  const { db, queries } = instrument(database);
  const store = await loadHotReadStore(db, 'clerk_client', PATH, { at: new Date(now).toISOString() });
  assert.ok(!queries.some(q => /\bFROM (notifications|audit_log|location_pings|notification_push_outbox)\b/.test(q.sql)));
  assert.ok(store.orders.every(row => row.clientId === 'client'));
  assert.ok(store.vouchers.length >= 1, 'the submitted survey reward voucher is read');
  await assert.rejects(database.transaction(() => saveStore(database, store)), /read-only/);
});

test('client survey HTTP bytes equal the complete-store route', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  const clock = await setupSurveys(database) + 3600000;
  const old = await parityApiForTest(t, true, clock, { stableFixture: true });
  const scoped = await parityApiForTest(t, false, clock, { stableFixture: true,
    planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
  let count = 0, lists = 0;
  for (const who of CALLERS) for (const headers of HEADERS) {
    const expected = await old(who, 'GET', PATH, null, { raw: true, headers });
    const actual = await scoped(who, 'GET', PATH, null, { raw: true, headers });
    const label = `${who} ${JSON.stringify(headers)}`;
    assert.equal(actual.status, expected.status, label);
    assert.equal(actual.body, expected.body, label);
    if (expected.status === 200 && JSON.parse(expected.body).surveys.length) lists++;
    count++;
  }
  assert.ok(lists >= 3, `${lists} non-empty lists compared`);
  t.diagnostic(`${count} exact HTTP comparisons, ${lists} non-empty`);
  // The fixture reaches the reward branches it is meant to compare.
  const tester = await scoped('other', 'GET', PATH);
  assert.deepEqual(tester.body.surveys.map(row => [row.orderId, row.rewardProgram]), [['tester_open', 'founding_tester']]);
  const client = await scoped('client', 'GET', PATH);
  // Submitted and not-yet-delivered orders have no open survey.
  const open = client.body.surveys.map(row => row.orderId);
  assert.ok(open.includes('order') && open.includes('dismissed') && !open.includes('submitted') && !open.includes('in_production'), open.join());
});

test('the client survey list answers without the complete store', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  const now = await setupSurveys(database);
  // A cash order: its wallets are not part of this answer.
  await database.query(`UPDATE orders SET data = data || '{"cash": true}'::jsonb WHERE id = 'order'`);
  const scoped = await parityApiForTest(t, false, now + 3600000, { stableFixture: true, rejectFullLoad: true });
  const response = await scoped('client', 'GET', PATH);
  assert.equal(response.status, 200, JSON.stringify(response.body));
});

// The server's team/device preflight ran before this snapshot. Changes made in
// that gap, and home-printer orders, are seen by the snapshot itself.
test('the client survey read rechecks the caller inside its snapshot', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  const now = await setupSurveys(database);
  const complete = (await loadStore(database)).orders.length;
  const read = (subject, options = {}) => loadHotReadStore(database, subject, PATH, { at: new Date(now).toISOString(), ...options });
  const scopedCount = (await read('clerk_client')).orders.length;
  assert.ok(scopedCount < complete, 'the plain client reads the scoped graph');
  assert.equal((await read('clerk_other')).orders.length, complete, 'orders from a home printshop');
  const hash = createHash('sha256').update('session_gap').digest('hex');
  for (const [label, change, undo, options] of [
    ['joined a shop', "INSERT INTO shop_memberships(shop_id, user_id, role, status, created_at, updated_at) VALUES ('supplier', 'client', 'staff', 'active', now(), now())",
      "DELETE FROM shop_memberships WHERE user_id = 'client'"],
    ['device bound', `INSERT INTO shop_worker_sessions(shop_id, user_id, session_hash, failed_attempts, expires_at, updated_at) VALUES ('supplier', 'client', '${hash}', 0, now(), now())`,
      'DELETE FROM shop_worker_sessions', { sessionHash: hash }],
    ['review data', "UPDATE users SET review_data = true WHERE id = 'client'", "UPDATE users SET review_data = false WHERE id = 'client'"],
    ['acting as a shop', null, null, { role: 'supplier' }],
  ]) {
    if (change) await database.query(change);
    try {
      assert.equal((await read('clerk_client', options)).orders.length, complete, label);
    } finally {
      if (undo) await database.query(undo);
    }
  }
  assert.equal((await read('clerk_client')).orders.length, scopedCount, 'plain again');
});
