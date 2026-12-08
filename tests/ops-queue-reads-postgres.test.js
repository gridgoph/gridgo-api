import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, loadStore, saveStore } from '../src/postgres-store.js';
import { setupOrders, instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT } from './fixtures/reschedule.js';

// The Operations dashboard polls GET /ops/product-setup-requests and
// GET /ops/early-access. Both now read the caller's identity (and the setup
// requests) instead of the complete store, with the same answer.
const skip = !process.env.DATABASE_URL;
const at = Date.parse(AT);
const stampAt = () => AT;

async function setupQueues(database) {
  await setupOrders(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    let n = 0;
    for (const [supplierId, status, kind] of [['supplier', 'pending', 'template'], ['replacement', 'pending', 'setup'],
      ['review_supplier', 'pending', 'setup'], ['supplier', 'completed', 'setup'], ['replacement', 'needs_revision', 'template']]) {
      const stamp = new Date(at - (10 - n) * 60000).toISOString();
      store.productSetupRequests.push({ id: `psr_${String(++n).padStart(2, '0')}`, supplierId, kind, status, version: 1,
        note: `Fixture ${n} for Fixture home shop`, fileIds: [], createdAt: stamp, updatedAt: stamp });
    }
    // A home printshop named in request text, and an identity whose default
    // role is client acting through an Operations membership: the response
    // privacy masks the name for that actor.
    store.supplierProfiles = store.supplierProfiles.filter(row => row.userId !== 'replacement');
    store.supplierProfiles.push({ userId: 'replacement', shopName: 'Fixture home shop', contactName: 'Fixture private contact',
      shop: { lat: 7.1, lng: 125.6, label: 'Fixture private address' },
      homePrinter: { barangay: 'Fixture district', street: 'Fixture street', starterApprovedAt: stampAt() }, updatedAt: stampAt() });
    store.users.push({ id: 'client_ops', role: 'client', email: 'client_ops@example.invalid', name: 'Client Operator',
      clerkUserId: 'clerk_client_ops', accountType: 'individual', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'client_ops', role: 'client', createdAt: AT }, { userId: 'client_ops', role: 'ops_admin', createdAt: AT });
    await saveStore(database, store);
  });
  await database.query('DELETE FROM early_access_email_outbox');
  await database.query('DELETE FROM early_access_signups');
  for (const [n, app, status] of [[1, 'customer', 'pending'], [2, 'shop', 'pending'], [3, 'customer', 'granted'], [4, 'customer', 'pending']]) {
    const stamp = new Date(at - n * 60000).toISOString(), granted = status === 'granted';
    await database.query(`INSERT INTO early_access_signups(id,email,app,token,consent_at,created_at,status,shop_name,granted_at,granted_by,opt_in_url)
      VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10)`, [`00000000-0000-4000-8000-00000000000${n}`, `tester${n}@example.invalid`, app,
      String(n).repeat(64), stamp, status, app === 'shop' ? 'Fixture home shop' : null,
      granted ? stamp : null, granted ? 'admin' : null, granted ? 'https://play.google.com/apps/testing/fixture' : null]);
  }
}

const PATHS = ['/ops/product-setup-requests', '/ops/product-setup-requests?status=pending', '/ops/product-setup-requests?status=completed',
  '/ops/early-access', '/ops/early-access?status=pending&limit=1', '/ops/early-access?status=granted', '/ops/early-access?app=shop',
  '/ops/early-access?q=tester2', '/ops/early-access?limit=bad'];
const CALLERS = [null, 'missing', 'client', 'supplier', 'rider', 'ops', 'admin', 'test_ops', 'dual', 'suspended', 'staff', 'client_ops'];
const HEADERS = [{}, { 'x-gridgo-role': 'ops_admin' }, { 'x-gridgo-role': 'super_admin' }, { 'x-gridgo-role': 'supplier' }];

test('the Operations queue reads are targeted and cannot be saved', { skip }, async t => {
  for (const path of ['/ops/product-setup-requests', '/ops/early-access']) assert.equal(isHotReadPath(path), true, path);
  for (const path of ['/ops/early-access/x/grant', '/ops/product-setup-requests/x/decision', '/me/product-setup-requests']) assert.equal(isHotReadPath(path), false, path);
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupQueues(database);
  for (const path of ['/ops/product-setup-requests', '/ops/early-access']) {
    const { db, queries } = instrument(database);
    const store = await loadHotReadStore(db, 'clerk_ops', path, { at: AT });
    assert.ok(!queries.some(q => /\bFROM (notifications|audit_log|orders|location_pings)\b/.test(q.sql)), path);
    assert.equal(store.orders.length, 0, path);
    await assert.rejects(database.transaction(() => saveStore(database, store)), /read-only/);
  }
});

test('Operations queue HTTP bytes equal the complete-store route', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupQueues(database);
  const old = await parityApiForTest(t, true, at, { stableFixture: true });
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true,
    planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
  let count = 0, lists = 0;
  for (const who of CALLERS) for (const headers of HEADERS) for (const path of PATHS) {
    const expected = await old(who, 'GET', path, null, { raw: true, headers });
    const actual = await scoped(who, 'GET', path, null, { raw: true, headers });
    const label = `${who} ${JSON.stringify(headers)} ${path}`;
    assert.equal(actual.status, expected.status, label);
    assert.equal(actual.body, expected.body, label);
    assert.equal(actual.headers.get('cache-control'), expected.headers.get('cache-control'), label);
    if (expected.status === 200) lists++;
    count++;
  }
  assert.ok(lists >= 20, `${lists} answered lists compared`);
  t.diagnostic(`${count} exact HTTP comparisons, ${lists} answered`);
  // The fixture reaches the status filter, and the client identity acting
  // through its Operations membership is answered (compared above).
  const pending = await scoped('ops', 'GET', '/ops/product-setup-requests?status=pending');
  assert.deepEqual(pending.body.requests.map(row => row.id), ['psr_01', 'psr_02', 'psr_03']);
  const acting = await scoped('client_ops', 'GET', '/ops/product-setup-requests', null, { headers: { 'x-gridgo-role': 'ops_admin' } });
  assert.equal(acting.status, 200, JSON.stringify(acting.body));
  assert.ok(acting.body.requests.some(row => row.supplierId === 'replacement'));
});

test('the Operations queue reads answer without the complete store', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupQueues(database);
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true, rejectFullLoad: true });
  for (const path of ['/ops/product-setup-requests?status=pending', '/ops/early-access?status=pending&limit=1']) {
    const response = await scoped('admin', 'GET', path);
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(response.body)}`);
  }
});

// Who the caller is, which role it acts in, review data and review-only views
// are read in the snapshot itself. Anything but a plain operator reads the
// complete graph, which the response projection needs.
test('the Operations queue reads recheck the caller inside their snapshot', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupQueues(database);
  for (const path of ['/ops/product-setup-requests', '/ops/early-access']) {
    const read = (subject, options = {}) => loadHotReadStore(database, subject, path, { at: AT, ...options });
    assert.equal((await read('clerk_ops')).orders.length, 0, `${path}: plain operator`);
    assert.equal((await read('clerk_admin', { role: 'super_admin' })).orders.length, 0, `${path}: plain Super Admin`);
    for (const [label, subject, options, change, undo] of [
      ['client identity acting as Operations', 'clerk_client_ops', { role: 'ops_admin' }],
      ['acting in another role', 'clerk_ops', { role: 'client' }],
      ['review-only operator', 'clerk_test_ops'],
      ['review data marked since the preflight', 'clerk_ops', {}, "UPDATE users SET review_data = true WHERE id = 'ops'", "UPDATE users SET review_data = false WHERE id = 'ops'"],
      ['joined a shop since the preflight', 'clerk_ops', {}, "INSERT INTO shop_memberships(shop_id, user_id, role, status, created_at, updated_at) VALUES ('supplier', 'ops', 'staff', 'active', now(), now())",
        "DELETE FROM shop_memberships WHERE user_id = 'ops'"],
    ]) {
      if (change) await database.query(change);
      try {
        assert.ok((await read(subject, options)).orders.length > 0, `${path}: ${label}`);
      } finally {
        if (undo) await database.query(undo);
      }
    }
  }
});
