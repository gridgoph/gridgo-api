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
  const clerk = { calls: 0, answered: 0, status: 200, firstName: 'Fresh', release: null, gates: [] };
  let open = Promise.resolve();
  clerk.hold = () => { open = new Promise(resolve => { clerk.release = resolve; }); };
  // Holds only the next lookup; later lookups answer at once.
  clerk.holdNext = () => { let release; clerk.gates.push(new Promise(resolve => { release = resolve; })); return () => release(); };
  const server = http.createServer(async (req, res) => {
    clerk.calls++;
    const id = decodeURIComponent(/\/v1\/users\/([^/?]+)/.exec(req.url)?.[1] || '');
    const gate = clerk.gates.shift();
    await (gate || open);
    clerk.answered++;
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
  t.after(() => { clerk.release?.(); clerk.gates.length = 0; server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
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

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what) {
  for (let n = 0; n < 400; n++) { if (await check()) return; await pause(25); }
  assert.fail(`timed out waiting for ${what}`);
}

test('a timed-out lookup still answers with the account standing at the moment of answering', { skip }, async t => {
  const { db, clerk, api } = await setup(t);
  assert.equal((await api('client', 'GET', '/auth/me')).body.user.accountStatus, 'active');
  clerk.firstName = 'Changed'; clerk.hold();
  const pending = api('client', 'GET', '/auth/me');
  await until(() => clerk.calls === 2, 'the Clerk lookup');
  await db.query(`UPDATE users SET account_status='suspended', account_status_reason='Standing check', account_status_at=$1, account_status_by='ops' WHERE id='client'`, [new Date().toISOString()]);
  const me = await pending;
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.user.accountStatus, 'suspended');
  assert.equal(me.body.user.accountStatusReason, 'Standing check');
  // Only the display copy may be older than the answer.
  assert.equal(me.body.user.name, 'Fresh Person');
});

test('a late Clerk answer is dropped when the row was re-linked to another Clerk subject', { skip }, async t => {
  const { db, clerk, api, storedName } = await setup(t);
  await api('client', 'GET', '/auth/me');
  const before = (await db.query("SELECT name, email FROM users WHERE id='client'")).rows[0];
  clerk.firstName = 'Previous'; clerk.hold();
  const me = await api('client', 'GET', '/auth/me');
  assert.equal(me.body.user.name, 'Fresh Person');
  await db.query("UPDATE users SET clerk_user_id='clerk_relinked' WHERE id='client'");
  clerk.release();
  await until(() => clerk.answered === 2, 'the late Clerk answer');
  await pause(1500);
  assert.deepEqual((await db.query("SELECT name, email, clerk_user_id FROM users WHERE id='client'")).rows[0],
    { ...before, clerk_user_id: 'clerk_relinked' });
  assert.equal(await storedName(), 'Fresh Person');
});

test('a stalled Clerk lookup is abandoned after its limit; the next sign-in asks again and the stale answer never lands', { skip }, async t => {
  const { clerk, api, storedName } = await setup(t);
  await api('client', 'GET', '/auth/me');
  const releaseStalled = clerk.holdNext();
  const started = Date.now();
  assert.equal((await api('client', 'GET', '/auth/me')).body.user.name, 'Fresh Person');
  // Within the limit, sign-ins share the one lookup.
  assert.equal((await api('client', 'GET', '/auth/me')).body.user.name, 'Fresh Person');
  assert.equal(clerk.calls, 2);
  await pause(Math.max(0, started + 5_300 - Date.now()));
  clerk.firstName = 'New';
  const fresh = await api('client', 'GET', '/auth/me');
  assert.equal(clerk.calls, 3);
  assert.equal(fresh.body.user.name, 'New Person');
  assert.equal(await storedName(), 'New Person');
  clerk.firstName = 'Stale';
  releaseStalled();
  await until(() => clerk.answered === 3, 'the stalled Clerk answer');
  await pause(1500);
  assert.equal(await storedName(), 'New Person');
});
