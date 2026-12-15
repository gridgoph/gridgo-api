/** Destructive. Use an isolated migrated test database. Rebuild the same
 * synthetic history for each revision and check every HTTP response. */
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { domainClockEnv } from '../tests/fixtures/reschedule-http.js';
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

const supplier = i => 'perf_supplier_' + (i - 40);
const at = '2026-12-16T02:00:00.000Z';
function configureOrders(store) {
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) Object.assign(item, { subcategoryCode: 'document_printing',
    express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor: 300 });
  function media(fileId, ownerId, purpose, type) {
    store.files.push({ fileId, ownerId, purpose, state: 'ready', objectKey: 'private/' + fileId,
      declaredContentType: type, detectedContentType: type, originalFilename: fileId, size: 100,
      createdAt: at, references: [], ...(purpose === 'artwork' ? { detected: { pageCount: 12 }, artworkCheck: { status: 'passed' } } : {}) });
  }
  for (let i = 40; i <= 48; i++) {
    // A different authorized reviewer confirms each transfer.
    store.userRoleMemberships.push({ userId: 'perf_client_' + (i + 30), role: 'ops_admin', createdAt: at });
    media('doc_' + i + '.pdf', 'perf_client_' + i, 'artwork', 'application/pdf');
    media('receipt_' + i + '.jpg', 'perf_client_' + i, 'payment_proof', 'image/jpeg');
  }
  media('benchmark.jpg', 'perf_super', 'payment_qr', 'image/jpeg');
  store.settings.paymentQrFileId = 'benchmark.jpg';
}

function storageHandler(req, res) {
  if (req.url.endsWith('/benchmark.jpg')) {
    res.writeHead(200, { 'Content-Length': '100', 'Content-Type': 'image/jpeg' });
    return res.end(Buffer.alloc(100, 65));
  }
  res.writeHead(req.method === 'HEAD' ? 200 : 404, { 'Content-Length': req.method === 'HEAD' ? '100' : '0', ETag: 'benchmark' });
  res.end();
}

const file = i => ({ fileId: 'doc_' + i + '.pdf', copies: 1, colour: 'bw', paper: 'a4',
  sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] });
const checkout = [
  ['POST', '/express/preview', i => ({ files: [{ fileId: 'perf_art_' + i, paper: 'a4', colourMode: 'auto',
    orientation: 'auto', sides: 'one', layout: 'fit_to_paper' }] }), 202],
  ['POST', '/express/drafts', i => ({ acceptFirst: true, supplierId: supplier(i),
    location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup', files: [file(i)] }), 201],
  ['POST', '/me/carts/:cart/checkout', (_, state) => ({ looksRight: true, expressConfirmation: state.confirmation }), 201],
  ['POST', '/orders/:order/express/accept', () => ({}), 200, i => 'clerk_' + supplier(i), 'supplier'],
  ['GET', '/public/payment-qr', undefined, 200, () => null],
  ['POST', '/orders/:order/express/pay/start', () => ({})],
  ['POST', '/orders/:order/express/pay', i => ({ method: 'qr_ph', reference: 'PERF-' + i, proofFileId: 'receipt_' + i + '.jpg' })],
  ['POST', '/orders/:order/payments/initial/confirm', () => ({}), 200, i => 'clerk_perf_client_' + (i + 30), 'ops_admin'],
];

const shop = [
  checkout.find(([,path]) => path.endsWith('/express/accept')),
  ['POST', '/orders/:delivery/transition', () => ({ state: 'out_for_delivery' }), 200,
    i => 'clerk_perf_rider_' + (i - 40), 'rider'],
  ['GET', '/dispatch/:delivery/location', undefined, 200, i => 'clerk_perf_client_' + (i - 40)],
];

async function prepareShop(states) {
  await database.transaction(async () => {
    const store = await loadStore(database);
    let sequence = 0;
    for (let i = 40; i <= 48; i++) {
      const rider = 'perf_rider_' + (i - 40);
      const delivery = store.orders.find(row => row.id === 'perf_order_' + (i - 40));
      Object.assign(delivery, { state: 'picked_up', riderId: rider, pickupChecklist: { status: 'passed' } });
      store.approvalCases.push({ id: 'approval_' + rider, userId: rider, kind: 'rider', status: 'approved',
        version: 1, applicationRevision: 1, createdAt: at, updatedAt: at });
      const post = (path, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(path, 'http://localhost'),
        store, user: store.users.find(row => row.id === 'perf_client_' + i), readBody: async () => body,
        id: prefix => prefix + '_prepared_' + ++sequence, now: () => at });
      const { body: draft } = await post('/express/drafts', checkout[1][2](i));
      const placed = await post('/me/carts/' + draft.cartId + '/checkout', { looksRight: true, expressConfirmation: draft.confirmation });
      states[i] = { orderId: placed.body.order.id, delivery: delivery.id };
    }
    await saveStore(database, store);
    await database.query("UPDATE location_pings SET at=$1::timestamptz - position * interval '1 second'", [at]);
  });
}

function normalize(response) {
  // Random cart IDs enter the confirmation and approval digest. The fixed
  // domain clock also ties every action, with a random UUID as the tiebreak.
  return JSON.parse(JSON.stringify(response, (key, value) => {
    if (key === 'actions' && Array.isArray(value)) return [...value].sort((a,b) =>
      (a.at + a.action + a.actor?.userId).localeCompare(b.at + b.action + b.actor?.userId));
    if (typeof value === 'string' && ['confirmation','snapshotSha256'].includes(key) && /^[a-f0-9]{64}$/.test(value)) return 'DIGEST';
    if (key === 'description' && typeof value === 'string' && /^[0-9a-f]{400}$/.test(value)) return 'FIXTURE_PADDING';
    return typeof value === 'string'
    ? value.replace(/\b([a-z]+)_[a-f0-9]{12}\b/g, '$1_ID')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z/g, 'TIMESTAMP')
      .replace(/GG-(\d{8})-[A-F0-9]{12}/g, 'GG-$1-ID')
      .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, 'UUID')
    : value;
  }));
}

async function run(ref, routes) {
  if (ref) process.env.PERF_SERVER_REF = ref;
  else delete process.env.PERF_SERVER_REF;
  const ordering = routes !== firstVisit;
  await fixture(ordering ? configureOrders : undefined);
  const states = Array.from({ length: 49 }, () => ({}));
  if (routes === shop) await prepareShop(states);
  const api = await startApi({ cwd: process.cwd(), clerkHandler, storageHandler,
    env: { GRIDGO_LIFECYCLE_INTERVAL_MS: '3600000', ...(ordering ? domainClockEnv(at) : {}) } });
  const answers = [];
  try {
    // The first write can queue behind startup maintenance. Prime both servers.
    const prime = await api.request('clerk_perf_client_39', 'POST', '/auth/clerk/activate', {});
    assert.equal(prime.status, 200);
    for (const [method, path, body, expected = 200, subject = i => 'clerk_perf_client_' + i, role = 'client'] of routes) {
      for (const count of [1, 8]) {
        const times = await Promise.all(Array.from({ length: count }, async (_, index) => {
          const i = 40 + (count === 1 ? 0 : 1 + index), id = randomUUID();
          const start = performance.now();
          const state = states[i];
          const url = path.replace(':cart', state.cartId).replace(':order', state.orderId).replace(':delivery', state.delivery);
          const result = await api.request(subject(i), method, url, body?.(i, state),
            { 'x-gridgo-role': role, 'x-request-id': id });
          const ms = performance.now() - start;
          assert.equal(result.status, expected, path + ' ' + JSON.stringify(result.body).slice(0, 300));
          if (result.body.cartId) Object.assign(state, result.body);
          if (result.body.order) state.orderId = result.body.order.id;
          return { id, ms, answer: normalize(result) };
        }));
        answers.push(times.map(t => t.answer));
        await new Promise(resolve => setTimeout(resolve, 30));
        const logs = times.map(t => api.output.split('\n').find(line => line.includes('request_id=' + t.id)));
        assert.ok(logs.every(Boolean), 'missing request timing for ' + path);
        // Shop acceptance is a prerequisite for payment. Its timings belong
        // to the separate shop benchmark.
        if (routes === checkout && path.endsWith('/express/accept')) continue;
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
  const routes = { visit: firstVisit, checkout, shop }[process.argv[2]];
  assert.ok(routes);
  const before = await run(process.env.PERF_BASE || '18f1ffbb2e818c04c430b9687fb4980e468d919a', routes);
  const after = await run(null, routes);
  assert.deepEqual(after, before);
  console.log('All HTTP responses matched');
} finally { await database.close(); }
