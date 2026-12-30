import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import webpush from 'web-push';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadPushDeliveryStore } from '../src/postgres-store.js';
import { createWebPushDelivery, routeWebPush } from '../src/web-push.js';
import { createOutboxWorker, deviceAcceptsNotification, enqueueNotificationPushes } from '../src/push-outbox.js';
import { pushMessageFor } from '../src/push.js';

const DATABASE_URL = process.env.DATABASE_URL;
const vapid = { ...webpush.generateVAPIDKeys(), subject: 'mailto:test@example.com' };
const CLIENT_HEADERS = { headers: { 'x-gridgo-role': 'client' } };
const SHOP_HEADERS = { headers: { 'x-gridgo-role': 'supplier' } };
// No test process may reach a real browser push service.
const NO_HTTPS = ` --import=data:text/javascript,${encodeURIComponent("import https from 'node:https'; https.request = () => { throw new Error('network disabled in test'); };")}`;

function subscription(name) {
  const key = crypto.createECDH('prime256v1');
  key.generateKeys();
  return { endpoint: `https://web.push.apple.com/${name}`, keys: {
    p256dh: key.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}

/** `client` also runs a shop; `other` is only a client. */
function people() {
  const store = fixture();
  store.userRoleMemberships.push({ userId: 'client', role: 'supplier', createdAt: AT });
  return store;
}

const notice = fields => ({ id: `n_${crypto.randomUUID()}`, userId: 'client', title: 'Maria Santos', body: 'PHP 1,250 to 12 Rizal Street, poster.pdf',
  at: AT, read: false, ...fields });
const phone = { id: 'phone', userId: 'client', appRole: 'client', platform: 'android', installChannel: 'play', token: 'x' };
const website = { id: 'website', userId: 'client', appRole: 'client', ...subscription('site') };
const dashboard = { id: 'dashboard', userId: 'client', appRole: 'supplier', ...subscription('dashboard') };

test('a client browser hears what the client phone hears, and never a shop notice', () => {
  const store = people();
  const accepts = (device, row) => deviceAcceptsNotification(store, device, row, AT);
  const toClient = [
    ['order update', { type: 'order_in_production', appRole: 'client', orderId: 'order' }],
    ['shop chat', { type: 'client_shop_chat_message', appRole: 'client', orderId: 'order' }],
    ['rider chat', { type: 'delivery_message', appRole: 'client', orderId: 'order' }],
    ['support chat', { type: 'support_message', appRole: 'client', threadId: 'thread' }],
    ['knock answer', { type: 'express_knock_answer', appRole: 'client', knockId: 'knock' }],
    ['ringing call', { type: 'order_call_incoming', appRole: 'client', orderId: 'order', callExpiresAt: '2026-10-05T00:00:30.000Z' }],
    ['client announcement', { type: 'announcement', audienceRoles: ['client'] }],
  ];
  for (const [name, fields] of toClient) {
    assert.equal(accepts(phone, notice(fields)), true, `${name}: phone`);
    assert.equal(accepts(website, notice(fields)), true, `${name}: website`);
    assert.equal(accepts(dashboard, notice(fields)), false, `${name}: dashboard`);
  }
  for (const [name, fields] of [
    ['shop notice', { type: 'shop_payout_released', appRole: 'supplier' }],
    ['shop notice from its type alone', { type: 'shop_notice' }],
    ['shop announcement', { type: 'announcement', audienceRoles: ['supplier'] }],
  ]) {
    assert.equal(accepts(phone, notice(fields)), false, `${name}: phone`);
    assert.equal(accepts(website, notice(fields)), false, `${name}: website`);
    assert.equal(accepts(dashboard, notice(fields)), true, `${name}: dashboard`);
  }
  for (const [name, fields] of [
    ['another client’s order', { type: 'order_in_production', appRole: 'client', orderId: 'missing' }],
    ['ended call', { type: 'order_call_incoming', appRole: 'client', orderId: 'order', callExpiresAt: AT }],
    ['deleted notice', { type: 'credit_updated', appRole: 'client', deletedAt: AT }],
    ['rider announcement', { type: 'announcement', audienceRoles: ['rider'] }],
  ]) for (const device of [phone, website]) assert.equal(accepts(device, notice(fields)), false, `${name}: ${device.id}`);
  // An announcement to everyone reaches each app the person has, as on phones.
  for (const device of [phone, website, dashboard]) assert.equal(accepts(device, notice({ type: 'announcement' })), true, device.id);
});

test('app release and Play notices never reach a client browser', () => {
  const store = people();
  for (const releaseChannel of ['apk', 'play', 'ios']) {
    const row = notice({ type: 'announcement', appRole: 'client', releaseChannel });
    assert.equal(deviceAcceptsNotification(store, { ...phone, installChannel: releaseChannel }, row, AT), true);
    assert.equal(deviceAcceptsNotification(store, website, row, AT), false, releaseChannel);
  }
  assert.equal(deviceAcceptsNotification(store, website, notice({ type: 'play_optin', appRole: 'client' }), AT), false);
});

test('a suspended, removed or former client’s browser hears nothing', () => {
  for (const change of [
    store => { store.users.find(u => u.id === 'client').accountStatus = 'suspended'; },
    store => { store.users.find(u => u.id === 'client').accountStatus = 'removed'; },
    store => { store.userRoleMemberships = store.userRoleMemberships.filter(m => m.userId !== 'client' || m.role !== 'client'); },
  ]) {
    const store = people();
    change(store);
    for (const row of [notice({ type: 'credit_updated', appRole: 'client' }), notice({ type: 'announcement' }), notice({ type: 'role_changed' })]) {
      assert.equal(deviceAcceptsNotification(store, website, row, AT), false, row.type);
    }
  }
});

test('a group notice opens alerts; no other client notice carries an order its reader cannot open', async () => {
  const store = people();
  const member = { ...website, userId: 'other' };
  const group = notice({ userId: 'other', type: 'group_updates', appRole: 'client', groupId: 'group', orderId: 'order' });
  assert.equal(deviceAcceptsNotification(store, member, group, AT), true, 'a member hears about the host’s order');
  let url;
  const delivery = createWebPushDelivery({ vapid, sendNotification: async (_sub, payload) => { url = JSON.parse(payload).url; } });
  for (const [device, row] of [[member, group], [website, { ...group, userId: 'client' }]]) {
    await delivery.send(pushMessageFor(row, {}, { at: AT }), [device]);
    assert.equal(url, '/alerts', row.userId);
  }
  for (const type of ['order_in_production', 'order_payment_rejected', 'client_shop_chat_message', 'delivery_message', 'order_call_missed',
    'express_knock_answer', 'order_flow_update', 'voucher_issued', 'invite_friend_rewarded', 'announcement']) {
    for (const appRole of ['client', undefined]) {
      assert.equal(deviceAcceptsNotification(store, member, notice({ userId: 'other', type, appRole, orderId: 'order' }), AT), false, type);
    }
  }
});

test('client browser payloads use private words and real website paths', async () => {
  const sent = [];
  const delivery = createWebPushDelivery({ vapid, sendNotification: async (_sub, payload, options) => { sent.push({ ...JSON.parse(payload), ttl: options.TTL }); } });
  const send = async (fields, device = website) => {
    await delivery.send(pushMessageFor(notice(fields), {}, { at: AT }), [device]);
    return sent.at(-1);
  };
  const order = await send({ type: 'order_in_production', appRole: 'client', orderId: 'order' });
  assert.deepEqual([order.title, order.body, order.url, order.ttl], ['GRIDGO update', 'Open GRIDGO for the latest update.', '/order/order/details', 3600]);
  assert.deepEqual(Object.keys(order.data).sort(), ['at', 'notificationId', 'orderId', 'type']);
  assert.equal((await send({ type: 'order_in_production', appRole: 'client', orderId: '//evil.test/?x' })).url, '/order/%2F%2Fevil.test%2F%3Fx/details');
  for (const orderId of ['.', '..']) assert.equal((await send({ type: 'order_in_production', orderId })).url, '/alerts');
  const knock = await send({ type: 'express_knock_answer', title: 'Santos Prints can take it', body: '' });
  assert.deepEqual([knock.title, knock.body, knock.url], ['GRIDGO update', 'Open GRIDGO for the latest update.', '/alerts']);
  const review = await send({ type: 'express_knock_answer', title: 'Santos Prints can take it', body: '', reviewData: true });
  assert.equal(review.title, '[Review data] GRIDGO update');
  const ringing = await send({ type: 'order_call_incoming', orderId: 'order' });
  assert.deepEqual([ringing.title, ringing.url, ringing.ttl], ['Incoming voice call', '/order/order/details', 0]);
  assert.equal((await send({ type: 'announcement', title: 'Holiday hours', body: 'Closed Monday' })).title, 'Holiday hours');
  for (const payload of sent) assert.doesNotMatch(JSON.stringify(payload), /Maria|1,250|Rizal|poster|Santos/);
  // The shop contract is unchanged.
  assert.deepEqual([(await send({ type: 'order_call_incoming', orderId: 'order' }, dashboard)).url, sent.at(-1).ttl], ['/supplier/jobs/order', 3600]);
  assert.equal((await send({ type: 'credit_updated' }, dashboard)).url, '/supplier');
});

// Other suites drain the whole queue, so leave none of ours behind.
async function cleanup(db) {
  try { await db.query('TRUNCATE notification_push_outbox, web_push_subscriptions'); } finally { await db.close(); }
}
async function database() {
  const db = createDatabase({ DATABASE_URL });
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await db.transaction(() => saveStore(db, people()));
  return db;
}
const rows = db => db.query('SELECT user_id, app_role, split_part(endpoint, $1, 4) AS name FROM web_push_subscriptions ORDER BY name', ['/']).then(r => r.rows);

test('delivery rechecks the client, moves with a shared browser and prunes a dead one', { skip: !DATABASE_URL }, async t => {
  const db = await database();
  t.after(() => cleanup(db));
  const sent = [];
  let failure = null;
  const delivery = createWebPushDelivery({ vapid, sendNotification: async (sub, payload) => {
    if (failure) throw Object.assign(new Error('gone'), { statusCode: failure });
    sent.push([sub.endpoint.split('/').at(-1), JSON.parse(payload).data.type]);
  } });
  const subscribe = (userId, role, sub) => db.transaction(async () => routeWebPush({ database: db, store: await loadStore(db), user: { id: userId }, role,
    method: 'POST', pathname: '/web-push/subscribe', body: { subscription: sub }, userAgent: 'test', delivery }));
  const queue = fields => db.transaction(async () => {
    const store = await loadStore(db);
    const row = notice(fields);
    store.notifications.push(row);
    await saveStore(db, store);
    return enqueueNotificationPushes(db, store, [row], AT);
  });
  const drain = createOutboxWorker({ database: db, loadStore: loadPushDeliveryStore, delivery: { configured: false }, webDelivery: delivery });
  const site = subscription('site');
  assert.equal((await subscribe('client', 'client', site)).status, 200);
  assert.equal((await subscribe('client', 'supplier', subscription('desk'))).status, 200);
  assert.deepEqual(await rows(db), [{ user_id: 'client', app_role: 'supplier', name: 'desk' }, { user_id: 'client', app_role: 'client', name: 'site' }]);

  assert.equal(await queue({ type: 'order_in_production', appRole: 'client', orderId: 'order' }), 1);
  assert.equal(await queue({ type: 'shop_payout_released', appRole: 'supplier' }), 1);
  await drain();
  assert.deepEqual(sent.splice(0).sort(), [['desk', 'shop_payout_released'], ['site', 'order_in_production']]);

  // Suspended between queueing and sending.
  await queue({ type: 'credit_updated', appRole: 'client' });
  await db.query("UPDATE users SET account_status='suspended', account_status_reason='test', account_status_at=now(), account_status_by='admin' WHERE id='client'");
  await drain();
  assert.deepEqual(sent, []);
  await db.query("UPDATE users SET account_status='active', account_status_reason=NULL, account_status_at=NULL, account_status_by=NULL WHERE id='client'");

  // The order moved to another client before the send.
  await queue({ type: 'order_in_production', appRole: 'client', orderId: 'order' });
  await db.query("UPDATE orders SET client_id='other' WHERE id='order'");
  await drain();
  assert.deepEqual(sent, []);

  // A shared browser: the next person's sign-in drops the previous person's queue.
  await queue({ type: 'credit_updated', appRole: 'client' });
  assert.equal((await subscribe('other', 'client', site)).status, 200);
  await drain();
  assert.deepEqual(sent, []);
  await queue({ userId: 'other', type: 'credit_updated', appRole: 'client' });
  await drain();
  assert.deepEqual(sent.splice(0), [['site', 'credit_updated']]);

  // One endpoint holds one role: the other role's queue never carries over.
  await subscribe('client', 'client', site);
  await queue({ type: 'credit_updated', appRole: 'client' });
  await subscribe('client', 'supplier', site);
  assert.equal((await rows(db)).find(row => row.name === 'site').app_role, 'supplier');
  await drain();
  assert.deepEqual(sent, []);

  for (const status of [404, 410]) {
    await subscribe('client', 'client', site);
    failure = status;
    await queue({ type: 'credit_updated', appRole: 'client' });
    await drain();
    assert.deepEqual((await rows(db)).map(row => row.name), ['desk'], String(status));
  }
});

test('HTTP: the selected membership decides the browser role; sign-out and account removal delete it', { skip: !DATABASE_URL }, async t => {
  const db = await database();
  const clock = domainClockEnv(AT);
  const api = await apiForTest(t, { NODE_OPTIONS: clock.NODE_OPTIONS + NO_HTTPS, VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: '' });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(() => cleanup(db));
  const ok = { status: 200, body: { ok: true } };
  const post = async (key, path, body, options) => { const r = await api(key, 'POST', path, body, options); return { status: r.status, body: r.body }; };
  const subscribe = (key, name, options, extra = {}) => post(key, '/web-push/subscribe', { subscription: subscription(name), ...extra }, options);

  const key = await api('other', 'GET', '/web-push/public-key', null, CLIENT_HEADERS);
  assert.equal(key.status, 200);
  assert.deepEqual(Object.keys(key.body), ['publicKey']);
  assert.deepEqual(await subscribe('other', 'other', CLIENT_HEADERS, { appRole: 'supplier', role: 'supplier', userId: 'client' }), ok);
  assert.deepEqual(await subscribe('client', 'both_site', CLIENT_HEADERS), ok);
  assert.deepEqual(await subscribe('client', 'both_desk', SHOP_HEADERS, { appRole: 'client' }), ok);
  assert.deepEqual(await subscribe('client', 'both_old_desk'), ok, 'a request without a role keeps the shop contract');
  assert.deepEqual(await subscribe('supplier', 'shop', SHOP_HEADERS), ok);
  assert.deepEqual(await rows(db), [
    { user_id: 'client', app_role: 'supplier', name: 'both_desk' },
    { user_id: 'client', app_role: 'supplier', name: 'both_old_desk' },
    { user_id: 'client', app_role: 'client', name: 'both_site' },
    { user_id: 'other', app_role: 'client', name: 'other' },
    { user_id: 'supplier', app_role: 'supplier', name: 'shop' },
  ]);

  for (const [person, role] of [['rider', 'rider'], ['ops', 'ops_admin'], ['admin', 'super_admin'], ['rider', 'client'], ['ops', 'client'],
    ['supplier', 'client'], ['other', 'supplier'], ['rider'], ['other']]) {
    const options = role ? { headers: { 'x-gridgo-role': role } } : undefined;
    assert.equal((await api(person, 'GET', '/web-push/public-key', null, options)).status, 403, `${person} as ${role}`);
    assert.equal((await subscribe(person, 'refused', options)).status, 403, `${person} as ${role}`);
  }
  assert.equal((await subscribe(null, 'refused', CLIENT_HEADERS)).status, 401);

  // A shop member working in a rider or staff workspace cannot register there, but can turn alerts off.
  await db.query("INSERT INTO user_role_memberships(user_id, role, created_at) VALUES ('rider','supplier',now()),('ops','supplier',now()),('ops','client',now()),('admin','supplier',now())");
  for (const [person, role] of [['rider', 'rider'], ['ops', 'ops_admin'], ['admin', 'super_admin']]) {
    const options = { headers: { 'x-gridgo-role': role } };
    assert.equal((await api(person, 'GET', '/web-push/public-key', null, options)).status, 403, role);
    assert.equal((await subscribe(person, 'refused', options)).status, 403, role);
    for (const off of [['/web-push/unsubscribe', 'endpoint'], ['/auth/logout', 'webPushEndpoint']]) {
      assert.deepEqual(await subscribe(person, 'dual', SHOP_HEADERS), ok);
      assert.equal((await post(person, off[0], { [off[1]]: 'https://web.push.apple.com/dual' }, options)).status, 200, `${role} ${off[0]}`);
      assert.ok(!(await rows(db)).some(row => row.name === 'dual'), `${role} ${off[0]}`);
    }
  }

  const names = async () => (await rows(db)).map(row => row.name);
  const endpoint = name => `https://web.push.apple.com/${name}`;
  assert.deepEqual(await post('other', '/web-push/unsubscribe', { endpoint: endpoint('both_site') }, CLIENT_HEADERS), ok);
  assert.ok((await names()).includes('both_site'), 'another account’s browser is untouched');
  assert.deepEqual(await post('other', '/web-push/unsubscribe', { endpoint: endpoint('other') }, CLIENT_HEADERS), ok);
  assert.ok(!(await names()).includes('other'));
  await subscribe('other', 'other', CLIENT_HEADERS);
  assert.equal((await post('other', '/auth/logout', { webPushEndpoint: endpoint('other') })).status, 200);
  assert.ok(!(await names()).includes('other'));

  // Suspension refuses the routes; removal deletes the client browser.
  await subscribe('other', 'other', CLIENT_HEADERS);
  const standing = status => api('admin', 'PATCH', '/users/other/account', { status, reason: 'test' }, { headers: { 'x-gridgo-role': 'super_admin' } });
  assert.equal((await standing('suspended')).status, 200);
  assert.equal((await subscribe('other', 'late', CLIENT_HEADERS)).body.error, 'account_suspended');
  assert.ok((await names()).includes('other'));
  assert.equal((await standing('removed')).status, 200);
  assert.ok(!(await names()).includes('other'));

  // Completing a deletion request deletes the client browser, whatever the account state.
  const asked = await api('client', 'POST', '/me/account-deletion-request', { confirmed: true }, CLIENT_HEADERS);
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  const { rows: [request] } = await db.query("SELECT id FROM account_deletion_requests WHERE user_id='client'");
  const done = await api('admin', 'PATCH', `/ops/account-deletion-requests/${request.id}`, { status: 'done', confirmed: true }, { headers: { 'x-gridgo-role': 'super_admin' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(await names(), ['both_desk', 'both_old_desk', 'shop']);
});

test('HTTP: a rider’s chat message queues the client’s browser and phone, never the dashboard', { skip: !DATABASE_URL }, async t => {
  const db = await database();
  await db.transaction(async () => {
    const store = await loadStore(db);
    Object.assign(store.orders[0], { state: 'rider_assigned', riderId: 'rider' });
    store.approvalCases.push({ id: 'case_rider', userId: 'rider', kind: 'rider', status: 'approved', version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
    store.deviceTokens.push({ id: 'phone', userId: 'client', appRole: 'client', token: 'phone'.padEnd(120, 'x'), platform: 'android', tokenProvider: 'fcm', createdAt: AT, updatedAt: AT });
    await saveStore(db, store);
  });
  for (const [id, role] of [['site', 'client'], ['desk', 'supplier']]) {
    const sub = subscription(id);
    await db.query('INSERT INTO web_push_subscriptions(id,endpoint,p256dh,auth,user_id,app_role) VALUES ($1,$2,$3,$4,$5,$6)', [id, sub.endpoint, sub.keys.p256dh, sub.keys.auth, 'client', role]);
  }
  // An incomplete key set turns browser delivery off; queueing does not depend on it.
  const api = await apiForTest(t, { NODE_OPTIONS: domainClockEnv(AT).NODE_OPTIONS + NO_HTTPS, VAPID_PUBLIC_KEY: 'incomplete', VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: '' });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(() => cleanup(db));
  const sent = await api('rider', 'POST', '/orders/order/delivery-chat/messages', { body: 'PRIVATE' }, { headers: { 'x-gridgo-role': 'rider' } });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const queued = await db.query(`SELECT coalesce(o.device_id, o.web_subscription_id) AS target FROM notification_push_outbox o
    JOIN notifications n ON n.id=o.notification_id WHERE n.type='delivery_message' ORDER BY target`);
  assert.deepEqual(queued.rows.map(row => row.target), ['phone', 'site']);
});
