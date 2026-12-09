/** Destructive synthetic benchmark. Run ONLY against a private migrated test DB.
 * DATABASE_URL=..._test node scripts/benchmark-complete-store-cache.mjs
 * PERF_SERVER_REF=origin/dev ... runs the API source of that ref (loaded from Git).
 * Builds a fixture sized like production on 9 Dec 2026 (row counts and widths:
 * 115 users, 56 orders of ~7 KB, 11.4k notifications, 4.3k audit rows, 1.5k
 * pings, 1.1k files, 689 devices, 6.8k push outbox rows), then reports request
 * timings for common reads one at a time, an app-open burst (8 clients x 6
 * reads at once) and reads while other clients write. JWTs are signed locally.
 */
import './assert-test-database.mjs';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { seedReferenceData } from '../src/seed.js';
import { resetDatabase } from '../tests/fixtures/reset-database.js';
import { fixture as committedOrderFixture } from '../tests/fixtures/reschedule.js';

const database = createDatabase(process.env);
const pad = n => crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
async function fixture() {
  await resetDatabase(database, 'TRUNCATE users, platform_settings RESTART IDENTITY CASCADE');
  await seedReferenceData(database);
  const at = new Date().toISOString();
  const ex = committedOrderFixture();
  await database.transaction(async () => {
    const store = await loadStore(database);
    const add = (id, role, extra = {}) => {
      store.users.push({ id, clerkUserId: `clerk_${id}`, email: `${id}@example.test`, name: id, role, createdAt: at,
        ...(role === 'client' ? { accountType: 'individual' } : {}), ...(['supplier','rider'].includes(role) ? { verificationStatus: 'approved' } : {}), ...extra });
      store.userRoleMemberships.push({ userId: id, role, createdAt: at });
      if (role === 'client') store.clientProfiles.push({ userId: id, clientKind: 'personal', updatedAt: at });
    };
    add('perf_ops', 'ops_admin'); add('perf_super', 'super_admin'); add('perf_ops2', 'ops_admin');
    for (let i = 0; i < 85; i++) add(`perf_client_${i}`, 'client');
    for (let i = 0; i < 10; i++) add(`perf_rider_${i}`, 'rider');
    const subcategory = store.taxonomy.subcategories.find(row => row.categoryCode === ex.supplierServices[0].categoryCode).code;
    for (let s = 0; s < 17; s++) {
      const sid = `perf_supplier_${s}`; add(sid, 'supplier');
      store.supplierProfiles.push({ ...ex.supplierProfiles[0], userId: sid, shopName: `Shop ${s}` });
      store.approvalCases.push({ ...ex.approvalCases[0], id: `perf_case_${s}`, userId: sid });
      store.supplierServices.push({ ...ex.supplierServices[0], id: `perf_service_${s}`, supplierId: sid });
      store.supplierServiceFileFormats.push({ supplierServiceId: `perf_service_${s}`, formatCode: 'pdf' });
      for (let i = 0; i < 5; i++) {
        store.files.push({ ...ex.files[0], fileId: `perf_photo_${s}_${i}`, ownerId: sid, objectKey: `private/perf_photo_${s}_${i}` });
        store.catalogItems.push({ ...ex.catalogItems[0], id: `perf_item_${s}_${i}`, supplierId: sid, supplierServiceId: `perf_service_${s}`, subcategoryCode: subcategory, sortOrder: i, description: pad(400) });
        store.catalogItemPhotos.push({ catalogItemId: `perf_item_${s}_${i}`, fileId: `perf_photo_${s}_${i}`, sortOrder: 0, createdAt: at });
      }
    }
    const committed = ex.orders[0];
    const ahead = new Date(Date.parse(at) + 7 * 86400000).toISOString();
    for (let i = 0; i < 56; i++) {
      const sid = `perf_supplier_${i % 17}`, cid = `perf_client_${i % 30}`;
      store.orders.push({ ...structuredClone(committed), id: `perf_order_${i}`, clientId: cid, supplierId: sid, commercialCommittedAt: at, readyBy: ahead,
        createdAt: at, updatedAt: at, title: `Order ${i}`, specialInstructions: pad(4500),
        timeline: Array.from({ length: 12 }, (_, k) => ({ at, state: 'production', by: sid, note: pad(80) })) });
      store.orderJobs.push({ ...ex.orderJobs[0], id: `perf_job_${i}`, orderId: `perf_order_${i}`, supplierId: sid, state: 'production' });
      store.orderLineItems.push({ ...ex.orderLineItems[0], id: `perf_line_${i}`, jobId: `perf_job_${i}`, orderId: `perf_order_${i}`,
        sourceCatalogItemId: `perf_item_${i % 17}_0`, sourceSupplierServiceId: `perf_service_${i % 17}` });
    }
    for (let i = 0; i < 1133; i++) store.files.push({ ...ex.files[0], fileId: `perf_art_${i}`, ownerId: `perf_client_${i % 85}`, purpose: 'artwork', objectKey: `private/perf_art_${i}`, originalFilename: `artwork-${i}-${pad(40)}.pdf`, savedAt: at, note: pad(500) });
    for (let i = 0; i < 689; i++) store.deviceTokens.push({ id: `perf_device_${i}`, userId: `perf_client_${i % 85}`, token: `tok_${i}_${pad(150)}`, platform: 'android', createdAt: at, updatedAt: at });
    await saveStore(database, store);
  });
  const users = `(ARRAY(SELECT id FROM users ORDER BY id))`;
  await database.query(`INSERT INTO notifications(id,user_id,type,created_at,position,data)
    SELECT 'perf_notice_'||i,(${users})[1+(i % 115)],'general',now()-i*interval '1 minute',i,jsonb_build_object('title','Notice title','body',(SELECT string_agg(md5(i::text||g::text),'') FROM generate_series(1,6) g)) FROM generate_series(1,11414) i`);
  await database.query(`INSERT INTO audit_log(id,at,action,actor_id,position,data)
    SELECT 'perf_audit_'||i,now()-i*interval '1 minute','benchmark.history','perf_ops',i,jsonb_build_object('detail',jsonb_build_object('before',(SELECT string_agg(md5(i::text||g::text),'') FROM generate_series(1,9) g),'after',(SELECT string_agg(md5(g::text||i::text),'') FROM generate_series(1,9) g))) FROM generate_series(1,4273) i`);
  await database.query(`INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
    SELECT 'perf_ping_'||i,'perf_order_'||(i%56),'perf_rider_'||(i%10),7,125,now()-i*interval '1 second',i FROM generate_series(1,1518) i`);
  await database.query(`INSERT INTO notification_push_outbox(notification_id,device_id,user_id,status)
    SELECT 'perf_notice_'||i,'perf_device_'||(i%689),(SELECT user_id FROM device_tokens WHERE id='perf_device_'||(i%689)),'delivered' FROM generate_series(1,6806) i`);
  await database.query('ANALYZE');
}
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const issuer = 'https://benchmark.clerk.accounts.dev', party = 'http://localhost:19006';
function token(subject) {
  const now = Math.floor(Date.now() / 1000);
  const parts = [Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'perf' })).toString('base64url'), Buffer.from(JSON.stringify({ iss: issuer, sub: subject, sid: `sess_${subject}`, azp: party, iat: now - 5, nbf: now - 5, exp: now + 3600 })).toString('base64url')];
  const payload = parts.join('.');
  return `${payload}.${crypto.sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')}`;
}
async function freePort() { const s = net.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening'); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
async function startApi({ cwd } = {}) {
  const port = Number(process.env.PERF_PORT) || await freePort();
  const clerk = http.createServer((req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"errors":[{"code":"not_found"}]}'); });
  clerk.listen(0, '127.0.0.1'); await once(clerk, 'listening');
  const storage = http.createServer((req, res) => { res.writeHead(req.method === 'HEAD' ? 200 : 404, { 'Content-Length': req.method === 'HEAD' ? '100' : '0', ETag: 'benchmark' }); res.end(); });
  storage.listen(0, '127.0.0.1'); await once(storage, 'listening');
  const hook = `import { registerHooks } from 'node:module'; import { execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { relative } from 'node:path';
    registerHooks({load(url, context, next) { if (!url.startsWith('file:')) return next(url,context);
      const path = relative(process.cwd(), fileURLToPath(url)); if (!path.startsWith('src/') || !path.endsWith('.js')) return next(url,context);
      return {format:'module',source:execFileSync('git', ['show', process.env.PERF_SERVER_REF + ':' + path], {encoding:'utf8'}),shortCircuit:true}; }});`;
  const args = [...(process.env.PERF_SERVER_REF ? ['--import', `data:text/javascript,${encodeURIComponent(hook)}`] : []), 'src/server.js'];
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', CLERK_SECRET_KEY: 'test-only-placeholder', CLERK_ISSUER: issuer, CLERK_AUTHORIZED_PARTIES: party, CLERK_JWT_KEY: publicKey.export({ type: 'spki', format: 'pem' }), CLERK_API_URL: `http://127.0.0.1:${clerk.address().port}`, GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS: '0', GRIDGO_FCM_SERVICE_ACCOUNT_FILE: '', GRIDGO_APNS_KEY_FILE: '',
    MINIO_ENDPOINT: `http://127.0.0.1:${storage.address().port}`, MINIO_PUBLIC_URL: 'https://storage.example.invalid', MINIO_ACCESS_KEY: 'benchmark', MINIO_SECRET_KEY: 'benchmark-test-only', MINIO_BUCKET: 'benchmark' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const api = { port, child, output: '', lines: [] };
  const onData = chunk => { api.output += chunk; for (const l of String(chunk).split('\n')) if (l.startsWith('[gridgo-api]')) api.lines.push(l); };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  for (let i = 0; ; i++) {
    if (child.exitCode != null || i > 400) throw new Error(`API startup failed: ${api.output}`);
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise(r => setTimeout(r, 1500));
  api.request = async (subject, method, path, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(subject ? { Authorization: `Bearer ${token(subject)}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), 'Idempotency-Key': crypto.randomUUID(), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  api.stop = async () => { if (child.exitCode == null && child.signalCode == null) { child.kill('SIGTERM'); await once(child, 'exit'); } await new Promise(r => clerk.close(r)); await new Promise(r => storage.close(r)); };
  return api;
}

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
