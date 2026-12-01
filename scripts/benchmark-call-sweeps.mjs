/** Destructive synthetic benchmark: use only a private migrated test database.
 * DATABASE_URL=.../gridgo_test_307_reads node scripts/benchmark-call-sweeps.mjs
 * Optional PERF_HISTORY_COUNTS='6152,1486,49' and PERF_SAMPLES=7.
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { hydrateCashWallets } from '../src/cash-ledger.js';
import { reconcileCalls, purgeClosedCalls } from '../src/order-calls.js';
import { callSweepNeeded, purgeCallHistory } from '../src/call-sweeps.js';
import { fixture, AT, id } from '../tests/fixtures/reschedule.js';
import { resetDatabase } from '../tests/fixtures/reset-database.js';

if (!new URL(process.env.DATABASE_URL).pathname.includes('test')) throw new Error('Private test database required');
const database = createDatabase(process.env);
const counts = (process.env.PERF_HISTORY_COUNTS || '6152,1486,49').split(',').map(Number);
assert.ok(counts.length === 3 && counts.every(n => Number.isSafeInteger(n) && n > 0));
const samples = Number(process.env.PERF_SAMPLES || 7);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const fullLoad = db => loadStore(db).then(store => hydrateCashWallets(db, store));
async function grow(factor, previousFactor) {
  for (const [index, table] of ['notifications', 'audit_log', 'location_pings'].entries()) {
    const values = [counts[index] * previousFactor + 1, counts[index] * factor];
    const sql = table === 'notifications' ? `INSERT INTO notifications(id,user_id,type,created_at,position,data)
      SELECT 'bench_notice_'||i,'ops','general',$3::timestamptz,i,jsonb_build_object('title','History','body',repeat('x',100)) FROM generate_series($1::int,$2::int) i`
      : table === 'audit_log' ? `INSERT INTO audit_log(id,at,action,position,data)
      SELECT 'bench_audit_'||i,$3::timestamptz,'benchmark.history',i,jsonb_build_object('detail',repeat('x',100)) FROM generate_series($1::int,$2::int) i`
      : `INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
      SELECT 'bench_ping_'||i,'order','rider',7,125,$3::timestamptz,i FROM generate_series($1::int,$2::int) i`;
    await database.query(sql, [...values, AT]);
  }
  await database.query('ANALYZE');
}
async function measure(fn) {
  const times = [];
  let budget;
  for (let i = -1; i < samples; i++) {
    let queries = 0, rows = 0;
    const db = { ...database, query: async (...args) => {
      const result = await database.query(...args); queries++; rows += result.rows.length; return result;
    } };
    const start = performance.now();
    await fn(db);
    const elapsed = performance.now() - start;
    if (i >= 0) times.push(elapsed);
    budget = { queries, rows };
  }
  times.sort((a,b) => a-b);
  return { medianMs: Number(times[Math.floor(times.length/2)].toFixed(2)),
    p95Ms: Number(times[Math.ceil(times.length * .95)-1].toFixed(2)), ...budget };
}
try {
  await resetDatabase(database, 'TRUNCATE users, platform_settings RESTART IDENTITY CASCADE');
  const store = fixture();
  Object.assign(store.orders[0], { state: 'rider_assigned', riderId: 'rider' });
  await database.transaction(() => saveStore(database, store));
  await database.query(`INSERT INTO order_calls(order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    VALUES('order','delivery','rider','client','rider','client','rider','ringing',$1,$2,$1,$1)`, [AT, new Date(Date.parse(AT)+30000).toISOString()]);
  await database.query(`INSERT INTO order_calls(order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    SELECT 'order','pickup','rider','supplier','rider','supplier','rider','ended',$1,$1,$1,$1 FROM generate_series(1,205)`, [AT]);
  const results = [];
  for (const factor of [1,10]) {
    await grow(factor, factor === 1 ? 0 : 1);
    const oldTick = await measure(db => db.transaction(async () => {
      const store = await fullLoad(db);
      assert.equal(await reconcileCalls(db, store, { createId: id, at: AT }), 0);
    }));
    const newTick = await measure(async db => assert.equal(await callSweepNeeded(db, AT), false));
    const oldHistory = await measure(db => db.transaction(async () => assert.equal(await purgeClosedCalls(db, await fullLoad(db), AT), 0)));
    const newHistory = await measure(db => db.transaction(async () => assert.equal(await purgeCallHistory(db, AT), 0)));
    results.push({ factor, notifications: counts[0]*factor, auditLog: counts[1]*factor, locationPings: counts[2]*factor,
      oldTick, newTick, oldHistory, newHistory });
  }
  console.log(JSON.stringify({ samples, retainedCalls: 206, results }, null, 2));
  // Give the default planner enough retained history to demonstrate the partial
  // index; timings above use the unchanged 206-call fixture at both scales.
  await database.query(`INSERT INTO order_calls(order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    SELECT 'order','pickup','rider','supplier','rider','supplier','rider','ended',$1,$1,$1,$1 FROM generate_series(1,20000)`, [AT]);
  await database.query('ANALYZE order_calls');
  await database.transaction(async () => {
    const planStore = await loadStore(database), source = planStore.orders[0];
    for (let i=1; i<=1000; i++) planStore.orders.push({ ...structuredClone(source), id: `bench_plan_${i}` });
    await saveStore(database, planStore);
  });
  await database.query(`INSERT INTO order_calls(order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    SELECT 'bench_plan_'||i,'delivery','rider','client','rider','client','rider','ringing',$1,$2,$1,$1 FROM generate_series(1,1000) i`, [AT, new Date(Date.parse(AT)+30000).toISOString()]);
  await database.query('ANALYZE order_calls');
  console.log('Active-call plan with 20,205 ended / 1,001 active calls (default planner):');
  console.log((await database.query(`EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM order_calls
    WHERE id >= '00000000-0000-0000-0000-000000000000'::uuid
      AND NOT EXISTS (SELECT 1 FROM order_removals removed WHERE removed.order_id=order_calls.order_id)
      AND state IN ('ringing','accepted') ORDER BY id LIMIT 200`)).rows.map(row => row['QUERY PLAN']).join('\n'));
} finally { await database.close(); }
