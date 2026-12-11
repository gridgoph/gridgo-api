import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';

// gridgo-rider#260: a rider's offer read must be legible in the request log.
// The route is named, and the line carries a one-way caller tag, the offers
// answered, and the caller's live offers the read held but did not answer.
const DATABASE_URL = process.env.DATABASE_URL;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const RIDER = { id: 'rider', clerkUserId: 'clerk_rider', email: 'rider.private@example.invalid',
  name: 'Private Rider Name', phone: '+639170000260' };
const TAG = crypto.createHash('sha256').update(RIDER.id).digest('hex').slice(0, 8);

async function setup(t, env = {}, { secondRider = false } = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  Object.assign(store.users.find(u => u.id === RIDER.id), { email: RIDER.email, name: RIDER.name, phone: RIDER.phone });
  // A second rider, so a reservation can belong to someone else.
  if (secondRider) {
    store.users.push({ ...store.users.find(u => u.id === RIDER.id), id: 'rider2', clerkUserId: 'clerk_rider2', email: 'rider2@example.invalid' });
    store.userRoleMemberships.push({ userId: 'rider2', role: 'rider', createdAt: store.users[0].createdAt });
  }
  store.orders[0].state = 'ready_for_dispatch';
  await db.transaction(() => saveStore(db, store));
  let log = '';
  const api = await apiForTest(t, env, { onOutput: output => { log += output; } });
  const edit = fn => db.transaction(async () => { const s = await loadStore(db); fn(s); await saveStore(db, s); });
  /** The request-log lines for GET /dispatch/offers, once each has been written. */
  const offerLines = async count => {
    const lines = () => log.split('\n').filter(line => / GET \/dispatch\/offers /.test(line));
    for (let n = 0; lines().length < count && n < 200; n++) await new Promise(resolve => setTimeout(resolve, 10));
    return lines();
  };
  return { db, api, edit, offerLines, log: () => log };
}

test('the rider offers read is logged by name with caller tag and offer counts', { skip: !DATABASE_URL }, async t => {
  const { api, offerLines } = await setup(t);
  // Operations' board read runs the scheduler and offers the order to the rider.
  ok(await api('ops', 'GET', '/dispatch/offers'));
  const offers = ok(await api('rider', 'GET', '/dispatch/offers')).offers;
  assert.equal(offers.length, 1);
  const [opsLine, riderLine] = await offerLines(2);
  assert.doesNotMatch(riderLine, /\/:other/);
  assert.match(riderLine, new RegExp(`GET /dispatch/offers 200 \\d+ms request_id=\\S+ .* caller=${TAG} offers=1 offers_not_returned=0$`));
  assert.match(opsLine, /GET \/dispatch\/offers 200 .* caller=[0-9a-f]{8} offers=1 offers_not_returned=0$/);
});

test('a read with no offer logs zero, and a held live offer counts as not returned', { skip: !DATABASE_URL }, async t => {
  const { api, edit, offerLines } = await setup(t, {}, { secondRider: true });
  // No order is ready: the rider's read answers nothing and holds nothing.
  await edit(s => { s.orders[0].state = 'production'; });
  assert.deepEqual(ok(await api('rider', 'GET', '/dispatch/offers')).offers, []);
  assert.match((await offerLines(1))[0], new RegExp(` caller=${TAG} offers=0 offers_not_returned=0$`));
  // The order is offered to the rider, then held: the reservation stays live
  // but the read no longer answers it.
  await edit(s => { s.orders[0].state = 'ready_for_dispatch'; });
  ok(await api('ops', 'GET', '/dispatch/offers'));
  // The scheduler may pick either rider: pin the live reservation to this one.
  await edit(s => { s.orders[0].rescheduleRequest = { status: 'declined' };
    Object.assign(s.orders[0].dispatchOffer, { riderId: RIDER.id, status: 'offered' }); });
  assert.deepEqual(ok(await api('rider', 'GET', '/dispatch/offers')).offers, []);
  assert.match((await offerLines(3))[2], new RegExp(` caller=${TAG} offers=0 offers_not_returned=1$`));
  // Not live for this rider, so not counted: another rider's reservation, a
  // declined or accepted one, and an expired one.
  const offerHeld = change => edit(s => { Object.assign(s.orders[0].dispatchOffer, { riderId: RIDER.id, status: 'offered' }, change(s.orders[0].dispatchOffer)); });
  const cases = [
    ['another rider', () => ({ riderId: 'rider2' })],
    ['declined', () => ({ status: 'declined' })],
    ['accepted', () => ({ status: 'accepted' })],
    ['expired', () => ({ expiresAt: new Date(Date.now() - 1000).toISOString() })],
  ];
  for (const [index, [name, change]] of cases.entries()) {
    await offerHeld(change);
    assert.deepEqual(ok(await api('rider', 'GET', '/dispatch/offers')).offers, []);
    assert.match((await offerLines(4 + index))[3 + index], new RegExp(` caller=${TAG} offers=0 offers_not_returned=0$`), name);
  }
  // A refused read is still named, and carries no fields.
  ok(await api('client', 'GET', '/dispatch/offers'), 403);
  const refused = (await offerLines(8))[7];
  assert.match(refused, /GET \/dispatch\/offers 403 /);
  assert.doesNotMatch(refused, /caller=|offers=|offers_not_returned=/);
});

test('a failure while building the log fields never fails the read', { skip: !DATABASE_URL }, async t => {
  // Make the caller tag throw inside the API process.
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) { const result = next(url, context);
      if (!url.endsWith('/src/server.js')) return result;
      return { ...result, source: String(result.source).replace('function requestLogCallerTag(userId) {',
        'function requestLogCallerTag(userId) { throw new Error("forced_log_field_failure");') }; } });`;
  const { api, offerLines } = await setup(t, { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}` });
  ok(await api('ops', 'GET', '/dispatch/offers'));
  const response = ok(await api('rider', 'GET', '/dispatch/offers'));
  assert.equal(response.offers.length, 1);
  assert.equal(response.offers[0].dispatchOffer.riderId, RIDER.id);
  assert.ok(response.serverTime);
  const [, riderLine] = await offerLines(2);
  assert.match(riderLine, /GET \/dispatch\/offers 200 \d+ms request_id=\S+ .*commit=[\d.]+$/);
  assert.doesNotMatch(riderLine, /caller=|offers=/);
});

test('the offers read log names no person', { skip: !DATABASE_URL }, async t => {
  const { api, offerLines, log } = await setup(t);
  ok(await api('ops', 'GET', '/dispatch/offers'));
  ok(await api('rider', 'GET', '/dispatch/offers'));
  const [, riderLine] = await offerLines(2);
  // The id itself is a word in the line only as part of the path or never.
  assert.doesNotMatch(riderLine.replace('/dispatch/offers', ''), /\brider\b/);
  for (const value of [RIDER.clerkUserId, RIDER.email, RIDER.name, RIDER.phone]) {
    assert.ok(!log().includes(value), `log must not contain ${value}`);
  }
});

test('other routes are logged by their template, never by an id or query', { skip: !DATABASE_URL }, async t => {
  const { api, log } = await setup(t);
  // Production ids are `<prefix>_<hex>` (or UUIDs and Clerk subjects).
  const order = 'ord_9f8e7d6c5b4a';
  await api('client', 'GET', `/orders/${order}/pickup-chat?after=secret_cursor`);
  await api('client', 'GET', '/me/carts/cart_0a1b2c3d4e5f/lines');
  await api('client', 'GET', '/taxonomy/subcategories/business_cards');
  await api('client', 'GET', `/files/file_abc123/download-url`);
  await api('client', 'GET', '/a/b/c/d/e/f/g/h/i');
  await api('client', 'GET', '/catalog/shops/word-shaped?view=secret');
  await api('client', 'GET', '/orders/word-shaped/client-shop-chat');
  await api('client', 'GET', '/files/word-shaped/download-url');
  await api('client', 'GET', '/dispatch/word-shaped/pickup-confirm');
  await api('supplier', 'POST', '/orders/order/transition', { state: 'supplier_accepted' });
  await api('supplier', 'POST', '/orders/order/transition', { state: 'ready_for_dispatch' });
  await api('supplier', 'POST', '/orders/order/transition', { state: 'private-input' });
  const paths = () => log().split('\n').filter(line => line.startsWith('[gridgo-api] GET ')).map(line => line.split(' ')[2]).filter(path => path !== '/health');
  for (let n = 0; (log().match(/POST \/orders\/:id\/transition/g) || []).length < 3 && n < 200; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(paths(), ['/orders/:id/pickup-chat', '/me/carts/:id/lines', '/taxonomy/subcategories/:id', '/files/:id/download-url', '/:other',
    '/catalog/shops/:id', '/orders/:id/client-shop-chat', '/files/:id/download-url', '/dispatch/:id/pickup-confirm']);
  assert.match(log(), /POST \/orders\/:id\/transition .* transition=supplier_accepted/);
  assert.match(log(), /POST \/orders\/:id\/transition .* transition=ready_for_dispatch/);
  assert.doesNotMatch(log(), new RegExp(`${order}|secret_cursor|cart_0a1b|business_cards|file_abc123|word-shaped|private-input`));
});
