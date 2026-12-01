import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadCallPolicyStore } from '../src/postgres-store.js';
import { callEndState, callHistoryClosed, purgeClosedCalls } from '../src/order-calls.js';
import { callSweepNeeded, sweepCallLifecycle, purgeCallHistory } from '../src/call-sweeps.js';
import { fixture, AT, id } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';

const skip = !process.env.DATABASE_URL;
const later = ms => new Date(Date.parse(AT) + ms).toISOString();
async function setup(t, orderPatch = {}) {
  const database = createDatabase(process.env);
  t.after(() => database.close());
  await resetDatabase(database, 'TRUNCATE users, platform_settings RESTART IDENTITY CASCADE');
  const store = fixture();
  Object.assign(store.orders[0], { state: 'rider_assigned', riderId: 'rider', ...orderPatch });
  await database.transaction(() => saveStore(database, store));
  await database.query(`INSERT INTO order_calls(id,order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    VALUES('00000000-0000-4000-8000-000000000001','order','delivery','rider','client','rider','client','rider','ringing',$1,$2,$1,$1)`, [AT, later(30000)]);
  return database;
}
function guarded(database) {
  const queries = [];
  return { ...database, queries, query: async (sql, values) => {
    queries.push(sql);
    assert.doesNotMatch(sql, /\b(notifications|audit_log|location_pings|notification_push_outbox)\b/i);
    if (/\bSELECT\b/i.test(sql)) assert.match(sql, /\bWHERE\b/i, 'every policy read is scoped');
    return database.query(sql, values);
  } };
}

test('valid active calls do not load the whole store or acquire the domain lock', { skip }, async t => {
  const database = await setup(t);
  const db = guarded(database);
  await sweepCallLifecycle({ database: { ...db, transaction: () => assert.fail('idle tick took domain lock') },
    load: () => assert.fail('whole-store load'), save: () => assert.fail('idle save'), createId: id, now: () => AT });
  assert.ok(db.queries.length > 1);
  assert.equal(await callSweepNeeded(db, later(29999)), false);
  assert.equal(await callSweepNeeded(db, later(30000)), true);
});

test('scoped policy has full-store parity for call expiry, retention and authorization', { skip }, async t => {
  const database = await setup(t);
  const variants = [
    {}, { state: 'accepted', accepted_at: AT },
    { order: { state: 'picked_up' } }, { order: { state: 'cancelled', cancelledAt: AT, cancellationReason: 'Fixture cancellation' } },
    { order: { riderId: null } },
    { order: { state: 'completed', issueWindowOpenedAt: AT } },
    { user: { id: 'rider', accountStatus: 'suspended' } },
    { user: { id: 'client', accountStatus: 'suspended' } },
    { revoke: 'rider' }, { revoke: 'client' }, { approval: 'suspended' },
    { pair: 'pickup', caller_id: 'supplier', caller_role: 'supplier' },
    { pair: 'pickup', caller_id: 'supplier', caller_role: 'supplier', approval: 'pending' },
    { pair: 'pickup', caller_id: 'supplier', caller_role: 'supplier', order: { fileCheck: { status: 'pending' } } },
  ];
  for (const variant of variants) await database.transaction(async () => {
    const store = await loadStore(database);
    Object.assign(store.orders[0], { state: 'rider_assigned', riderId: 'rider' }, variant.order);
    if (variant.user) Object.assign(store.users.find(u => u.id === variant.user.id), variant.user, { accountStatusReason: 'Fixture suspension', accountStatusAt: AT, accountStatusBy: 'admin' });
    if (variant.revoke) store.userRoleMemberships = store.userRoleMemberships.filter(m => m.userId !== variant.revoke);
    if (variant.approval) Object.assign(store.approvalCases.find(c => c.userId === 'supplier'), { status: variant.approval, suspensionReason: variant.approval === 'suspended' ? 'Fixture suspension' : null });
    await saveStore(database, store);
    await database.query(`UPDATE order_calls SET pair=$1,caller_id=$2,caller_role=$3,state=$4,accepted_at=$5`,
      [variant.pair || 'delivery', variant.caller_id || 'client', variant.caller_role || 'client', variant.state || 'ringing', variant.accepted_at || null]);
    const calls = (await database.query('SELECT * FROM order_calls')).rows;
    const full = await loadStore(database), scoped = await loadCallPolicyStore(guarded(database), calls);
    for (const at of [AT, later(30000), later(90000), later(86400000)]) for (const call of calls) {
      assert.equal(callEndState(call, scoped, at), callEndState(call, full, at), JSON.stringify(variant));
      assert.equal(callHistoryClosed(call, scoped, at), callHistoryClosed(call, full, at), JSON.stringify(variant));
    }
    database.markRollback();
  });
});

test('pickup fulfillment policy parity uses a fresh immutable snapshot', { skip }, async t => {
  const database = await setup(t, { fulfillmentMode: 'pickup' });
  const calls = (await database.query('SELECT * FROM order_calls')).rows;
  const full = await loadStore(database), scoped = await loadCallPolicyStore(guarded(database), calls);
  assert.equal(callEndState(calls[0], scoped, AT), callEndState(calls[0], full, AT));
  assert.equal(callEndState(calls[0], scoped, AT), 'ended');
  assert.equal(callHistoryClosed(calls[0], scoped, AT), true);
});

test('due transition reloads under domain transaction and retains save/rollback boundary', { skip }, async t => {
  const database = await setup(t);
  let loads = 0, saves = 0;
  await assert.rejects(sweepCallLifecycle({ database, now: () => later(30000), createId: id,
    load: async () => { loads++; assert.equal(database.inWriteTransaction(), true); return loadStore(database); },
    save: async store => { saves++; assert.equal(store.notifications.filter(n => n.type === 'order_call_missed').length, 1); throw new Error('rollback proof'); },
  }), /rollback proof/);
  assert.equal(loads, 1); assert.equal(saves, 1);
  assert.equal((await database.query('SELECT state FROM order_calls')).rows[0].state, 'ringing');
  assert.equal((await database.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n, 0);
});

test('call history cleanup matches legacy deletion and never touches unrelated tables', { skip }, async t => {
  const database = await setup(t);
  await database.query(`UPDATE order_calls SET state='ended',ended_at=$1`, [AT]);
  // More than one batch, all retained: the cursor must advance without deletion.
  await database.query(`INSERT INTO order_calls(order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    SELECT 'order','pickup','rider','supplier','rider','supplier','rider','ended',$1,$1,$1,$1 FROM generate_series(1,205)`, [AT]);
  assert.equal(await database.transaction(() => purgeCallHistory(guarded(database), AT)), 0);
  await database.query(`UPDATE orders SET state='cancelled',cancelled_at=$1,cancellation_reason='Fixture cancellation' WHERE id='order'`, [AT]);
  let legacy;
  await database.transaction(async () => { legacy = await purgeClosedCalls(database, await loadStore(database), AT); database.markRollback(); });
  const current = await database.transaction(() => purgeCallHistory(guarded(database), AT));
  assert.equal(current, legacy); assert.equal(current, 206);
  assert.equal((await database.query('SELECT count(*)::int AS n FROM order_calls')).rows[0].n, 0);
});

test('a heartbeat committed after the probe is rechecked before any save', { skip }, async t => {
  const database = await setup(t);
  await database.query(`UPDATE order_calls SET state='accepted',accepted_at=$1,callee_seen_at=$2`, [AT, later(90000)]);
  let saves = 0;
  await sweepCallLifecycle({ database, now: () => later(90000), createId: id,
    load: async () => {
      assert.equal(database.inWriteTransaction(), true);
      await database.query('UPDATE order_calls SET caller_seen_at=$1', [later(90000)]);
      return loadStore(database);
    }, save: async () => { saves++; },
  });
  assert.equal(saves, 0);
  assert.equal((await database.query('SELECT state FROM order_calls')).rows[0].state, 'accepted');
});

test('UUID minimum is included and active probe advances beyond one batch', { skip }, async t => {
  const database = await setup(t);
  await database.query(`UPDATE order_calls SET id='00000000-0000-0000-0000-000000000000'`);
  assert.equal(await callSweepNeeded(guarded(database), later(30000)), true);
  const call = (await database.query('SELECT * FROM order_calls')).rows[0];
  // Independent orders permit >200 simultaneous calls while the real unique
  // active-pair index and all domain constraints remain enabled.
  await database.transaction(async () => {
    const store = await loadStore(database), source = store.orders[0];
    for (let i = 1; i <= 201; i++) store.orders.push({ ...structuredClone(source), id: `call_order_${i}` });
    await saveStore(database, store);
  });
  await database.query('UPDATE order_calls SET ring_expires_at=$1', [later(60000)]);
  for (let i = 1; i <= 201; i++) {
    const suffix = String(i).padStart(12, '0');
    await database.query(`INSERT INTO order_calls(id,order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
      VALUES($1,$2,'delivery','rider','client','rider','client','rider','ringing',$3,$4,$3,$3)`,
    [`00000000-0000-4000-8000-${suffix}`, `call_order_${i}`, AT, i === 201 ? later(30000) : later(60000)]);
  }
  assert.equal(await callSweepNeeded(guarded(database), later(30000)), true);
  const db = guarded(database);
  assert.equal(await callSweepNeeded(db, AT), false);
  assert.equal(db.queries.filter(sql => /SELECT \* FROM order_calls/.test(sql)).length, 2);
  assert.equal(call.id, '00000000-0000-0000-0000-000000000000');
});

test('policy read row and query budgets remain flat under unrelated history growth', { skip }, async t => {
  const database = await setup(t);
  async function budget() {
    let queries = 0, rows = 0;
    const guard = guarded(database);
    const db = { ...guard, query: async (...args) => {
      const result = await guard.query(...args); queries++; rows += result.rows.length; return result;
    } };
    assert.equal(await callSweepNeeded(db, AT), false);
    await database.transaction(async () => assert.equal(await purgeCallHistory(db, AT), 0));
    return { queries, rows };
  }
  const before = await budget();
  await database.query(`INSERT INTO notifications(id,user_id,type,created_at,position,data)
    SELECT 'call_history_'||i,'ops','general',$1,i,'{}' FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO audit_log(id,at,action,position,data)
    SELECT 'call_audit_'||i,$1,'benchmark.history',i,'{}' FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
    SELECT 'call_ping_'||i,'order','rider',7,125,$1,i FROM generate_series(1,2000) i`, [AT]);
  assert.deepEqual(await budget(), before);
  assert.equal(before.queries, 14);
  assert.ok(before.rows <= 40, JSON.stringify(before));
});
