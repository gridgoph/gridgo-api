import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;

/** A Clerk Backend API that answers GET /v1/users/:id only when the test lets it. */
async function fakeClerk(t) {
  const clerk = { calls: 0, status: 200, firstName: 'Fresh', release: null };
  let open = Promise.resolve();
  clerk.hold = () => { open = new Promise(resolve => { clerk.release = resolve; }); };
  const server = http.createServer(async (req, res) => {
    clerk.calls++;
    const id = decodeURIComponent(/\/v1\/users\/([^/?]+)/.exec(req.url)?.[1] || '');
    await open;
    if (clerk.status !== 200) { res.writeHead(clerk.status, { 'Content-Type': 'application/json' }); res.end('{"errors":[]}'); return; }
    const local = id.replace(/^clerk_/, '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'user', id, first_name: clerk.firstName, last_name: 'Person', image_url: null, has_image: false,
      primary_email_address_id: 'email_1', email_addresses: [{ id: 'email_1', object: 'email_address',
        email_address: `${local}@example.invalid`, verification: { status: 'verified' }, linked_to: [] }],
      phone_numbers: [], web3_wallets: [], external_accounts: [], saml_accounts: [],
      public_metadata: {}, private_metadata: {}, unsafe_metadata: {}, created_at: 0, updated_at: 0 }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { clerk.release?.(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  clerk.url = `http://127.0.0.1:${server.address().port}`;
  return clerk;
}

async function setup(t) {
  const db = createDatabase(process.env); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await db.transaction(() => saveStore(db, fixture()));
  const clerk = await fakeClerk(t);
  const api = await apiForTest(t, { CLERK_API_URL: clerk.url });
  const storedName = async () => (await db.query("SELECT name FROM users WHERE id='client'")).rows[0].name;
  return { db, clerk, api, storedName };
}

test('a prompt Clerk answer is copied into the sign-in response as before', { skip }, async t => {
  const { clerk, api, storedName } = await setup(t);
  const me = await api('client', 'GET', '/auth/me');
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.user.name, 'Fresh Person');
  assert.equal(await storedName(), 'Fresh Person');
  assert.equal(clerk.calls, 1);
});

test('sign-in does not wait for a Clerk that has not answered; the copy lands when it does', { skip }, async t => {
  const { clerk, api, storedName } = await setup(t);
  const prompt = await api('client', 'GET', '/auth/me');
  assert.equal(prompt.body.user.name, 'Fresh Person');
  clerk.firstName = 'Later'; clerk.calls = 0; clerk.hold();
  // Two app screens sign in at once while Clerk is silent: one lookup, and
  // both answer from the stored identity with the same access as before.
  const [first, second] = await Promise.all([api('client', 'GET', '/auth/me'), api('client', 'GET', '/auth/me')]);
  for (const me of [first, second]) {
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.deepEqual(me.body, prompt.body);
    assert.equal(me.body.user.name, 'Fresh Person');
  }
  assert.equal(clerk.calls, 1);
  assert.equal(await storedName(), 'Fresh Person');
  clerk.release();
  let name;
  for (let n = 0; n < 400 && (name = await storedName()) !== 'Later Person'; n++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(name, 'Later Person');
  const next = await api('client', 'GET', '/auth/me');
  assert.equal(next.body.user.name, 'Later Person');
});

test('a Clerk error still signs in with the stored identity and never another account', { skip }, async t => {
  const { clerk, api, storedName } = await setup(t);
  clerk.status = 500;
  const me = await api('client', 'GET', '/auth/me');
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.user.id, 'client');
  assert.equal(me.body.user.name, 'client');
  assert.equal(await storedName(), 'client');
  assert.equal((await api('unmapped', 'GET', '/auth/me')).status, 401);
});
