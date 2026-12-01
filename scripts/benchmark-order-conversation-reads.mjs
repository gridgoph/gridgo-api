/** Destructive synthetic read benchmark; use a private migrated test database.
 * DATABASE_URL=.../gridgo_test_307_reads4 PERF_HISTORY_COUNTS=6152,1486,49 node scripts/benchmark-order-conversation-reads.mjs
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createDatabase } from '../src/database.js';
import { loadStore, loadHotReadStore } from '../src/postgres-store.js';
import { setupConversations } from '../tests/fixtures/order-conversations.js';
import { AT } from '../tests/fixtures/reschedule.js';
import { parityApiForTest } from '../tests/fixtures/read-parity.js';

if (!new URL(process.env.DATABASE_URL).pathname.includes('test')) throw new Error('Private test database required');
const counts = (process.env.PERF_HISTORY_COUNTS || '6152,1486,49').split(',').map(Number);
const samples = Number(process.env.PERF_SAMPLES || 7);
assert.ok(counts.length === 3 && counts.every(n => Number.isSafeInteger(n) && n > 0));
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const database = createDatabase(process.env);
const cleanup = [];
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
  const times = []; let budget;
  for (let i = -1; i < samples; i++) {
    let queries = 0, rows = 0;
    const db = { ...database, query: async (...args) => {
      const result = await database.query(...args); queries++; rows += result.rows.length; return result;
    } };
    const start = performance.now(); await fn(db); const elapsed = performance.now() - start;
    if (i >= 0) times.push(elapsed);
    budget = { queries, rows };
  }
  times.sort((a,b) => a-b);
  return { medianMs: Number(times[Math.floor(times.length/2)].toFixed(2)),
    p95Ms: Number(times[Math.ceil(times.length * .95)-1].toFixed(2)), ...budget };
}
async function measureHttp(api, path) {
  const times = [];
  for (let i = -1; i < samples; i++) {
    const started = performance.now();
    const response = await api(path.endsWith('/pickup-chat') ? 'supplier' : 'client', 'GET', path);
    assert.equal(response.status, 200, path + JSON.stringify(response.body));
    if (i >= 0) times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return { medianMs: Number(times[Math.floor(times.length / 2)].toFixed(2)),
    p95Ms: Number(times[Math.ceil(times.length * .95) - 1].toFixed(2)) };
}
try {
  await setupConversations(database);
  const t = { after: callback => cleanup.push(callback) };
  const baseline = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true, timing: true, sourceRef: process.env.PERF_SOURCE_REF || null });
  const targeted = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, timing: true, rejectFullLoad: true });
  const paths = ['client-shop-chat', 'pickup-chat', 'delivery-chat', 'physical-invoice',
    'acknowledgement-receipt', 'acknowledgement-receipt/download', 'invoice', 'handover']
    .map(resource => `/orders/a_active/${resource}`);
  const results = [];
  for (const factor of [1, 10]) {
    await grow(factor, factor === 1 ? 0 : 1);
    const fullGraph = await measure(db => loadStore(db));
    const scoped = [];
    for (const path of paths) {
      const metrics = await measure(db => loadHotReadStore(db, 'clerk_supplier', path, { at: AT }));
      scoped.push({ path, ...metrics });
    }
    const http = [];
    for (const path of paths.filter(path => /\/(client-shop-chat|pickup-chat|delivery-chat|invoice)$/.test(path))) {
      http.push({ path, old: await measureHttp(baseline, path), scoped: await measureHttp(targeted, path) });
    }
    results.push({ factor, notifications: counts[0] * factor, audit: counts[1] * factor,
      locationPings: counts[2] * factor, fullGraph, scoped, http });
  }
  for (let i = 0; i < paths.length; i++) for (const key of ['queries', 'rows']) {
    assert.equal(results[0].scoped[i][key], results[1].scoped[i][key], paths[i] + ' ' + key);
  }
  console.log(JSON.stringify({ samples, results }, null, 2));
  console.log('Existing index definitions:', (await database.query(`SELECT c.relname,i.indisvalid,i.indisready,pg_get_indexdef(c.oid) AS definition
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname IN
    ('client_shop_chat_messages_history_idx','client_shop_chat_supplier_position_idx',
     'pickup_chat_messages_conversation_idx','delivery_chat_messages_conversation_idx') ORDER BY c.relname`)).rows);
} finally {
  for (const callback of cleanup.reverse()) await callback();
  await database.close();
}
