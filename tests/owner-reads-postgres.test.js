import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDatabase } from '../src/database.js';
import { loadHotReadStore, saveStore } from '../src/postgres-store.js';
import { seedLegalDocuments } from '../src/legal.js';
import { instrument, setupOrders } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT } from './fixtures/reschedule.js';

const ownerPaths = ['/me/addresses', '/me/deadline-days?subcategoryCode=flyers', '/me/legal/pending',
  '/support-chat/me', '/api/support-chat/me'];
const shopPaths = ['/catalog/shops?categoryCode=marketing_collateral', '/catalog/shops/supplier'];

test('personal reads for a shop teammate preserve full HTTP bodies and avoid global history', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const store = await setupOrders(db);
  store.users.find(row => row.id === 'client').reviewData = true;
  store.users.find(row => row.id === 'supplier').reviewData = true;
  store.shopMemberships.push({ shopId: 'supplier', userId: 'client', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  const home = store.supplierProfiles.find(row => row.userId === 'replacement');
  home.homePrinter = { barangay: 'Current barangay', startedAt: AT };
  store.orders.find(order => order.id === 'unrelated').homePrinterHistory = [
    { supplierId: home.userId, barangay: 'Former barangay', pin: { lat: 7.111, lng: 125.601 } },
  ];
  for (const [id, clientId, point] of [
    ['addr_home', 'client', home.shop], ['addr_former', 'client', { lat: 7.111, lng: 125.601 }],
    ['addr_other', 'other', home.shop],
  ]) store.clientAddresses.push({ id, clientId, point, label: 'Saved', addressLine: 'Davao', version: 1, createdAt: AT, updatedAt: AT });
  store.orders.find(order => order.id === 'z_history').cash = { stage: 'test' };
  await db.transaction(() => saveStore(db, store));
  await seedLegalDocuments(db);
  const thread = (await db.query(`INSERT INTO support_chat_threads(party_user_id, party_role, last_message_at)
    VALUES ('client', 'client', $1), ('other', 'client', $1) RETURNING id, party_user_id`, [AT])).rows;
  for (const { id, party_user_id } of thread) await db.query(`INSERT INTO support_chat_messages
    (thread_id,sender_user_id,sender_role,body,created_at) VALUES ($1,'ops','ops_admin',$2,$3)`, [id, 'Hello ' + party_user_id, AT]);

  const options = { stableFixture: true };
  const full = await parityApiForTest(t, true, Date.parse(AT), options);
  const fast = await parityApiForTest(t, false, Date.parse(AT), { ...options, rejectFullLoad: true });
  for (const path of ownerPaths) {
    for (const headers of [{}, { 'x-gridgo-role': 'client' }]) {
      const expected = await full('client', 'GET', path, null, { raw: true, headers });
      const actual = await fast('client', 'GET', path, null, { raw: true, headers });
      assert.equal(expected.status, 200, path);
      assert.equal(actual.status, expected.status, path);
      assert.equal(actual.body, expected.body, path);
      if (path === '/me/addresses') assert.deepEqual(JSON.parse(actual.body).addresses.map(row => row.point),
        [{ barangay: 'Former barangay' }, { barangay: 'Current barangay' }]);
      if (path === '/support-chat/me') assert.deepEqual(JSON.parse(actual.body).messages.map(m => m.body), ['Hello client']);
    }
  }
  const normal = await parityApiForTest(t, false, Date.parse(AT), options);
  for (const path of ownerPaths) {
    const anon = await fast(null, 'GET', path);
    assert.equal(anon.status, 401, path);
    const shop = { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' }, raw: true };
    const actual = await normal('client', 'GET', path, null, shop);
    const expected = await full('client', 'GET', path, null, shop);
    assert.equal(actual.status, expected.status, path);
    assert.equal(actual.body, expected.body, path);
  }
  await db.query(`INSERT INTO shop_worker_sessions(shop_id,user_id,session_hash,failed_attempts,expires_at,updated_at)
    VALUES ('supplier','client',$1,0,$2,$2)`, [createHash('sha256').update('session_client').digest('hex'), AT]);
  for (const path of [...ownerPaths, ...shopPaths]) {
    const bound = await fast('client', 'GET', path, null, { headers: { 'x-gridgo-role': 'client' } });
    assert.equal(bound.status, 403, path);
    assert.equal(bound.body.error, 'shop_worker_invalid', path);
  }
});

test('shop directory and board hydrate caller membership and approval only once per snapshot', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupOrders(db);
  for (const path of shopPaths) {
    const url = new URL(path, 'http://localhost');
    const trace = instrument(db);
    const store = await loadHotReadStore(trace.db, 'clerk_client', url.pathname, { searchParams: url.searchParams });
    assert.ok(store.users.some(row => row.id === 'client'));
    assert.ok(store.userRoleMemberships.some(row => row.userId === 'client' && row.role === 'client'));
    for (const table of ['user_role_memberships', 'approval_cases']) {
      const reads = trace.queries.filter(q => q.sql.includes('FROM ' + table + ' WHERE user_id = ANY'));
      assert.equal(reads.length, 1, path + ' ' + table);
    }
    const marketUsers = trace.queries.filter(q => q.sql.includes('FROM users WHERE id = ANY'));
    assert.ok(marketUsers.every(q => !q.values[0].includes('client')), 'caller is already mapped in the snapshot');
  }
});
