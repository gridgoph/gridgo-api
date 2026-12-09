/** Destructive synthetic benchmark. Run ONLY against a private migrated test DB.
 * DATABASE_URL=..._test node scripts/benchmark-shop-routes.mjs
 * PERF_SERVER_REF=origin/dev ... runs the API source of that ref (loaded from Git).
 * On the production-sized fixture, times the reads the shop app makes (and the
 * client cart writes), one at a time and while other shops and clients work,
 * and counts the complete-store loads each route still makes.
 */
import { database, fixture, startApi } from './perf-production-fixture.mjs';

const N = Number(process.env.SAMPLES || 15);
const S = i => `clerk_perf_supplier_${i}`, C = i => `clerk_perf_client_${i}`;
const shop = { 'x-gridgo-role': 'supplier' };
const pct = (v, p) => { const s = [...v].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]); };

async function measure() {
  const api = await startApi({ cwd: process.cwd() });
  async function timed(who, method, path, body, headers) {
    const t = performance.now(); const r = await api.request(who, method, path, body, headers); const ms = performance.now() - t;
    if (r.status >= 400) throw new Error(`${method} ${path} ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    return { ms, r };
  }
  const orderOf = i => `perf_order_${i}`; // perf_order_i belongs to perf_supplier_(i % 17)
  const shopReads = s => [
    ['GET /jobs', '/jobs'], ['GET /orders', '/orders'], ['GET /orders/:id', `/orders/${orderOf(s)}`],
    ['GET /me/supplier-profile', '/me/supplier-profile'], ['GET /me/shop-status', '/me/shop-status'], ['GET /me/shop-hours', '/me/shop-hours'],
    ['GET /me/shop-money', '/me/shop-money'], ['GET /me/shop-failures', '/me/shop-failures'], ['GET /me/reschedule-requests', '/me/reschedule-requests'],
    ['GET /me/performance', '/me/performance'], ['GET /me/production-lapses', '/me/production-lapses'], ['GET /me/reviews', '/me/reviews'],
    ['GET /me/shop-leaderboard', '/me/shop-leaderboard'], ['GET /me/supplier-readiness', '/me/supplier-readiness'], ['GET /me/supplier-services', '/me/supplier-services'],
    ['GET /me/catalog-items', '/me/catalog-items'], ['GET /me/payout-account', '/me/payout-account'], ['GET /me/shop-chats', '/me/shop-chats'],
    ['GET /me/home-printer', '/me/home-printer'], ['GET /me/shop-team', '/me/shop-team'], ['GET /me/supplier-verification', '/me/supplier-verification'],
    ['GET /supplier-services', '/supplier-services'], ['GET /me/product-types', '/me/product-types'], ['GET /me/legal/pending', '/me/legal/pending'],
    ['GET /orders/:id/pickup-chat', `/orders/${orderOf(s)}/pickup-chat`], ['GET /orders/:id/client-shop-chat', `/orders/${orderOf(s)}/client-shop-chat`],
  ];
  const report = { label: process.env.PERF_LABEL, sequential: {}, skipped: {}, mixed: {} };
  for (const [name, path] of shopReads(0)) {
    try { await timed(S(0), 'GET', path, undefined, shop); } catch (e) { report.skipped[name] = e.message.slice(0, 120); continue; }
    const v = []; for (let i = 0; i < N; i++) v.push((await timed(S(0), 'GET', path, undefined, shop)).ms);
    report.sequential[name] = { p50: pct(v, .5), p90: pct(v, .9) };
  }
  // Cart writes, one at a time.
  const cart = (await timed(C(1), 'POST', '/me/carts', {})).r.body.cart.id;
  const v = []; for (let i = 0; i < N; i++) v.push((await timed(C(2), 'POST', '/me/carts', {})).ms);
  report.sequential['POST /me/carts'] = { p50: pct(v, .5), p90: pct(v, .9) };
  const cartRead = []; for (let i = 0; i < N; i++) cartRead.push((await timed(C(1), 'GET', `/me/carts/${cart}`)).ms);
  report.sequential['GET /me/carts/:id'] = { p50: pct(cartRead, .5), p90: pct(cartRead, .9) };
  // Under load: 6 shops poll their home reads while 3 clients create carts.
  const ok = shopReads(0).filter(([name]) => report.sequential[name]).slice(0, 8);
  const stopAt = performance.now() + 8000; const reads = [], writes = [];
  const writer = async i => { while (performance.now() < stopAt) writes.push((await timed(C(20 + i), 'POST', '/me/carts', {})).ms); };
  const reader = async s => { while (performance.now() < stopAt) for (const [, p] of ok) reads.push((await timed(S(s), 'GET', p.replace('perf_order_0', orderOf(s)), undefined, shop)).ms); };
  await Promise.all([1, 2, 3].map(writer).concat([0, 1, 2, 3, 4, 5].map(reader)));
  report.mixed = { reads: reads.length, readP50: pct(reads, .5), readP90: pct(reads, .9), writes: writes.length, writeP50: pct(writes, .5), writeP90: pct(writes, .9) };
  // Complete-store loads per route label, from the request log (` full=<n>`).
  const full = {};
  for (const line of api.lines) { const m = /^\[gridgo-api\] (\S+) (\S+) .* full=(\d+)/.exec(line); if (m) full[`${m[1]} ${m[2]}`] = (full[`${m[1]} ${m[2]}`] || 0) + 1; }
  report.completeLoadRequests = full;
  await api.stop();
  return report;
}
try {
  await fixture();
  console.log(JSON.stringify(await measure(), null, 1));
} finally { await database.close(); }
