import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { createPayoutMilestones } from '../src/operational-model.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const NOW = '2026-10-05T03:00:00.000Z';

/** A payment to reject beside the facts the save path's indexed lookups read. */
function seeded() {
  const store = fixture();
  const base = store.orders[0];
  const pay = { ...structuredClone(base), id: 'pay', state: 'initial_payment_review', paymentStatus: 'initial_payment_pending',
    payments: { initial: { amountMinor: 12000, method: 'qr_manual', status: 'pending_confirmation', reference: 'REF-1', submittedAt: AT },
      final_online: { amountMinor: 0, method: 'qr_manual', status: 'not_required' } } };
  pay.payoutMilestones = createPayoutMilestones(pay, { version: 2 });
  const group = { ...structuredClone(base), id: 'group', groupOrder: { id: 'grp_1' } };
  group.payoutMilestones = createPayoutMilestones(group, { version: 2 });
  const cancelled = { ...structuredClone(base), id: 'cancelled', state: 'cancelled', cancelledAt: AT, cancelledBy: 'supplier', cancellationReason: 'Machine down' };
  cancelled.payoutMilestones = createPayoutMilestones(cancelled, { version: 2 });
  store.orders.push(pay, group, cancelled);
  store.orderJobs.push({ ...structuredClone(store.orderJobs[0]), id: 'job_group', orderId: 'group' });
  // Client notices on a group order lose their push on every save.
  for (const type of ['express_order', 'order_supplier_accepted', 'order_status']) {
    store.notifications.push({ id: `ntf_${type}`, userId: 'client', type, orderId: 'group', title: 'Update', body: 'Moved', at: AT });
  }
  store.supplierPerformanceEvents = [{ id: 'spe_finish', orderId: 'order', supplierId: 'supplier', sourceKey: 'finish',
    kind: 'on_time_finish', at: AT, recordedAt: AT, deadlineAt: AT, reason: 'Finished on time.' }];
  return store;
}

const today = new Date().toISOString().slice(0, 10), yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
// Generated ids are random, and entries that share a timestamp are ordered by
// them, so arrays compare as sorted multisets of id-normalized members.
const text = value => JSON.stringify(value)
  .replace(/([a-z]+)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '$1_<id>')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
  .replace(/\b([a-z]+)_[0-9a-f]{12}\b/g, '$1_<id>')
  .replace(new RegExp(`(${today}|${yesterday})T[0-9:.]+(Z|\\+00:00)?`, 'g'), '<database-now>');
const canonical = value => Array.isArray(value) ? value.map(canonical).sort((a, b) => text(a).localeCompare(text(b)))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonical(item)])) : value;
const normalize = value => text(canonical(value));

/** Every domain row, id- and clock-normalized, so two runs can be compared. */
async function snapshot(db) {
  const { rows: tables } = await db.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'pgmigrations' ORDER BY table_name`);
  const result = {};
  for (const { table_name: table } of tables) {
    const { rows } = await db.query(`SELECT to_jsonb(t) AS row FROM "${table}" t`);
    if (rows.length) result[table] = rows.map(({ row }) => { delete row.position; return normalize(row); }).sort();
  }
  return result;
}

test('rejecting a payment writes, notifies and answers exactly what the original save path did', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  const hook = { NODE_OPTIONS: `--import=${new URL('./fixtures/save-path-hook.mjs', import.meta.url).href}`, GRIDGO_TEST_SAVE_TIME: String(Date.parse(NOW)) };
  const run = async (t, original) => {
    await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
    await db.transaction(() => saveStore(db, seeded()));
    // The API records a new sign-in in the background, so the row could land
    // before or after the snapshot. This session is already recorded.
    await db.query("INSERT INTO user_sign_in_sessions (user_id, session_hash, authenticated_at) VALUES ('ops', $1, $2)",
      [createHash('sha256').update('session_ops').digest('hex'), AT]);
    const api = await apiForTest(t, { ...hook, ...(original ? { GRIDGO_TEST_ORIGINAL_SAVE: '1' } : {}) });
    const claims = { iat: Math.floor(Date.parse(NOW) / 1000) - 5, nbf: Math.floor(Date.parse(NOW) / 1000) - 5, exp: Math.floor(Date.parse(NOW) / 1000) + 300 };
    // Boot upkeep commits first, under the same domain lock, in both runs. Its
    // steps run one after another and hold no lock between them, so a free
    // advisory lock alone can come before the shop-money sweep: wait for that
    // sweep's entitlement row for this order, then for the lock.
    const swept = async () => (await db.query("SELECT 1 FROM shop_money_ledger WHERE kind = 'entitlement' AND order_id = 'pay'")).rowCount > 0;
    for (let n = 0; n < 400 && !await swept(); n++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(await swept(), 'boot shop-money sweep did not write the entitlement');
    for (let n = 0; n < 400 && (await db.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rowCount; n++) await new Promise(resolve => setTimeout(resolve, 25));
    const response = await api('ops', 'POST', '/orders/pay/payments/initial/reject', { reason: 'The transfer could not be matched to this order.' },
      { headers: { 'x-gridgo-role': 'ops_admin' }, claims });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return { response: normalize({ status: response.status, body: response.body }), rows: await snapshot(db) };
  };
  // Each run's API process stops with its subtest, before the next run reseeds.
  let original, current;
  await t.test('original save path', async t => { original = await run(t, true); });
  await t.test('current save path', async t => { current = await run(t, false); });
  assert.equal(current.response, original.response);
  assert.deepEqual(Object.keys(current.rows), Object.keys(original.rows));
  for (const table of Object.keys(original.rows)) assert.deepEqual(current.rows[table], original.rows[table], table);
  // The reject itself, and the facts the indexed lookups decide, are present.
  const parsed = JSON.parse(current.response);
  assert.equal(parsed.body.order.state, 'awaiting_initial_payment');
  assert.ok(current.rows.audit_log.some(row => row.includes('payment.initial_reject')));
  assert.ok(current.rows.notifications.some(row => row.includes('"user_id":"client"') && row.includes('"type":"order_payment_rejected"')));
  assert.ok(current.rows.notifications.some(row => row.includes('"user_id":"admin"') && row.includes('"type":"ops_payment_rejected"')));
  for (const type of ['express_order', 'order_supplier_accepted']) {
    assert.ok(current.rows.notifications.some(row => row.includes(`"id":"ntf_${type}"`) && row.includes('"push":false')), type);
  }
  assert.ok(current.rows.notifications.some(row => row.includes('"id":"ntf_order_status"') && !row.includes('"push":false')));
});
