/** Destructive synthetic benchmark; only a private migrated test database.
 * DATABASE_URL=.../gridgo_test_307_reads2 PERF_HISTORY_COUNTS=6152,1486,49 node scripts/benchmark-express-group-sweeps.mjs
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadExpressGroupSweepStore } from '../src/postgres-store.js';
import { hydrateCashWallets } from '../src/cash-ledger.js';
import { sweepGroups } from '../src/express-groups.js';
import { expressGroupSweepNeeded } from '../src/express-group-sweeps.js';
import { fixture, AT, id } from '../tests/fixtures/reschedule.js';
import { resetDatabase } from '../tests/fixtures/reset-database.js';

if (!new URL(process.env.DATABASE_URL).pathname.includes('test')) throw new Error('Private test database required');
const counts = (process.env.PERF_HISTORY_COUNTS || '6152,1486,49').split(',').map(Number);
const samples = Number(process.env.PERF_SAMPLES || 7);
assert.ok(counts.length === 3 && counts.every(n => Number.isSafeInteger(n) && n > 0));
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const database = createDatabase(process.env);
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
try {
  await resetDatabase(database, 'TRUNCATE users, platform_settings RESTART IDENTITY CASCADE');
  const store = fixture();
  store.expressGroups.push({ id:'group',hostId:'client',state:'open',tokenHash:'fixture',closesAt:new Date(Date.parse(AT)+900000).toISOString(),
    createdAt:AT,updatedAt:AT,fulfillmentMode:'pickup',version:1 });
  store.expressGroupMembers.push({ groupId:'group',userId:'client',active:true,files:[],joinedAt:AT,pushPending:[] });
  await database.transaction(() => saveStore(database,store));
  const results=[];
  for (const factor of [1,10]) {
    await grow(factor,factor===1?0:1);
    const cases=[];
    for (const state of ['open','ordered','throttled_push']) {
      await database.query(`UPDATE express_groups SET state=$1,data=$2`,[state==='throttled_push'?'completed':state,
        state==='ordered'?{orderId:'order',lastOrderState:'production'}:{version:1,fulfillmentMode:'pickup'}]);
      await database.query(`UPDATE express_group_members SET data=$1`,[state==='throttled_push'?{lastPushAt:AT,pushPending:[{body:'Fixture pending'}]}:{pushPending:[]}]);
      const oldTick=await measure(db=>db.transaction(async()=>{
        const store=await hydrateCashWallets(db,await loadStore(db));
        assert.equal(sweepGroups(store,{at:AT,id}),false);
      }));
      const scopedTick=await measure(async db=>assert.equal(await expressGroupSweepNeeded(db,AT),false));
      cases.push({state,oldTick,scopedTick});
    }
    results.push({factor,notifications:counts[0]*factor,auditLog:counts[1]*factor,locationPings:counts[2]*factor,cases});
  }
  for(let i=0;i<results[0].cases.length;i++) {
    for(const key of ['queries','rows']) assert.equal(results[0].cases[i].scopedTick[key],results[1].cases[i].scopedTick[key]);
  }
  console.log(JSON.stringify({samples,results},null,2));
  // Default-planner evidence after timings. Retained groups belong to another
  // user so the cooldown lookup must avoid their inactive membership history.
  await database.query(`INSERT INTO express_groups(id,host_id,state,token_hash,closes_at,created_at,updated_at,data)
    SELECT 'history_group_'||i,'other','completed','history_token_'||i,$1,$1,$1,'{}' FROM generate_series(1,20000) i`,[AT]);
  await database.query(`INSERT INTO express_group_members(group_id,user_id,active,joined_at,data)
    SELECT 'history_group_'||i,'other',false,$1,'{}' FROM generate_series(1,20000) i`,[AT]);
  await database.query(`INSERT INTO express_groups(id,host_id,state,token_hash,closes_at,created_at,updated_at,data)
    SELECT 'active_group_'||i,'other','open','active_token_'||i,$1,$1,$1,'{}' FROM generate_series(1,200) i`,[AT]);
  await database.query(`INSERT INTO express_group_members(group_id,user_id,active,joined_at,data)
    SELECT 'active_group_'||i,'client',true,$1,'{}' FROM generate_series(1,200) i`,[AT]);
  await database.query("UPDATE express_group_members SET data=$1 WHERE group_id='active_group_1'",[{lastPushAt:AT,pushPending:[{body:'Fixture pending'}]}]);
  await database.query('ANALYZE express_groups'); await database.query('ANALYZE express_group_members');
  const plans=[];
  await loadExpressGroupSweepStore({...database,query:async(sql,values)=>{
    if(sql.includes('WHERE id IN (')||sql.includes('WHERE user_id=ANY')||sql.includes('SELECT id FROM express_groups WHERE id=ANY')) plans.push({sql,values});
    return database.query(sql,values);
  }});
  for(const {sql,values} of plans) {
    console.log('Default planner: '+sql);
    console.log((await database.query('EXPLAIN (ANALYZE, BUFFERS) '+sql,values)).rows.map(r=>r['QUERY PLAN']).join('\n'));
  }
  console.log('Index flags:',(await database.query(`SELECT c.relname,i.indisvalid,i.indisready FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE c.relname IN ('express_group_members_pending_sweep_idx','express_group_members_user_sweep_idx','express_groups_order_sweep_idx',
      'group_sweep_change_payments_order_idx','group_sweep_refund_requests_order_idx') ORDER BY c.relname`)).rows);
} finally { await database.close(); }
