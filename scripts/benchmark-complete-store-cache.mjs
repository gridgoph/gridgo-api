/** Destructive synthetic benchmark. Run ONLY against a private migrated test DB.
 * DATABASE_URL=..._test node scripts/benchmark-complete-store-cache.mjs
 * PERF_SERVER_REF=origin/dev ... runs the API source of that ref (loaded from Git).
 * Uses the production-sized fixture (scripts/perf-production-fixture.mjs), then
 * reports request timings for common reads one at a time, an app-open burst (8
 * clients x 6 reads at once) and reads while other clients write.
 */
import { database, fixture, startApi } from './perf-production-fixture.mjs';

async function measure() {
  const N = Number(process.env.SAMPLES || 15);
  const api = await startApi({ cwd: process.cwd() });
  const C = i => `clerk_perf_client_${i}`, OPS = 'clerk_perf_ops';
  const pct = (v, p) => { const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
  async function timed(who, method, path, body) {
    const t = performance.now(); const r = await api.request(who, method, path, body); const ms = performance.now() - t;
    if (r.status >= 400) throw new Error(`${method} ${path} ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    return { ms, r };
  }
  const carts = {};
  for (const i of [1, 2, 3]) carts[i] = (await timed(C(i), 'POST', '/me/carts', {})).r.body.cart.id;
  const report = { label: process.env.PERF_LABEL, sequential: {}, burst: {}, mixed: {} };
  const seq = [['GET /me', C(1), 'GET', '/me'], ['GET /auth/me', C(1), 'GET', '/auth/me'], ['GET /settings', C(1), 'GET', '/settings'], ['GET /me/home-summary', C(1), 'GET', '/me/home-summary'],
    ['GET /me/carts/:id', C(1), 'GET', `/me/carts/${carts[1]}`], ['GET /notifications', C(1), 'GET', '/notifications?limit=30&role=client'], ['GET /orders', C(1), 'GET', '/orders'],
    ['GET /me/promotions/home', C(1), 'GET', '/me/promotions/home'], ['GET /me/express-groups', C(1), 'GET', '/me/express-groups'], ['GET /me/founding-tester', C(1), 'GET', '/me/founding-tester'],
    ['GET /auth/me/ops', OPS, 'GET', '/auth/me/ops'], ['POST /me/carts', C(4), 'POST', '/me/carts', {}]];
  for (const [name, who, m, p, b] of seq) {
    await timed(who, m, p, b);
    const v = []; for (let i = 0; i < N; i++) v.push((await timed(who, m, p, b)).ms);
    report.sequential[name] = { p50: Math.round(pct(v, .5)), p90: Math.round(pct(v, .9)) };
  }
  // App-open burst: 8 clients each fire their home reads at once (48 concurrent requests), 5 rounds.
  const homeReads = i => [['GET', '/me'], ['GET', '/settings'], ['GET', '/me/home-summary'], ['GET', '/notifications?limit=30&role=client'], ['GET', '/me/promotions/home'], ['GET', '/orders']].map(([m, p]) => [C(i), m, p]);
  const burst = [];
  for (let round = 0; round < 5; round++) {
    const t = performance.now();
    const all = await Promise.all(Array.from({ length: 8 }, (_, k) => homeReads(10 + k)).flat().map(([w, m, p]) => timed(w, m, p).then(x => x.ms)));
    burst.push({ wall: performance.now() - t, all });
  }
  const b = burst.flatMap(x => x.all);
  report.burst = { requests: b.length, p50: Math.round(pct(b, .5)), p90: Math.round(pct(b, .9)), max: Math.round(Math.max(...b)), roundWallP50: Math.round(pct(burst.map(x => x.wall), .5)) };
  // Reads during writes: 3 clients add carts in a loop while 3 others read /me and their cart.
  const stopAt = performance.now() + 8000; const reads = [], writes = [];
  const writer = async i => { while (performance.now() < stopAt) writes.push((await timed(C(20 + i), 'POST', '/me/carts', {})).ms); };
  const reader = async i => { while (performance.now() < stopAt) { reads.push((await timed(C(i), 'GET', '/me')).ms); reads.push((await timed(C(i), 'GET', `/me/carts/${carts[i]}`)).ms); } };
  await Promise.all([1, 2, 3].map(writer).concat([1, 2, 3].map(reader)));
  report.mixed = { reads: reads.length, readP50: Math.round(pct(reads, .5)), readP90: Math.round(pct(reads, .9)), readMax: Math.round(Math.max(...reads)), writes: writes.length, writeP50: Math.round(pct(writes, .5)), writeP90: Math.round(pct(writes, .9)) };
  // Request log: ` full=<n> cached=<n>` on requests that loaded the complete store.
  report.completeLoads = api.lines.filter(line => / full=\d/.test(line)).length;
  report.cachedLoads = api.lines.filter(line => / cached=[1-9]/.test(line)).length;
  await api.stop();
  return report;
}
try {
  await fixture();
  console.log(JSON.stringify(await measure()));
} finally { await database.close(); }
