import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, saveStore } from '../src/postgres-store.js';
import { setupOrders, instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;
const resources = ['client-shop-chat', 'pickup-chat', 'delivery-chat', 'physical-invoice',
  'acknowledgement-receipt', 'acknowledgement-receipt/download', 'invoice', 'handover'];
const paths = resources.map(resource => `/orders/a_active/${resource}`);

// A missing dispatcher classification must not silently fall back to a full load.
test('conversation and receipt reads select bounded graphs without admitting action paths', () => {
  for (const path of paths) assert.equal(isHotReadPath(path), true, path);
  for (const path of ['/orders/a_active/calls', '/orders/a_active/client-shop-chat/messages',
    '/orders/a_active/pickup-chat/messages', '/orders/a_active/delivery-chat/messages',
    '/orders/a_active/acknowledgement-receipt/sign', '/me/shop-team', '/me/shop-team/stats']) {
    assert.equal(isHotReadPath(path), false, path);
  }
});

test('conversation and receipt graphs reject saves and never read unrelated history', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupOrders(database);
  for (const path of paths) {
    const { db, queries } = instrument(database);
    const store = await loadHotReadStore(db, 'clerk_supplier', path, { at: AT });
    assert.ok(!queries.some(q => /\bFROM (notifications|audit_log|location_pings|notification_push_outbox)\b/.test(q.sql)), path);
    assert.ok(queries.every(q => /\bWHERE\b/.test(q.sql)), path);
    assert.deepEqual(store.orders.map(row => row.id), ['a_active']);
    await assert.rejects(database.transaction(() => saveStore(database, store)), /read-only/);
  }
});

// A dropped file, role fact, read marker, privacy filter or error branch must
// differ from the unchanged full-store dispatcher on the same database.
test('conversation and receipt HTTP bytes and read positions equal the full path', { skip }, async t => {
  const { setupConversations, clearChatReads, chatReadRows } = await import('./fixtures/order-conversations.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  const old = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true,
    planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
  let count = 0;
  for (const who of [null, 'missing', 'client', 'other', 'supplier', 'replacement', 'rider', 'ops', 'admin',
    'test_ops', 'review_client', 'review_supplier', 'review_rider', 'dual', 'suspended']) {
    for (const resource of resources) for (const orderId of ['a_active', 'review', 'missing', 'unreleased', 'z_history']) {
      const path = `/orders/${orderId}/${resource}`;
      await clearChatReads(database);
      const before = await old(who, 'GET', path, null, { raw: true });
      const markers = await chatReadRows(database);
      await clearChatReads(database);
      const after = await scoped(who, 'GET', path, null, { raw: true });
      assert.equal(after.status, before.status, `${who} ${path}`);
      assert.equal(after.body, before.body, `${who} ${path}`);
      assert.deepEqual(await chatReadRows(database), markers, `${who} ${path} committed read markers`);
      count++;
    }
  }
  for (const suffix of ['?limit=1', '?limit=0', '?after=invalid', '?after=00000000-0000-4000-9000-000000000001']) {
    await clearChatReads(database);
    const before = await old('client', 'GET', paths[0] + suffix, null, { raw: true });
    await clearChatReads(database);
    const after = await scoped('client', 'GET', paths[0] + suffix, null, { raw: true });
    assert.deepEqual({ status: after.status, body: after.body }, { status: before.status, body: before.body });
  }
  t.diagnostic(`${count + 4} exact HTTP comparisons, with committed chat read markers`);
});

test('converted conversations and receipts answer with full and wallet loaders forbidden', { skip }, async t => {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  const api = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const [resource, who] of [['client-shop-chat', 'client'], ['pickup-chat', 'supplier'], ['delivery-chat', 'client'],
    ['physical-invoice', 'client'], ['acknowledgement-receipt', 'client'], ['acknowledgement-receipt/download', 'client'], ['invoice', 'client'], ['handover', 'client']]) {
    const response = await api(who, 'GET', `/orders/a_active/${resource}`, null, { raw: true });
    assert.equal(response.status, 200, `${resource}: ${response.body}`);
  }
  const chat = await api('client', 'GET', paths[0]);
  assert.deepEqual(chat.body.messages[0].attachments.map(row => row.fileId), ['chat_ready']);
  assert.equal(chat.body.messages.length, 2, 'client retains previous-shop messages');
  const shop = await api('supplier', 'GET', paths[0]);
  assert.equal(shop.body.messages.length, 1, 'shop sees only its own assignment');
  assert.equal((await database.query("SELECT count(*)::int AS n FROM pickup_chat_reads WHERE user_id='supplier'")).rows[0].n, 1);
});

test('conversation graph and row budgets stay flat under unrelated history growth', { skip }, async t => {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  const sample = async () => {
    const results = [];
    for (const path of paths) {
      const { db, queries } = instrument(database);
      const store = await loadHotReadStore(db, 'clerk_supplier', path, { at: AT });
      results.push({ path, store, queries });
    }
    return results;
  };
  const before = await sample();
  await database.query(`INSERT INTO notifications(id,user_id,type,created_at,position,data)
    SELECT 'conversation_notice_'||i,'ops','general',$1,i,'{}' FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO audit_log(id,at,action,position,data)
    SELECT 'conversation_audit_'||i,$1,'fixture.history',i,'{}' FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
    SELECT 'conversation_ping_'||i,'a_active','rider',7,125,$1,i FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO client_shop_chat_messages(order_id,supplier_id,sender_user_id,sender_role,original_body,masked_body,attachment_file_ids,created_at)
    SELECT 'unreleased','supplier','client','client','Unrelated','Unrelated',ARRAY['art_unrelated'],$1 FROM generate_series(1,2000) i`, [AT]);
  assert.deepEqual(await sample(), before);
});

test('client conversation attachment reads are bounded to the returned page and supplier assignment', { skip }, async t => {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  await database.query(`INSERT INTO client_shop_chat_messages(order_id,supplier_id,sender_user_id,sender_role,original_body,masked_body,attachment_file_ids,created_at)
    SELECT 'a_active','replacement','client','client','Later page','Later page',ARRAY['art_unrelated'],$1 FROM generate_series(1,200) i`, [AT]);
  const options = { at: AT, searchParams: new URLSearchParams('limit=1') };
  const graph = await loadHotReadStore(database, 'clerk_client', paths[0], options);
  assert.ok(!graph.files.some(file => file.fileId === 'art_unrelated'), 'later pages do not hydrate file metadata');
  const supplier = await loadHotReadStore(database, 'clerk_supplier', paths[0], { at: AT });
  assert.ok(!supplier.files.some(file => file.fileId === 'art_unrelated'), 'previous shops do not hydrate file metadata');
});

test('review-only conversations retain legacy files visible through a different marked parent', { skip }, async t => {
  const { setupConversations, clearChatReads } = await import('./fixtures/order-conversations.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  const old = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const [type, id] of [['order', 'review_offer'], ['user', 'review_client']]) {
    await database.query("DELETE FROM file_references WHERE file_id='chat_ready'");
    await database.query(`INSERT INTO file_references(file_id,reference_type,reference_id,field,position,data)
      VALUES('chat_ready',$1,$2,'legacy',0,'{}')`, [type, id]);
    await clearChatReads(database);
    const expected = await old('test_ops', 'GET', '/orders/review/client-shop-chat');
    await clearChatReads(database);
    const actual = await scoped('test_ops', 'GET', '/orders/review/client-shop-chat');
    assert.equal(actual.status, 200);
    assert.deepEqual(actual.body, expected.body, type);
    assert.ok(actual.body.messages[0].attachments.some(file => file.fileId === 'chat_ready'), type);
  }
});

test('conversation metadata and assignment facts share one repeatable-read snapshot', { skip }, async t => {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  const database = createDatabase(process.env), writer = createDatabase(process.env);
  t.after(() => database.close()); t.after(() => writer.close());
  await setupConversations(database);
  let changed = false;
  const traced = { ...database, query: async (sql, values) => {
    const result = await database.query(sql, values);
    if (!changed && /FROM orders WHERE id = \$1/.test(sql)) {
      changed = true;
      await writer.query("UPDATE files SET original_filename='changed.png' WHERE file_id='chat_ready'");
    }
    return result;
  } };
  const graph = await loadHotReadStore(traced, 'clerk_client', paths[0], { at: AT });
  assert.equal(changed, true);
  assert.equal(graph.files.find(file => file.fileId === 'chat_ready').originalFilename, 'fixture.png');
  const next = await loadHotReadStore(database, 'clerk_client', paths[0], { at: AT });
  assert.equal(next.files.find(file => file.fileId === 'chat_ready').originalFilename, 'changed.png');
});

test('review conversation files preserve organization visibility through historical memberships', { skip }, async t => {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  const { loadStore } = await import('../src/postgres-store.js');
  const { testOperationsView } = await import('../src/test-operations.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  await database.query("UPDATE files SET owner_id='review_client' WHERE file_id='chat_ready'");
  await database.query("DELETE FROM file_references WHERE file_id='chat_ready'");
  await database.query(`INSERT INTO organization_partners(user_id,label,status,partner_since,created_at,updated_at)
    VALUES('review_client','Fixture','active','2026-01-01',$1,$1)`, [AT]);
  await database.query(`INSERT INTO organization_memberships(id,organization_user_id,client_id,status,source,term,term_ends_at,requested_at,created_at,updated_at)
    VALUES('fixture_org_member','review_client','other','removed','link','Fixture',$1,$1,$1,$1)`, [AT]);
  const scoped = await loadHotReadStore(database, 'clerk_test_ops', '/orders/review/client-shop-chat', { at: AT });
  const full = await loadStore(database);
  const visible = graph => testOperationsView(graph, graph.users.find(row => row.id === 'test_ops')).files.some(file => file.fileId === 'chat_ready');
  assert.equal(visible(full), false);
  assert.equal(visible(scoped), false, 'unmarked historical member hides the organization-owned file');
});

test('invoice reads preserve shared receipts, client money privacy and review baskets', { skip }, async t => {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  const { loadStore } = await import('../src/postgres-store.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    for (const [id, clientId, orderIds] of [['ordinary_basket', 'client', ['a_active', 'order']],
      ['review_basket', 'review_client', ['review', 'review_offer']]]) {
      store.baskets.push({ id, clientId, receiptOrderId: orderIds[0], orderIds, totalMinor: 24000,
        deadline: '2099-01-01T00:00:00.000Z', fulfillmentMode: 'delivery', payment: { method: 'qr_manual', status: 'confirmed' },
        createdAt: AT, updatedAt: AT });
    }
    const invoice = structuredClone(store.orderInvoices[0]);
    Object.assign(invoice, { orderId: 'review', invoiceNumber: 'INV-REVIEW' });
    Object.assign(invoice.snapshot, { orderId: 'review', invoiceNumber: 'INV-REVIEW' });
    store.orderInvoices.push(invoice);
    await saveStore(database, store);
  });
  const old = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const who of ['client', 'supplier', 'ops', 'admin', 'test_ops', 'review_client']) {
    for (const orderId of ['a_active', 'order', 'review', 'review_offer']) {
      const path = `/orders/${orderId}/invoice`;
      const expected = await old(who, 'GET', path);
      const actual = await scoped(who, 'GET', path);
      assert.deepEqual({ status: actual.status, body: actual.body }, { status: expected.status, body: expected.body }, `${who} ${path}`);
    }
  }
  const client = await scoped('client', 'GET', '/orders/order/invoice');
  assert.equal(client.status, 200);
  assert.equal(client.body.invoice.invoiceNumber, 'INV-FIXTURE');
  assert.equal(client.body.invoice.itemSubtotalMinor, undefined);
  assert.equal(client.body.invoice.lines[0].unitPriceMinor, undefined);

});

test('nested legacy organization memberships retain the full read graph and its iteration policy', { skip }, async t => {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupConversations(database);
  await database.query("UPDATE files SET owner_id='review_client' WHERE file_id='chat_ready'");
  await database.query("DELETE FROM file_references WHERE file_id='chat_ready'");
  await database.query(`INSERT INTO organization_partners(user_id,label,status,partner_since,created_at,updated_at)
    VALUES('review_client','Fixture','active','2026-01-01',$1,$1),('review_supplier','Fixture','active','2026-01-01',$1,$1)`, [AT]);
  await database.query(`INSERT INTO organization_memberships(id,organization_user_id,client_id,status,source,term,term_ends_at,requested_at,created_at,updated_at)
    VALUES('z_child','review_supplier','other','removed','link','Fixture',$1,$1,$1,$1),
      ('a_parent','review_client','review_supplier','removed','link','Fixture',$1,$1,$1,$1)`, [AT]);
  const graph = await loadHotReadStore(database, 'clerk_test_ops', '/orders/review/client-shop-chat', { at: AT });
  assert.ok(graph.orders.some(order => order.id === 'unrelated'), 'nested membership policy keeps the complete legacy graph');
  await assert.rejects(database.transaction(() => saveStore(database, graph)), /read-only/);
  const old = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true });
  const expected = await old('test_ops', 'GET', '/orders/review/client-shop-chat');
  await database.query('DELETE FROM client_shop_chat_reads');
  const actual = await scoped('test_ops', 'GET', '/orders/review/client-shop-chat');
  assert.deepEqual(actual.body, expected.body);
  assert.equal(actual.status, expected.status);
});
