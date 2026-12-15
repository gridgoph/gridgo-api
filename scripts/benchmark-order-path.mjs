/** Destructive. Use an isolated migrated test database. Rebuild the same
 * synthetic history for each revision and check every HTTP response. */
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { database, fixture, startApi } from './perf-production-fixture.mjs';

function clerkHandler(req, res) {
  const id = req.url.split('/').at(-1);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ object: 'user', id, primary_email_address_id: 'primary',
    email_addresses: [{ object: 'email_address', id: 'primary', email_address: id + '@example.test',
      linked_to: [], verification: { object: 'verification', status: 'verified', strategy: 'from_oauth_google' } }],
    phone_numbers: [], web3_wallets: [], external_accounts: [], public_metadata: {}, private_metadata: {},
    unsafe_metadata: {}, created_at: 0, updated_at: 0 }));
}

const firstVisit = [
  ['POST', '/auth/clerk/activate', () => ({}), 200, i => 'signup_' + i],
  ['PUT', '/me/preferences', () => ({ ranking: ['speed', 'quality', 'distance', 'cost'] })],
  ['PATCH', '/me/express-guide', () => ({ action: 'guide_completed' })],
  ['GET', '/me/express-guide'],
  ['GET', '/me/promotions'],
  ['POST', '/devices', i => ({ token: 'benchmark_registration_' + i, platform: 'android' }), 201],
];

function normalize(response) {
  return JSON.parse(JSON.stringify(response, (_, value) => typeof value === 'string'
    ? value.replace(/\b(user|dev)_[a-f0-9]{12}\b/g, '$1_ID')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z/g, 'TIMESTAMP')
    : value));
}

async function run(ref, routes) {
  if (ref) process.env.PERF_SERVER_REF = ref;
  else delete process.env.PERF_SERVER_REF;
  await fixture();
  const api = await startApi({ cwd: process.cwd(), clerkHandler });
  const answers = [];
  try {
    // The first write can queue behind startup maintenance. Prime both servers.
    const prime = await api.request('clerk_perf_client_39', 'POST', '/auth/clerk/activate', {});
    assert.equal(prime.status, 200);
    for (const [method, path, body, expected = 200, subject = i => 'clerk_perf_client_' + i] of routes) {
      for (const count of [1, 8]) {
        const times = await Promise.all(Array.from({ length: count }, async (_, index) => {
          const i = 40 + (count === 1 ? 0 : 1 + index), id = randomUUID();
          const start = performance.now();
          const result = await api.request(subject(i), method, path, body?.(i),
            { 'x-gridgo-role': 'client', 'x-request-id': id });
          const ms = performance.now() - start;
          assert.equal(result.status, expected, path + ' ' + JSON.stringify(result.body).slice(0, 300));
          return { id, ms, answer: normalize(result) };
        }));
        answers.push(times.map(t => t.answer));
        await new Promise(resolve => setTimeout(resolve, 30));
        const logs = times.map(t => api.output.split('\n').find(line => line.includes('request_id=' + t.id)));
        assert.ok(logs.every(Boolean), 'missing request timing for ' + path);
        const full = logs.filter(line => / full=[1-9]/.test(line)).length;
        console.log(ref || 'working', method, path, count, 'mean', Math.round(times.reduce((n,t) => n+t.ms,0)/count),
          'max', Math.round(Math.max(...times.map(t => t.ms))), 'full', full);
        if (!ref) assert.equal(full, 0, path);
      }
    }
    return answers;
  } catch (error) {
    console.error(api.output.slice(-1200));
    throw error;
  } finally { await api.stop(); }
}

try {
  const routes = { visit: firstVisit }[process.argv[2]];
  assert.ok(routes);
  const before = await run(process.env.PERF_BASE || '18f1ffbb2e818c04c430b9687fb4980e468d919a', routes);
  const after = await run(null, routes);
  assert.deepEqual(after, before);
  console.log('All HTTP responses matched');
} finally { await database.close(); }
