/** Destructive synthetic preview benchmark. Use only a private migrated test database.
 * DATABASE_URL=.../gridgo_test_307_reads5 PERF_HISTORY_COUNTS=6152,1486,49 node scripts/benchmark-file-preview-reads.mjs
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createDatabase } from '../src/database.js';
import { loadStore, loadHotReadStore } from '../src/postgres-store.js';
import { setupPreviews } from '../tests/fixtures/file-previews.js';
import { AT } from '../tests/fixtures/reschedule.js';
import { parityApiForTest } from '../tests/fixtures/read-parity.js';

if (!new URL(process.env.DATABASE_URL).pathname.includes('test')) throw new Error('Private test database required');
const counts = (process.env.PERF_HISTORY_COUNTS || '6152,1486,49').split(',').map(Number);
const samples = Number(process.env.PERF_SAMPLES || 7);
assert.ok(counts.length === 3 && counts.every(n => Number.isSafeInteger(n) && n > 0));
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const database = createDatabase(process.env);
const cleanup = [];
const routes = [
  { method:'GET', path:'/files/art_a_active/preview-url' },
  { method:'GET', path:'/files/art_z_history/preview-url' },
  { method:'POST', path:'/files/art_a_active/preview-failure', body:{reason:'download_failed'} },
];
async function grow(factor, previousFactor) {
  for (const [index, table] of ['notifications','audit_log','location_pings'].entries()) {
    const values = [counts[index]*previousFactor+1,counts[index]*factor,AT];
    const sql = table === 'notifications' ? `INSERT INTO notifications(id,user_id,type,created_at,position,data)
      SELECT 'bench_notice_'||i,'ops','general',$3::timestamptz,i,jsonb_build_object('body',repeat('x',100)) FROM generate_series($1::int,$2::int) i`
      : table === 'audit_log' ? `INSERT INTO audit_log(id,at,action,position,data)
      SELECT 'bench_audit_'||i,$3::timestamptz,'benchmark.history',i,jsonb_build_object('detail',repeat('x',100)) FROM generate_series($1::int,$2::int) i`
      : `INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
      SELECT 'bench_ping_'||i,'order','rider',7,125,$3::timestamptz,i FROM generate_series($1::int,$2::int) i`;
    await database.query(sql,values);
  }
  await database.query('ANALYZE');
}
const stats = times => {
  times.sort((a,b)=>a-b);
  return {medianMs:Number(times[Math.floor(times.length/2)].toFixed(2)),p95Ms:Number(times[Math.ceil(times.length*.95)-1].toFixed(2))};
};
async function measureGraph(fn) {
  const times=[]; let budget;
  for (let i=-1;i<samples;i++) {
    let queries=0,rows=0;
    const db={...database,query:async(...args)=>{const result=await database.query(...args);queries++;rows+=result.rows.length;return result;}};
    const start=performance.now(); await fn(db);
    if(i>=0)times.push(performance.now()-start);
    budget={queries,rows};
  }
  return {...stats(times),...budget};
}
async function measureHttp(api,route) {
  const times=[];
  for(let i=-1;i<samples;i++) {
    const start=performance.now();const response=await api('client',route.method,route.path,route.body);
    assert.equal(response.status,200,JSON.stringify(response.body));
    if(i>=0)times.push(performance.now()-start);
  }
  return stats(times);
}
try {
  await setupPreviews(database);
  const t={after:callback=>cleanup.push(callback)};
  const old=await parityApiForTest(t,true,Date.parse(AT),{stableFixture:true,timing:true,sourceRef:process.env.PERF_SOURCE_REF||null});
  const scoped=await parityApiForTest(t,false,Date.parse(AT),{stableFixture:true,timing:true,rejectFullLoad:true});
  const results=[];
  for(const factor of [1,10]) {
    await grow(factor,factor===1?0:1);
    const fullGraph=await measureGraph(db=>loadStore(db));
    const graphs=[],http=[];
    for(const route of routes) {
      graphs.push({path:route.path,...await measureGraph(db=>loadHotReadStore(db,'clerk_client',route.path))});
      http.push({method:route.method,path:route.path,old:await measureHttp(old,route),scoped:await measureHttp(scoped,route)});
    }
    results.push({factor,notifications:counts[0]*factor,audit:counts[1]*factor,locationPings:counts[2]*factor,fullGraph,graphs,http});
  }
  for(let i=0;i<routes.length;i++) for(const key of ['queries','rows']) assert.equal(results[0].graphs[i][key],results[1].graphs[i][key],routes[i].path+' '+key);
  console.log(JSON.stringify({samples,results},null,2));
  console.log('Existing file indexes:',(await database.query(`SELECT c.relname,i.indisvalid,i.indisready,pg_get_indexdef(c.oid) AS definition
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname IN
    ('files_pkey','file_references_pkey','order_jobs_order_idx','order_line_items_order_id_sort_order_key') ORDER BY c.relname`)).rows);
} finally {
  for(const callback of cleanup.reverse())await callback();
  await database.close();
}
