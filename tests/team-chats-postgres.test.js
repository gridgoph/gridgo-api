import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { setDesignTester } from '../src/design-preview-cli.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const integration = {skip: !process.env.DATABASE_URL};
const path = '/me/team-chats';
const shop = (id = 'supplier') => ({headers: {'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': id}});
const enroll = (db, id, mode = '--on') => setDesignTester([id, mode, '--reason', 'Check team messages'], db);
const check = (result, status = 200) => {
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
};

async function setup(t, {reviewShop = false, secondJob = false} = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture({additionalSuppliers: ['manager', 'pending', 'outside', 'review']});
  store.settings.designPreview = {enabled: true};
  store.users.find(u => u.id === 'other').name = 'Worker Private';
  store.users.find(u => u.id === 'review').reviewData = true;
  if (reviewShop) {
    for (const id of ['supplier', 'ops', 'client', 'rider'])
      store.users.find(u => u.id === id).reviewData = true;
    store.shopMemberships.push({shopId: 'supplier', userId: 'ops', role: 'staff',
      status: 'active', createdAt: AT, updatedAt: AT});
  }
  for (const userId of ['other', 'manager', 'pending', 'outside', 'review']) {
    store.shopMemberships.push({shopId: 'supplier', userId, role: 'staff',
      status: userId === 'pending' ? 'pending' : 'active', createdAt: AT, updatedAt: AT});
  }
  store.shopTeamMemberSettings.push({shopId: 'supplier', userId: 'manager', manager: true, jobAlerts: false});
  Object.assign(store.orders[0], {orderType: 'express', state: 'supplier_assigned',
    expressOrder: {version: 1, acceptFlow: 2, originalSupplierId: 'supplier', pickupCode: '123456',
      events: [{state: 'sending', at: AT}], printSettings: []},
    shopAcceptance: {supplierId: 'supplier', status: 'pending', assignedAt: AT, deadlineAt: '2026-10-05T00:01:00Z'}});
  if (secondJob) store.orders.push({...structuredClone(store.orders[0]), id: 'newer'});
  await db.transaction(() => saveStore(db, store));
  for (const id of ['supplier', 'other', 'manager', 'pending', 'review', 'replacement', 'client', 'rider', 'ops', 'admin'])
    await enroll(db, id);
  const api = await apiForTest(t, domainClockEnv(AT));
  const get = (id, suffix = '', opts = shop()) => api(id, 'GET', path + suffix, null, opts);
  const post = (id, suffix, body, opts = shop()) => api(id, 'POST', path + suffix, body, opts);
  const send = async (id, thread, body) => check(await post(id, '/' + thread + '/messages', {body}), 201).message;
  const inbox = async (id, filter = 'all') => check(await get(id, '?filter=' + filter));
  return {db, api, get, post, send, inbox};
}

test('team chats enforce selected shop, individual enrollment, approval, review audience and shared-device lock', integration, async t => {
  const {db, api, get, post, inbox} = await setup(t);
  check(await get(null), 401);
  check(await get('supplier', '', {}), 403);
  for (const id of ['client', 'rider', 'ops', 'admin', 'replacement', 'pending']) {
    check(await get(id), 403);
    check(await post(id, '/group/messages', {body: 'Private'}), 403);
    check(await post(id, '/presence', {}), 403);
  }
  check(await get('other', '', {headers: {...shop().headers, 'X-GRIDGO-Role': 'client'}}), 403);
  for (const id of ['outside', 'review']) {
    check(await get(id), 404);
    check(await post(id, '/presence', {}), 404);
  }
  const initial = await get('supplier');
  assert.match(initial.headers.get('cache-control'), /no-store/);
  assert.deepEqual(check(initial).members.map(m => m.role), ['staff', 'manager']);
  assert.doesNotMatch(JSON.stringify(initial.body), /Private|userId|email|workerKey|payout|lastAuthenticated/i);
  assert.deepEqual((await get('replacement', '', shop('replacement'))).body.members, []);
  await enroll(db, 'supplier', '--off');
  check(await get('other'), 404);
  await enroll(db, 'supplier');
  await enroll(db, 'other', '--off');
  check(await get('other'), 404);
  assert.deepEqual((await inbox('manager')).members.map(m => m.role), ['owner']);
  await enroll(db, 'other');
  await db.query(`UPDATE users SET account_status='suspended',account_status_reason='Fixture hold',
    account_status_at=$1,account_status_by='admin' WHERE id='other'`, [AT]);
  check(await get('other'), 403);
  assert.deepEqual((await inbox('supplier')).members.map(m => m.role), ['manager']);
  await db.query("UPDATE approval_cases SET status='pending' WHERE user_id='supplier' AND kind='supplier'");
  check(await get('manager'), 404);
  await db.query("UPDATE approval_cases SET status='approved' WHERE user_id='supplier' AND kind='supplier'");
  const pin = check(await api('supplier', 'POST', '/me/shop-team/pin-staff', {name: 'Worker', pin: '1234'}, shop()), 201);
  const worker = check(await api('supplier', 'POST', '/me/shop-team/working/select', {pinStaffId: pin.member.id, pin: '1234'}, shop()));
  check(await get('supplier', '', {headers: {...shop().headers, 'X-GRIDGO-Worker-Token': worker.token}}), 403);
  check(await get('supplier'), 403);
  await db.query("UPDATE platform_settings SET settings=jsonb_set(settings,'{designPreview,enabled}','false')");
  check(await get('manager'), 404);
  check(await post('manager', '/group/messages', {body: 'Off'}), 404);
});

test('direct messages stay within one pair and group deliveries retain names and individual read positions', integration, async t => {
  const {db, api, get, post, send, inbox} = await setup(t);
  const notifications = (await loadStore(db)).notifications.length;
  const direct = (await inbox('other')).members.find(m => m.role === 'manager').threadId;
  const privateLine = await send('other', direct, '  Team pair only  ');
  assert.equal(privateLine.mine, true);
  assert.equal(privateLine.body, 'Team pair only');
  const received = check(await get('manager', '/' + direct)).messages;
  assert.deepEqual(received, [{...privateLine, mine: false}]);
  assert.equal((await inbox('manager')).teamUnreadCount, 1);
  check(await get('supplier', '/' + direct), 404);
  check(await post('supplier', '/' + direct + '/messages', {body: 'Third party'}), 404);
  check(await post('supplier', '/' + direct + '/read', {messageId: privateLine.id}), 404);
  check(await get('replacement', '/' + direct, shop('replacement')), 404);
  check(await get('manager', '/group?after=' + privateLine.id), 400);
  check(await post('manager', '/group/read', {messageId: privateLine.id}), 400);
  assert.deepEqual((await inbox('supplier', 'team')).threads, []);
  assert.equal((await inbox('supplier')).teamUnreadCount, 0);
  for (const body of [{body: ' '}, {body: 'a'.repeat(1001)}, {body: 'text', recipient: 'supplier'}])
    check(await post('other', '/group/messages', body), 400);
  const first = await send('other', 'group', 'First');
  const second = await send('other', 'group', 'Second');
  assert.equal(first.createdAt, second.createdAt);
  const page = check(await get('manager', '/group?limit=1'));
  assert.equal(page.nextAfter, first.id);
  assert.deepEqual(check(await get('manager', '/group?after=' + first.id)).messages, [{...second, mine: false}]);
  for (const id of [first.id, first.id, second.id, first.id]) check(await post('manager', '/group/read', {messageId: id}));
  assert.equal((await inbox('manager')).teamUnreadCount, 1);
  check(await post('manager', '/' + direct + '/read', {messageId: privateLine.id}));
  assert.equal((await inbox('manager')).teamUnreadCount, 0);
  assert.equal((await inbox('supplier')).group.unread, 2);
  assert.equal((await inbox('other')).group.unread, 0);
  assert.equal((await loadStore(db)).notifications.length, notifications);
  assert.doesNotMatch(JSON.stringify((await api('client', 'GET', '/orders/order/client-shop-chat')).body), /Team pair only|First|Second/);
  check(await api('supplier', 'PATCH', '/me/shop-team/members/pending', {status: 'active'}, shop()));
  assert.deepEqual(check(await get('pending', '/group')).messages, []);
  await send('manager', 'group', 'New');
  assert.deepEqual(check(await get('pending', '/group')).messages.map(m => m.body), ['New']);
  check(await api('supplier', 'DELETE', '/me/shop-team/members/other', null, shop()));
  check(await get('other', '/group'), 403);
  check(await post('other', '/presence', {}), 403);
  check(await get('manager', '/' + direct), 404);
  check(await post('manager', '/' + direct + '/messages', {body: 'Stale'}), 404);
  assert.equal((await inbox('manager')).members.some(m => m.threadId === direct), false);
  assert.equal(check(await get('manager', '/group')).messages[0].senderFirstName, 'Worker');
});

test('foreground activity is per shop, expires at five minutes and sorts before recent direct conversations', integration, async t => {
  const {db, get, post, send, inbox} = await setup(t);
  const initial = (await inbox('supplier')).members;
  assert.ok(initial.every(m => !m.online && m.lastActiveAt === null));
  await send('supplier', initial[1].threadId, 'Recent');
  const roles = async () => (await inbox('supplier')).members.map(m => m.role);
  assert.deepEqual(await roles(), ['manager', 'staff']);
  check(await post('other', '/presence', {at: AT}), 400);
  assert.deepEqual(check(await post('other', '/presence', {})), {lastActiveAt: AT});
  assert.deepEqual(await roles(), ['staff', 'manager']);
  assert.equal((await inbox('supplier')).members[0].lastActiveAt, AT);
  check(await post('manager', '/presence', {}, shop('manager')));
  assert.deepEqual(await roles(), ['staff', 'manager']);
  await db.query("UPDATE team_chat_presence SET last_active_at=last_active_at-interval '5 minutes' WHERE user_id='other'");
  check(await get('other'));
  assert.deepEqual(await roles(), ['manager', 'staff']);
  assert.ok((await inbox('supplier')).members.every(m => !m.online && m.lastActiveAt === null));
});

test('a review shop cannot list or deliver messages to a Test Operations identity', integration, async t => {
  const {db, inbox, send} = await setup(t, {reviewShop: true});
  assert.deepEqual((await inbox('supplier')).members.map(m => m.firstName), ['review']);
  await send('supplier', 'group', 'Ready');
  const {rows} = await db.query('SELECT user_id FROM team_chat_deliveries ORDER BY user_id');
  assert.deepEqual(rows.map(row => row.user_id), ['review', 'supplier']);
});

test('mixed inbox pins unanswered clients before paging and preserves legacy Mine and owner assignment', integration, async t => {
  const {db, api, get, send, inbox} = await setup(t);
  check(await api('client', 'POST', '/orders/order/client-shop-chat/messages', {body: 'Still open?'}), 201);
  await db.query("UPDATE client_shop_chat_threads SET owner_worker_key='user:other',owner_first_name='Worker' WHERE order_id='order'");
  const legacy = async id => check(await api(id, 'GET', '/me/shop-chats?filter=mine', null, shop()));
  const before = await legacy('other');
  assert.equal(before.threads[0].owner.mine, true);
  await send('manager', 'group', 'Internal');
  const page = check(await get('other', '?filter=all&limit=1'));
  assert.equal(page.nextOffset, 1);
  assert.deepEqual(page.threads, [{type: 'client', ...before.threads[0]}]);
  assert.equal(page.threads[0].needsReply, true);
  assert.equal(page.unreadCount, 2);
  assert.equal(check(await get('other', '?filter=all&limit=1&offset=1')).threads[0].type, 'team');
  for (const filter of ['mine', 'clients', 'needs_reply'])
    assert.deepEqual((await inbox('other', filter)).threads, page.threads);
  const mine = await inbox('manager', 'mine');
  assert.deepEqual(mine.threads, []);
  assert.equal(mine.clientUnreadCount, 1);
  assert.equal(mine.unreadCount, (await inbox('manager')).unreadCount);
  assert.equal((await legacy('manager')).unreadCount, 0);
  assert.deepEqual((await inbox('manager', 'team')).threads.map(row => row.type), ['team']);
  check(await get('manager', '?filter=unrecognized'), 400);
  check(await get('manager', '?limit=101'), 400);
  assert.deepEqual(await legacy('other'), before);
  assert.deepEqual((await legacy('supplier')).threads, []);
});

test('Mine keeps newest first while All and Clients put an unanswered job first', integration, async t => {
  const {db, api, inbox} = await setup(t, {secondJob: true});
  check(await api('client', 'POST', '/orders/order/client-shop-chat/messages', {body: 'Ready?'}), 201);
  check(await api('supplier', 'POST', '/orders/newer/client-shop-chat/messages', {body: 'Ready now'}, shop()), 201);
  await db.query("UPDATE client_shop_chat_threads SET owner_worker_key='user:supplier',owner_first_name='Supplier'");
  await db.query("UPDATE client_shop_chat_messages SET created_at=created_at-interval '1 minute' WHERE order_id='order'");
  const jobs = async filter => (await inbox('supplier', filter)).threads.map(row => row.orderId);
  assert.deepEqual(await jobs('mine'), ['newer', 'order']);
  assert.deepEqual(await jobs('all'), ['order', 'newer']);
  assert.deepEqual(await jobs('clients'), ['order', 'newer']);
  assert.deepEqual(await jobs('needs_reply'), ['order']);
});

test('shop transfer removes the original owner from the preview audience', integration, async t => {
  const {api, get, post, inbox} = await setup(t);
  check(await api('supplier', 'PATCH', '/me/shop-team/members/other', {role: 'owner'}, shop()));
  check(await api('other', 'PATCH', '/me/shop-team/members/supplier', {role: 'staff'}, shop()));
  check(await get('supplier'), 404);
  check(await post('supplier', '/presence', {}), 404);
  assert.deepEqual((await inbox('other')).members.map(m => m.role), ['manager']);
  check(await api('other', 'DELETE', '/me/shop-team/members/supplier', null, shop()));
  check(await get('supplier'), 403);
  assert.equal((await inbox('manager')).members[0].role, 'owner');
});

test('changing review audience cannot carry presence, deliveries or cursors with it', integration, async t => {
  const {db, get, post, send, inbox} = await setup(t);
  const sent = await send('other', 'group', 'Original audience');
  check(await post('other', '/presence', {}));
  await db.query("UPDATE users SET review_data=true WHERE id IN ('supplier','other')");
  const current = await inbox('supplier', 'team');
  assert.equal(current.group.unread, 0);
  assert.deepEqual(current.threads, []);
  assert.ok(current.members.every(m => !m.online));
  assert.deepEqual(check(await get('supplier', '/group')).messages, []);
  check(await post('supplier', '/group/read', {messageId: sent.id}), 400);
});
