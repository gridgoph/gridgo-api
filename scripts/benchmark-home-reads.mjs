/** Destructive. Run only against a private migrated test DB. PERF_SERVER_REF
 * selects a Git baseline. Reproduce the six route counts from 15 Dec with
 * synthetic roles and overlapping Home requests, without replaying user data. */
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { database, fixture, startApi } from './perf-production-fixture.mjs';
import { ensureExpressPreview } from '../src/express-print.js';

const preview = '/express/preview';
const paths = ['/me', '/me/home-summary', '/me/promotions/home', '/featured-prints', '/me/express-guide', preview];
const input = i => ({ fileId: 'perf_art_' + i, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper' });
const p95 = values => +values.sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1].toFixed(1);

async function prepare() {
  await fixture();
  await database.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
      VALUES ('perf_supplier_1','perf_client_2','staff','active',now(),now());
    INSERT INTO user_role_memberships(user_id,role,created_at) VALUES ('perf_client_2','rider',now());
    UPDATE platform_settings SET settings = settings || '{"featuredPrints":{"version":1,"catalogItemIds":["perf_item_1_0"]}}'`);
  const { rows: [{ settings }] } = await database.query('SELECT settings FROM platform_settings');
  for (const i of [1, 2]) {
    const file = { state: 'ready', purpose: 'artwork', detectedContentType: 'image/png' };
    const at = new Date().toISOString();
    const { analysis } = ensureExpressPreview({ settings }, file, input(i), 'documents', at);
    Object.assign(analysis, { status: 'ready', completedAt: at, outputFileId: 'output_' + i, pages: [{ page: 1, strongColourBps: 0 }] });
    await database.query('UPDATE files SET data = data || $1::jsonb WHERE file_id=$2',
      [JSON.stringify({ colourAnalyses: file.colourAnalyses }), input(i).fileId]);
  }
}

async function measure(api) {
  const rows = [];
  async function request(i, path, files = [input(i)], expected = 200) {
    const post = path === preview;
    const id = randomUUID();
    const start = performance.now();
    const { status, body } = await api.request('clerk_perf_client_' + i, post ? 'POST' : 'GET', path,
      post ? { files } : undefined, { 'x-gridgo-role': 'client', 'x-request-id': id });
    const elapsed = performance.now() - start;
    assert.equal(status, expected, path + ' ' + JSON.stringify(body));
    if (post && expected === 200) assert.equal(body.files[0].status, 'ready');
    rows.push({ path: expected === 202 ? 'enqueue' : path, elapsed, id });
  }
  for (const i of [1, 2]) for (const path of paths) await request(i, path);
  rows.length = 0;
  // 58 profiles, 38 summaries, 36 promotions, 38 featured, 37 guides.
  // A linked client reproduces the frequent team fallback on the old server.
  for (let round = 0; round < 38; round++) {
    // Vary the snapshot 30 times, the observed number of Home cache misses.
    if (round % 5 !== 0) await database.transaction(() => database.query(
      "UPDATE client_profiles SET updated_at=now() WHERE user_id='perf_client_1'"));
    const i = round < 3 ? 1 : 2;
    const burst = [request(i, '/me'), request(i, '/me/home-summary'), request(i, '/featured-prints')];
    if (round < 36) burst.push(request(i, '/me/promotions/home'));
    if (round < 37) burst.push(request(i, '/me/express-guide'));
    if (round < 20) burst.push(request(i, '/me'));
    // 10 validation failures, 3 polls and 2 actual preparations (writes).
    if (round < 10) burst.push(request(1, preview, [], 400));
    if ([11, 17, 27].includes(round)) burst.push(request(1, preview));
    if (round === 13 || round === 25) {
      const orientation = round === 13 ? 'portrait' : 'landscape';
      burst.push(request(1, preview, [{ ...input(1), orientation }], 202));
    }
    await Promise.all(burst);
  }
  return rows;
}

try {
  await prepare();
  const api = await startApi({ cwd: process.cwd() });
  const rows = await measure(api).finally(() => api.stop());
  const log = new Map();
  for (const line of api.output.split('\n')) {
    const id = line.match(/request_id=(\S+)/)?.[1];
    if (id) log.set(id, line);
  }
  for (const path of [...paths, 'enqueue', 'reads', 'all']) {
    const group = rows.filter(r => path === 'all' || (path === 'reads' ? r.path !== 'enqueue' : r.path === path));
    const lines = group.map(r => log.get(r.id));
    const times = group.map(r => r.elapsed);
    assert.ok(lines.every(Boolean), 'missing timing for ' + path);
    const phase = key => lines.map(line => Number(line.split(' ' + key + '=')[1]?.split(' ')[0] || 0));
    const count = key => phase(key).reduce((a, b) => a + b, 0);
    console.log(JSON.stringify({ path, n: times.length, full: count('full'), cached: count('cached'),
      loadP95: p95(phase('load')), lockP95: p95(phase('lock')), httpP95: p95(times), over500: times.filter(t => t > 500).length }));
  }
} finally { await database.close(); }
