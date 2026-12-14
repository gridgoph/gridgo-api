/** Destructive. Use only a private, migrated test database.
 * PERF_SERVER_REF optionally runs the API source at a Git revision.
 */
import assert from 'node:assert/strict';
import { database, fixture, startApi } from './perf-production-fixture.mjs';

const routes = new Map([
  ['/me/founding-tester', 'client'], ['/me/vouchers', 'client'], ['/me/invite-friend', 'client'],
  ['/me/performance', 'supplier'], ['/me/production-lapses', 'supplier'],
]);
const samples = Number(process.env.SAMPLES || 11);
const actors = [1, 2, 3, 4];
const rounds = 5;
function stats(times) {
  times.sort((a, b) => a - b);
  const percentile = p => +times[Math.floor((times.length - 1) * p)].toFixed(1);
  return { min: percentile(0), median: percentile(.5), p90: percentile(.9), max: percentile(1) };
}

async function measure(api) {
  async function get(path, i) {
    const role = routes.get(path);
    const started = performance.now();
    const { status, body } = await api.request(`clerk_perf_${role}_${i}`, 'GET', path, undefined, { 'x-gridgo-role': role });
    const elapsed = performance.now() - started;
    assert.equal(status, 200, path);
    if (path === '/me/vouchers') assert.equal(body.vouchers.length, 1);
    if (path === '/me/invite-friend') assert.equal(body.counts.downloaded, 1);
    if (path === '/me/performance') assert.ok(body.performance.events.length);
    if (path === '/me/production-lapses') assert.ok(body.lapses.length);
    return elapsed;
  }

  const paths = [...routes.keys()];
  const reads = Object.fromEntries(paths.map(path => [path, []]));
  for (const i of actors) for (const path of paths) await get(path, i);
  for (let n = 0; n < samples; n++) {
    for (const path of paths) reads[path].push(await get(path, 1));
  }
  const bursts = [];
  for (let n = 0; n < rounds; n++) {
    const t = performance.now();
    await Promise.all(actors.flatMap(i => paths.map(path => get(path, i))));
    bursts.push(performance.now() - t);
  }
  return { sequentialMs: Object.fromEntries(paths.map(path => [path, stats(reads[path])])), burst20Ms: stats(bursts) };
}

try {
  await fixture();
  await database.query(`UPDATE platform_settings SET settings = settings || '{"inviteFriend":{"enabled":true}}';
    INSERT INTO voucher_campaigns(id,name,code,mode,status,value_minor,total_limit,per_account_limit,validity_days,created_at,updated_at)
      VALUES ('wallet_perf','Rewards','PERF','assigned','active',1500,100,1,7,now(),now()) ON CONFLICT (id) DO NOTHING;
    INSERT INTO vouchers(id,campaign_id,client_id,status,value_minor,issued_at,expires_at)
      SELECT 'wallet_'||id,'wallet_perf',id,'available',1500,now(),now()+interval '7 days' FROM users WHERE role='client';
    INSERT INTO tester_invite_codes(client_id,code,created_at)
      SELECT id,'code_'||id,now() FROM users WHERE role='client';
    INSERT INTO client_referrals(id,inviter_id,client_id,code,source,status,created_at,updated_at)
      SELECT 'ref_'||i,'perf_client_'||i,'perf_client_'||(i+10),'code_perf_client_'||i,'link','counted',now(),now()
        FROM generate_series(1,4) i;
    INSERT INTO supplier_performance_events(id,order_id,supplier_id,kind,source_key,occurred_at,recorded_at,data)
      SELECT 'finish_'||id,id,supplier_id,'late_finish','finish',now(),now(),'{}' FROM orders;
    INSERT INTO production_lapses(id,order_id,supplier_id,tier,deadline_at,detected_at,rate_bps,data)
      SELECT 'lapse_'||id,id,supplier_id,'minor',now()-interval '2 hours',now()-position*interval '1 minute',0,
        '{"policy":{"deductionsEnabled":false}}' FROM orders;
    ANALYZE`);
  const api = await startApi({ cwd: process.cwd() });
  const times = await measure(api).finally(() => api.stop());
  // Include warm-ups when counting loads, after draining the child log.
  const logs = api.output.split('\n').filter(line => line.startsWith('[gridgo-api] GET ') && routes.has(line.split(' ')[2]));
  assert.equal(logs.length, routes.size * (samples + actors.length * (1 + rounds)));
  console.log(JSON.stringify({ ...times, logged: logs.length, full: logs.filter(l => l.includes(' full=')).length,
    cached: logs.filter(l => l.includes(' cached=1')).length }));
} finally { await database.close(); }
