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
  await db.query('TRUNCATE legal_documents CASCADE');
  await seedLegalDocuments(db);
  await db.query(`INSERT INTO legal_versions(id, document_id, version, audience, effective_at, placeholder, material, snapshot)
    SELECT doc || '-' || v, doc, v, audience, $1, false, material, '{}' FROM (VALUES
      ('terms-of-service',2,'all',true), ('terms-of-service',3,'all',false),
      ('privacy-notice',2,'all',true), ('privacy-notice',3,'all',false),
      ('age-policy',2,'supplier',true), ('supplier-agreement',2,'client',true)
    ) AS revisions(doc,v,audience,material)`, [AT]);
  await db.query(`INSERT INTO legal_acceptances(id,user_id,version_id,method,app,device,purpose)
    SELECT 'accepted-' || version_id,'client',version_id,'checkbox','client','fixture',purpose FROM (VALUES
      ('terms-of-service-1','document'), ('privacy-notice-2','enrollment'), ('cookie-notice-1','document')
    ) AS accepted(version_id,purpose)`);
  const thread = (await db.query(`INSERT INTO support_chat_threads(party_user_id, party_role, last_message_at)
    VALUES ('client', 'client', $1), ('other', 'client', $1) RETURNING id, party_user_id`, [AT])).rows;
  for (const { id, party_user_id } of thread) await db.query(`INSERT INTO support_chat_messages
    (thread_id,sender_user_id,sender_role,body,created_at) VALUES ($1,'ops','ops_admin',$2,$3)`, [id, 'Hello ' + party_user_id, AT]);

  const options = { stableFixture: true };
  const full = await parityApiForTest(t, true, Date.parse(AT), options);
  const fast = await parityApiForTest(t, false, Date.parse(AT), { ...options, rejectFullLoad: true });
  const normal = await parityApiForTest(t, false, Date.parse(AT), options);
  // Stop the APIs before truncation so their work cannot deadlock with it.
  t.after(async () => {
    try {
      await db.query('TRUNCATE legal_documents CASCADE');
      await seedLegalDocuments(db);
    } finally { await db.close(); }
  });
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
      if (path === '/me/legal/pending') {
        const legal = JSON.parse(actual.body);
        assert.equal(legal.blocking, true);
        assert.deepEqual(legal.pending.map(doc => doc.id), ['supplier-agreement-2', 'terms-of-service-3']);
        assert.deepEqual(legal.notices.map(doc => doc.id), ['acceptable-use-1', 'privacy-notice-3']);
      }
    }
  }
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

test('address privacy probes only matching pickups and snapshots as unrelated order history grows', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const store = await setupOrders(db);
  store.shopMemberships.push({ shopId: 'supplier', userId: 'client', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  store.supplierProfiles.find(row => row.userId === 'replacement').homePrinter = { barangay: 'Residential shop', startedAt: AT };
  const point = { lat: 7.123, lng: 125.456 };
  store.clientAddresses.push({ id: 'saved', clientId: 'client', point, label: 'Saved', addressLine: 'Davao', version: 1, createdAt: AT, updatedAt: AT });
  await db.transaction(() => saveStore(db, store));
  const snapshot = JSON.stringify({ homePrinterHistory: [{ supplierId: 'supplier', pin: point, barangay: 'Former home' }] });
  await db.query(`INSERT INTO orders(id,client_id,state,created_at,updated_at,position,supplier_id,pickup_lat,pickup_lng,pickup_label,data)
    VALUES ('legacy_home','other','completed',$1,$1,501,'replacement',$2,$3,'Old pickup','{}'),
           ('former_home','other','completed',$1,$1,502,'supplier',NULL,NULL,NULL,$4),
           ('removed_home','other','completed',$1,$1,503,'supplier',NULL,NULL,NULL,$4)`, [AT, point.lat, point.lng, snapshot]);
  await db.query("INSERT INTO order_removals VALUES ('removed_home',$1,'ops','fixture')", [AT]);
  await db.query(`INSERT INTO orders(id,client_id,state,created_at,updated_at,position,supplier_id,pickup_lat,pickup_lng,pickup_label,data)
    SELECT 'unrelated_pin_' || i,'other','completed',$1,$1,i+1000,'replacement',8+i*0.00001,125,'Pickup',
      CASE WHEN i%5=0 THEN jsonb_build_object('homePrinter',jsonb_build_object('pin',jsonb_build_object('lat',8+i*0.00001,'lng',125)))
        ELSE '{}'::jsonb END FROM generate_series(1,10000) i`, [AT]);
  await db.query('VACUUM ANALYZE orders');
  const nodes = node => [node, ...(node.Plans || []).flatMap(nodes)];
  async function checkPlan(expectedIds) {
    const trace = instrument(db);
    const graph = await loadHotReadStore(trace.db, 'clerk_client', '/me/addresses', { role: 'client', clientTeamContext: {} });
    assert.deepEqual(graph.orders.map(order => order.id).sort(), expectedIds);
    const probe = trace.queries.find(q => q.sql.includes('FROM orders') && q.sql.includes('homePrinterHistory'));
    const explain = await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + probe.sql, probe.values);
    const plan = explain.rows[0]['QUERY PLAN'][0].Plan;
    const scans = nodes(plan);
    const indexes = scans.map(node => node['Index Name']).filter(Boolean);
    assert.ok(indexes.includes('orders_pickup_pin_supplier_idx'), indexes.join(', '));
    assert.ok(indexes.includes('orders_private_home_pins_idx'), indexes.join(', '));
    assert.ok(!scans.some(node => node['Relation Name'] === 'orders' && node['Node Type'] === 'Seq Scan'));
    t.diagnostic(`Address lookup with ${expectedIds.length} matches and 10,000 unrelated orders used ${plan['Shared Hit Blocks']} shared buffer hits, ${plan['Shared Read Blocks']} reads`);
  }
  await checkPlan(['former_home', 'legacy_home']);
  await db.query("UPDATE client_saved_addresses SET lat=6 WHERE id='saved'");
  await checkPlan([]);
});

test('shop directory and boards preserve successful client, shop and staff HTTP bodies with preparation steps', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  const store = await setupOrders(db);
  store.catalogPrepSteps.push({ id: 'press_ready', catalogItemId: 'item_supplier', sortOrder: 0,
    title: 'Prepare the PDF', body: 'Embed the fonts', createdAt: AT, updatedAt: AT });
  store.shopMemberships.push({ shopId: 'supplier', userId: 'client', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  await db.transaction(() => saveStore(db, store));
  const full = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const fast = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true });
  t.after(() => db.close());
  const contexts = [
    ['client', 'client', ''], ['supplier', 'supplier', ''], ['staff', 'staff', ''],
    ['ops', 'ops_admin', '/ops'], ['admin', 'super_admin', '/ops'],
  ];
  for (const [who, role, prefix] of contexts) {
    const headers = { 'x-gridgo-role': role };
    if (role === 'supplier') headers['x-gridgo-shop-id'] = 'supplier';
    const options = { raw: true, headers };
    const paths = ['/catalog/shops?categoryCode=marketing_collateral', '/catalog/shops?includeBoards=true', '/catalog/shops/supplier'];
    if (who === 'supplier') paths.push('/me/catalog-preview');
    for (const path of paths) {
      const target = prefix + path;
      const expected = await full(who, 'GET', target, null, options);
      const actual = await fast(who, 'GET', target, null, options);
      assert.equal(expected.status, 200, who + ' ' + target);
      assert.equal(actual.status, expected.status, who + ' ' + target);
      assert.equal(actual.body, expected.body, who + ' ' + target);
      const body = JSON.parse(actual.body);
      const shop = body.shop || body.shops.find(entry => entry.supplierId === 'supplier');
      assert.ok(shop);
      if (path.includes('categoryCode')) assert.equal(Object.hasOwn(shop, 'services'), false);
      else {
        const listing = shop.services.flatMap(service => service.items).find(item => item.id === 'item_supplier');
        assert.deepEqual(listing.prepSteps, [{ id: 'press_ready', sortOrder: 0, title: 'Prepare the PDF', body: 'Embed the fonts' }]);
      }
    }
  }
});
