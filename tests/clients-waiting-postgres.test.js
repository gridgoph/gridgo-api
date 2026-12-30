import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadDeliveryStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT, id } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { deviceAcceptsNotification } from '../src/push-outbox.js';
import { pushMessageFor, fcmRequestBody } from '../src/push.js';
import { createRecapSweep } from '../src/clients-waiting-recap.js';
import { nightPingsMuted } from '../src/shop-availability.js';
import { clientsWaitingCopy, distanceWords, CLIENT_WAITING_MINUTES, DEMAND_LOCK } from '../src/clients-waiting.js';

const DATABASE_URL = process.env.DATABASE_URL;
const ENV = { GRIDGO_FCM_SERVICE_ACCOUNT_FILE: '', GRIDGO_WEB_PUSH_VAPID_PRIVATE_KEY: '' };
const SHOP = { lat: 7.06, lng: 125.6 };
// About 0.0036 degrees of latitude per 400 m.
const near = meters => ({ lat: SHOP.lat + meters / 111195, lng: SHOP.lng });
const docs = (quantity = 12, colour = 'bw') => ({ productType: 'documents', paper: 'a4', quantity, colour });
const plans = (quantity = 2) => ({ productType: 'plans', paper: 'a1', quantity, colour: 'bw', planType: 'whiteprint' });
const look = (job, meters = 400, fulfillmentMode = 'pickup') => ({ location: near(meters), fulfillmentMode, job });
const staff = { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' } };

async function setup(t, { enabled = true, open = false, alertsPerDay = null, soon = false, clients = 5,
  bootLook = false, clock = null, configure = null, env = {} } = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  // Retain the historical order for sent-order checks without reserving two hours.
  store.orderJobs[0].state = 'completed';
  store.shopMemberships = [
    { shopId: 'supplier', userId: 'supplier', role: 'owner', status: 'active', createdAt: AT, updatedAt: AT },
    { shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT },
    { shopId: 'replacement', userId: 'replacement', role: 'owner', status: 'active', createdAt: AT, updatedAt: AT },
  ];
  store.settings.clientsWaiting = { enabled };
  if (alertsPerDay) store.settings.shopMoney = { ...store.settings.shopMoney, demandAlertsPerDay: alertsPerDay };
  store.taxonomy.categories.push({ id: 'document_category', code: 'document_publication', name: 'Documents', active: true },
    { id: 'plans_category', code: 'specialized_prototyping', name: 'Plans', active: true });
  store.taxonomy.subcategories.push({ id: 'document_family', code: 'document_printing', categoryCode: 'document_publication', name: 'Document printing', active: true },
    { id: 'plans_family', code: 'blueprint_cad_plotting', categoryCode: 'specialized_prototyping', name: 'Plans', active: true });
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) Object.assign(item, { express: true, pricingUnit: 'per_page', subcategoryCode: 'document_printing',
    turnaroundMode: 'override', turnaroundMinutes: 1, turnaroundHours: 1 / 60, printLayouts: ['fit_to_paper'] });
  // The main shop also prints Plans; the second shop prints documents only.
  store.supplierServices.push({ ...store.supplierServices.find(s => s.supplierId === 'supplier'), id: 'service_plans', categoryCode: 'specialized_prototyping' });
  store.catalogItems.push({ ...store.catalogItems.find(i => i.supplierId === 'supplier'), id: 'item_plans', supplierServiceId: 'service_plans',
    subcategoryCode: 'blueprint_cad_plotting', pricingUnit: 'per_unit', name: 'Whiteprint plan', printLayouts: undefined });
  for (const formatCode of ['pdf', 'canva_link']) store.supplierServiceFileFormats.push({ supplierServiceId: 'service_plans', formatCode });
  store.files.push({ ...store.files.find(f => f.fileId === 'photo_supplier'), fileId: 'photo_plans', objectKey: 'private/plans' });
  store.catalogItemPhotos.push({ catalogItemId: 'item_plans', fileId: 'photo_plans', sortOrder: 0, createdAt: AT });
  if (soon) store.addProductsServices = [{ id: 'ap_document_printing', subcategoryCode: 'document_printing', express: 'documents', status: 'soon', active: true, sortOrder: 10, name: 'Document printing', version: 1, updatedAt: AT }];
  const local = new Date(Date.now() + 480 * 60000), minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const openMinute = open ? Math.max(0, minute - 60) : (minute + 720) % 1439;
  for (const profile of store.supplierProfiles) {
    profile.schedule = { utcOffsetMinutes: 480, week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: openMinute,
      closesMinute: open ? Math.min(1439, minute + 120) : openMinute + 1 })), closures: [] };
    profile.availability = { nightJobs: 'off', printerDemandPings: true };
  }
  // The second shop is about 300 m north of the first.
  store.supplierProfiles.find(p => p.userId === 'replacement').shop = { ...near(300), label: 'Second' };
  for (let n = 1; n <= clients; n++) {
    store.users.push({ id: `c${n}`, clerkUserId: `clerk_c${n}`, role: 'client', email: `c${n}@example.invalid`, name: `Client ${n}`, accountType: 'individual', createdAt: AT });
    store.userRoleMemberships.push({ userId: `c${n}`, role: 'client', createdAt: AT });
    store.clientProfiles.push({ userId: `c${n}`, clientKind: 'personal', updatedAt: AT });
  }
  configure?.(store);
  await db.transaction(() => saveStore(db, store));
  // The API's boot lifecycle pass kicks an alert pass for any look still pending. A test
  // that inserts looks to be matched in one pass first waits for that boot pass: a far
  // look (no shop within the radius) is pending at boot and matched only by it.
  if (bootLook) await insertLook(db, 'dem_boot', `c${clients}`, docs(1), 500000);
  const api = await apiForTest(t, { ...ENV, ...env, ...(clock ? domainClockEnv(clock) : {}) });
  if (bootLook) await settled(db);
  return { db, api };
}

/** The alerts follow the response; wait until every look has been matched. */
async function settled(db) {
  for (let n = 0; n < 400; n++) {
    if (!(await db.query('SELECT 1 FROM express_demand_events WHERE evaluated_at IS NULL')).rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('clients waiting alerts did not run');
}
const alerts = async db => (await loadStore(db)).notifications.filter(n => n.type === 'printer_demand').sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

test('switch off: a job look is authenticated but takes neither lock and sends no legacy alerts', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { enabled: false });
  // Hold the domain and demand locks in another session throughout the HTTP call.
  await db.transaction(async () => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DEMAND_LOCK]);
    const response = await api('c2', 'POST', '/express/demand', look(docs()), { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true });
  });
  const store = await loadStore(db);
  assert.deepEqual(store.notifications.filter(n => ['printer_demand', 'ops_printer_demand'].includes(n.type)), []);
  assert.ok(store.supplierProfiles.every(p => !p.availability.demandPings?.length));
  assert.equal((await db.query('SELECT 1 FROM notification_push_outbox')).rowCount, 0);
  assert.equal((await api(null, 'POST', '/express/demand', look(docs()))).status, 401);
  assert.equal((await api('supplier', 'POST', '/express/demand', look(docs()))).status, 403);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_demand_events')).rows[0].n, 0);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).status, 404);
});

test('switch off: legacy demand without job still sends the original ping to each nearby owner', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { enabled: false });
  assert.deepEqual((await api('c1', 'POST', '/express/demand', { location: near(400), fulfillmentMode: 'pickup' })).body, { ok: true });
  const sent = await alerts(db);
  assert.deepEqual(sent.map(n => n.userId).sort(), ['replacement', 'supplier']);
  assert.ok(sent.every(n => n.demandVersion === 2 && n.body === 'A client nearby is looking for printing. Open Jobs to choose your availability.'));
  assert.equal((await db.query('SELECT 1 FROM express_demand_events')).rowCount, 0);
});

test('facts are validated; signed-out, shop and job-less looks are refused', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t);
  assert.equal((await api(null, 'POST', '/express/demand', look(docs()))).status, 401);
  assert.equal((await api('supplier', 'POST', '/express/demand', look(docs()))).status, 403);
  assert.equal((await api('c1', 'POST', '/express/demand', look(docs()), { headers: { 'x-gridgo-role': 'supplier' } })).status, 403);
  const refused = async (body, error) => {
    const response = await api('c1', 'POST', '/express/demand', body);
    assert.equal(response.status, 400, JSON.stringify(response.body)); if (error) assert.equal(response.body.error, error);
  };
  await refused({ location: near(400), fulfillmentMode: 'pickup' }, 'express_job_required');
  await refused(look({ ...docs(), paper: 'a0' }), 'invalid_express_demand_job');
  await refused(look({ ...docs(), quantity: 0 }), 'invalid_express_demand_job');
  await refused(look({ ...docs(), quantity: 1.5 }), 'invalid_express_demand_job');
  await refused(look({ ...docs(), planType: 'whiteprint' }), 'invalid_express_demand_job');
  await refused(look({ ...plans(), colour: 'blue' }), 'invalid_express_demand_job');
  await refused(look({ ...plans(), planType: 'blue_paper' }), 'invalid_express_demand_job');
  await refused(look({ ...docs(), fileName: 'thesis.pdf' }), 'invalid_express_demand_job');
  await refused({ ...look(docs()), name: 'Client' }, 'invalid_express_demand');
  await refused(look(docs(), 400, 'courier'), 'invalid_fulfillment_mode');
  await refused({ job: docs() });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_demand_events')).rows[0].n, 0);
  assert.deepEqual((await api('c1', 'POST', '/express/demand', look({ productType: 'plans', paper: 'a1', quantity: 2, colour: 'blue', planType: 'blue_ink' }))).body, { ok: true });
  const { rows } = await db.query('SELECT product_type, fulfillment_mode, facts FROM express_demand_events');
  assert.deepEqual(rows, [{ product_type: 'plans', fulfillment_mode: 'pickup', facts: { paper: 'a1', quantity: 2, colour: 'blue', planType: 'blue_ink' } }]);
});

test('one counted push per new client within the daily budget and radius; the read counts beyond the budget', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { alertsPerDay: 2 });
  assert.deepEqual((await api('c1', 'POST', '/express/demand', look(plans(), 600))).body, { ok: true });
  await settled(db);
  let sent = (await alerts(db)).filter(n => n.shopId === 'supplier');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'A client needs plans now');
  assert.equal(sent[0].body, '2 sheets A1 Whiteprint, 600 m from your shop. Open now and the job can be yours.');
  assert.equal(sent[0].userId, 'supplier'); // Owner only (CEO Q1 open); staff 'other' gets no alert.
  assert.equal(sent[0].demandVersion, 3);
  // The second shop sells no Plans: nothing for it.
  assert.equal((await alerts(db)).filter(n => n.shopId === 'replacement').length, 0);

  await api('c2', 'POST', '/express/demand', look(docs(12, 'bw'), 400));
  await settled(db);
  sent = (await alerts(db)).filter(n => n.shopId === 'supplier');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].title, '2 clients near you want to print now');
  assert.equal(sent[0].demandCount, 1);
  assert.equal(pushMessageFor(sent[0]).category, undefined);
  assert.equal(sent[1].demandCount, 2);
  assert.equal(pushMessageFor(sent[1]).category, 'gridgo_clients_waiting');
  const inbox = await api('supplier', 'GET', '/notifications?role=supplier');
  const grouped = inbox.body.notifications.find(n => n.id === sent[1].id);
  assert.equal(grouped.demandVersion, 3);
  assert.equal(grouped.demandCount, undefined);
  assert.equal(sent[1].body, "You're closed. 12 pages B&W and 2 A1 plans. Nearest is 400 m away.");
  // Budget of 2 spent: later clients are counted but not pushed.
  await api('c3', 'POST', '/express/demand', look(docs(1, 'colour'), 1200));
  await api('c4', 'POST', '/express/demand', look(docs(5, 'colour'), 4900));
  // Outside the 5 km radius: neither counted nor pushed.
  await api('c5', 'POST', '/express/demand', look(docs(), 5200));
  await settled(db);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 2);
  const read = await api('supplier', 'GET', '/me/clients-waiting');
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.count, 4);
  assert.equal(read.body.closed, true);
  assert.deepEqual(read.body.clients, [
    { productType: 'documents', paper: 'a4', quantity: 12, colour: 'bw', distanceMeters: 400, needed: 'now' },
    { productType: 'plans', paper: 'a1', quantity: 2, colour: 'bw', planType: 'whiteprint', distanceMeters: 600, needed: 'now' },
    { productType: 'documents', paper: 'a4', quantity: 1, colour: 'colour', distanceMeters: 1200, needed: 'now' },
    { productType: 'documents', paper: 'a4', quantity: 5, colour: 'colour', distanceMeters: 4900, needed: 'now' },
  ]);
  // The ops desk keeps its inbox row for every alert.
  assert.equal((await loadStore(db)).notifications.filter(n => n.type === 'ops_printer_demand' && n.userId === 'admin').length, 2 + 2);
});

test('repeat looks by one client count once; a sent order ends the wait', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t);
  await api('client', 'POST', '/express/demand', look(docs(), 400));
  await api('client', 'POST', '/express/demand', look(docs(), 400));
  // Inside the knock wait the second look changed nothing; after it, new facts are matched again, still one client.
  await settled(db);
  await db.query("UPDATE express_demand_events SET created_at = created_at - interval '20 minutes', last_seen_at = last_seen_at - interval '20 minutes', expires_at = expires_at - interval '20 minutes'");
  await api('client', 'POST', '/express/demand', look(docs(20), 700));
  await settled(db);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_demand_events')).rows[0].n, 1);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 1);
  const read = await api('supplier', 'GET', '/me/clients-waiting');
  assert.equal(read.body.count, 1); assert.equal(read.body.clients[0].quantity, 20); assert.equal(read.body.clients[0].distanceMeters, 700);
  const { rows: [row] } = await db.query('SELECT extract(epoch FROM expires_at - created_at)::int AS wait FROM express_demand_events');
  assert.equal(row.wait, CLIENT_WAITING_MINUTES * 60); // Still ends an hour after the first look.
  // The client sends a job: they no longer count as waiting.
  await db.query("UPDATE orders SET created_at = now() WHERE client_id = 'client'");
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 0);
});

test('no alert for a product shown as SOON, and none to a shop that is open', { skip: !DATABASE_URL }, async t => {
  await t.test('SOON', async t => {
    const { db, api } = await setup(t, { soon: true });
    await api('c1', 'POST', '/express/demand', look(docs()));
    await settled(db);
    assert.equal((await alerts(db)).length, 0);
    assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 0);
    // Plans are not SOON: they still alert.
    await api('c2', 'POST', '/express/demand', look(plans()));
    await settled(db);
    assert.equal((await alerts(db)).length, 1);
  });
  await t.test('open shop', async t => {
    const { db, api } = await setup(t, { open: true });
    await api('c1', 'POST', '/express/demand', look(docs()));
    await settled(db);
    assert.equal((await alerts(db)).length, 0);
    const read = await api('supplier', 'GET', '/me/clients-waiting');
    assert.equal(read.body.count, 1); assert.equal(read.body.closed, false);
  });
});

test('the read is scoped to the caller\'s shop, owner and staff, and never names the client', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t);
  await api('c1', 'POST', '/express/demand', look(docs(), 400));
  await api('c2', 'POST', '/express/demand', look(plans(), 600));
  await settled(db);
  assert.equal((await api(null, 'GET', '/me/clients-waiting')).status, 401);
  assert.equal((await api('c1', 'GET', '/me/clients-waiting')).status, 403);
  const owner = await api('supplier', 'GET', '/me/clients-waiting');
  const member = await api('other', 'GET', '/me/clients-waiting', null, staff);
  assert.equal(member.status, 200, JSON.stringify(member.body));
  assert.deepEqual(member.body, owner.body);
  assert.equal(owner.body.count, 2);
  // A shop that moves its point after the match cannot re-measure the clients from there.
  await db.query("UPDATE supplier_profiles SET shop_lat = shop_lat + 0.03 WHERE user_id = 'supplier'");
  assert.deepEqual((await api('supplier', 'GET', '/me/clients-waiting')).body.clients.map(row => row.distanceMeters), [400, 600]);
  // Staff cannot read another shop by naming it.
  assert.equal((await api('other', 'GET', '/me/clients-waiting', null, { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'replacement' } })).status, 403);
  // The second shop sells documents only: it sees the documents client alone.
  const second = await api('replacement', 'GET', '/me/clients-waiting');
  assert.equal(second.body.count, 1); assert.equal(second.body.clients[0].productType, 'documents');
  const text = JSON.stringify([owner.body, second.body, await alerts(db)]);
  for (const secret of ['"c1"', '"c2"', 'Client 1', 'example.invalid', String(near(400).lat), 'clientId']) assert.ok(!text.includes(secret), secret);
  for (const row of owner.body.clients) assert.deepEqual(Object.keys(row).filter(k => !['productType', 'paper', 'quantity', 'colour', 'planType', 'distanceMeters', 'needed'].includes(k)), []);
});

test('two looks at once: one client stays one row; two clients both count and one shop gets a budgeted push each', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t);
  const otherApi = await apiForTest(t, ENV);
  const same = await Promise.all([api, otherApi, api, otherApi].map(call => call('c1', 'POST', '/express/demand', look(docs()))));
  for (const response of same) assert.deepEqual(response.body, { ok: true });
  // One pass can take every look so far, so the first client's ends before the next two look.
  await settled(db);
  const both = await Promise.all([api('c2', 'POST', '/express/demand', look(plans(), 500)), otherApi('c3', 'POST', '/express/demand', look(docs(3), 800))]);
  for (const response of both) assert.deepEqual(response.body, { ok: true });
  await settled(db);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM express_demand_events WHERE client_id = 'c1'")).rows[0].n, 1);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 3);
  const sent = (await alerts(db)).filter(n => n.shopId === 'supplier');
  // Looks that land in one pass share one alert: two or three alerts, never more.
  assert.ok(sent.length >= 2 && sent.length <= 3, String(sent.length));
  assert.equal(sent.at(-1).title, '3 clients near you want to print now');
  const history = (await loadStore(db)).supplierProfiles.find(p => p.userId === 'supplier').availability.demandPings;
  assert.equal(history.length, sent.length);
  assert.deepEqual(history.flatMap(p => p.clientIds).sort(), ['c1', 'c2', 'c3']);
});

test('delivery drops a waiting push once the shop opens; each push replaces the last on the lock screen', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t);
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  const notice = (await alerts(db)).find(n => n.shopId === 'supplier');
  const at = new Date().toISOString();
  const loaded = await loadDeliveryStore(db, { userIds: ['supplier'], notificationIds: [notice.id] });
  const device = { userId: 'supplier', appRole: 'supplier', platform: 'android' };
  assert.equal(deviceAcceptsNotification(loaded, device, loaded.notifications[0], at), true);
  assert.equal(deviceAcceptsNotification(loaded, device, loaded.notifications[0], new Date(Date.parse(notice.expiresAt) + 1000).toISOString()), false);
  const profile = loaded.supplierProfiles.find(p => p.userId === 'supplier');
  profile.availability = { ...profile.availability, openUntil: new Date(Date.now() + 3600000).toISOString() };
  profile.isClosed = false;
  profile.schedule = { utcOffsetMinutes: 480, week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 0, closesMinute: 1439 })), closures: [] };
  assert.equal(deviceAcceptsNotification(loaded, device, loaded.notifications[0], at), false);
  const message = pushMessageFor(notice, {}, { at });
  assert.deepEqual(message.data, { notificationId: notice.id, at: notice.at, type: 'printer_demand', demandVersion: '3' });
  assert.equal(message.collapseKey, 'clients-waiting-supplier');
  const body = fcmRequestBody(message, 'token');
  assert.equal(body.message.android.notification.tag, 'clients-waiting-supplier');
  assert.equal(body.message.apns.headers['apns-collapse-id'], 'clients-waiting-supplier');
  assert.ok(message.ttlSeconds <= CLIENT_WAITING_MINUTES * 60);
});

test('copy: both forms of screen 5, with "now" and at most three jobs named', () => {
  const doc = (quantity, colour, distanceMeters) => ({ productType: 'documents', facts: { paper: 'a4', quantity, colour }, distanceMeters });
  const plan = (quantity, distanceMeters) => ({ productType: 'plans', facts: { paper: 'a1', quantity, colour: 'bw', planType: 'whiteprint' }, distanceMeters });
  assert.deepEqual(clientsWaitingCopy([doc(12, 'bw', 400), plan(2, 600), doc(1, 'colour', 1200)]), {
    title: '3 clients near you want to print now',
    body: "You're closed. 12 pages B&W, 2 A1 plans and 1 page colour. Nearest is 400 m away." });
  assert.deepEqual(clientsWaitingCopy([plan(2, 600)]), { title: 'A client needs plans now',
    body: '2 sheets A1 Whiteprint, 600 m from your shop. Open now and the job can be yours.' });
  assert.deepEqual(clientsWaitingCopy([doc(1, 'bw', 100)]), { title: 'A client needs documents now',
    body: '1 page B&W, 100 m from your shop. Open now and the job can be yours.' });
  assert.equal(clientsWaitingCopy([doc(12, 'bw', 400), plan(1, 600), doc(1, 'colour', 1200), doc(3, 'bw', 2000), plan(4, 3000)]).body,
    "You're closed. 12 pages B&W, 1 A1 plan, 1 page colour and 2 more. Nearest is 400 m away.");
  assert.deepEqual([400, 1000, 1200, 8000, 4950].map(distanceWords), ['400 m', '1 km', '1.2 km', '8 km', '5 km']);
});

/* ---- Review fixes (B1-B5, F1, F2, F4, F5) ---- */

const insertLook = (db, id, clientId, job, meters, minutesAgo = 0) => db.query(`INSERT INTO express_demand_events
  (id, client_id, product_type, fulfillment_mode, facts, lat, lng, created_at, last_seen_at, expires_at)
  VALUES ($1, $2, $3, 'pickup', $4::jsonb, $5, $6, now() - make_interval(mins => $7), now() - make_interval(mins => $7),
    now() - make_interval(mins => $7) + interval '60 minutes')`,
[id, clientId, job.productType, JSON.stringify(Object.fromEntries(Object.entries(job).filter(([k]) => k !== 'productType'))), near(meters).lat, near(meters).lng, minutesAgo]);

test('B1: a waiting alert is delivered by the outbox worker to the phone and to Web Push', { skip: !DATABASE_URL }, async t => {
  const { createOutboxWorker } = await import('../src/push-outbox.js');
  const { loadPushDeliveryStore } = await import('../src/postgres-store.js');
  // The worker under test must be the only drain. The API has no FCM account here, and an incomplete VAPID
  // configuration leaves its Web Push unconfigured too, so its own drain never claims an outbox row. With Web
  // Push live, the API drain was still mid-pass when the test reset the rows and claimed the printer_demand
  // row through its real sender, leaving the fake sender with nothing to count.
  const { db, api } = await setup(t, { env: { VAPID_SUBJECT: 'mailto:incomplete@example.invalid' } });
  const store = await loadStore(db), at = new Date().toISOString();
  store.deviceTokens.push({ id: 'phone_supplier', userId: 'supplier', platform: 'android', appRole: 'supplier', token: 'token_supplier', createdAt: at, updatedAt: at });
  await db.transaction(() => saveStore(db, store));
  await db.query(`INSERT INTO web_push_subscriptions (id, endpoint, p256dh, auth, user_id) VALUES ('web_supplier', 'https://push.example.invalid/1', 'key', 'auth', 'supplier')`);
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  // Nothing has touched the queued rows: both destinations wait, untried, for the worker under test.
  const queued = await db.query('SELECT 1 FROM notification_push_outbox WHERE status <> $1 OR attempts > 0', ['pending']);
  assert.equal(queued.rowCount, 0);
  const phone = [], web = [];
  const sender = list => ({ configured: true, send: async (message, devices) => { list.push(message); return devices.map(d => ({ deviceId: d.id, ok: true, prune: false })); } });
  await createOutboxWorker({ database: db, loadStore: loadPushDeliveryStore, delivery: sender(phone), webDelivery: sender(web) })();
  const notice = (await alerts(db)).find(n => n.userId === 'supplier');
  for (const all of [phone, web]) {
    const sent = all.filter(message => message.data.type === 'printer_demand');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, notice.title);
    assert.equal(sent[0].collapseKey, 'clients-waiting-supplier');
  }
  const { rows } = await db.query('SELECT status FROM notification_push_outbox WHERE notification_id = $1 ORDER BY id', [notice.id]);
  assert.deepEqual(rows.map(row => row.status), ['delivered', 'delivered']);

  // Replay after a long job arrived. Neither destination should hear the stale count.
  await db.query("UPDATE order_jobs SET state='production', estimated_hours=25 WHERE id='job'");
  await db.query("UPDATE notification_push_outbox SET status='pending', next_attempt_at=now() WHERE notification_id=$1", [notice.id]);
  await createOutboxWorker({ database: db, loadStore: loadPushDeliveryStore, delivery: sender(phone), webDelivery: sender(web) })();
  const retry = await db.query('SELECT status FROM notification_push_outbox WHERE notification_id=$1', [notice.id]);
  assert.deepEqual(retry.rows.map(row => row.status), ['suppressed', 'suppressed']);
});

async function setupDemandDelivery(t, clock = Date.now) {
  const { createOutboxWorker } = await import('../src/push-outbox.js');
  const { loadPushDeliveryStore } = await import('../src/postgres-store.js');
  const { db, api } = await setup(t, { configure(store) {
    store.deviceTokens.push({ id: 'phone_supplier', userId: 'supplier', platform: 'android', appRole: 'supplier',
      token: 'token_supplier', createdAt: AT, updatedAt: AT });
  } });
  const sent = [];
  const drain = createOutboxWorker({ database: db, loadStore: loadPushDeliveryStore, clock, delivery: {
    configured: true, async send(message) {
      if (message.data.type === 'printer_demand') sent.push(message);
      return [{ ok: true }];
    },
  } });
  return { db, api, drain, sent };
}

test('queued demand and the live list stop counting orders sent and services changed to SOON', { skip: !DATABASE_URL }, async t => {
  const { db, api, drain, sent } = await setupDemandDelivery(t);
  await api('client', 'POST', '/express/demand', look(docs()));
  await settled(db);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 1);
  await db.query("UPDATE orders SET created_at = now() WHERE client_id = 'client'");
  await drain();
  assert.equal(sent.length, 0);

  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  const store = await loadStore(db);
  store.addProductsServices = [{ id: 'ap_docs', subcategoryCode: 'document_printing', status: 'soon',
    active: true, sortOrder: 10, name: 'Documents', version: 1, updatedAt: AT }];
  await db.transaction(() => saveStore(db, store));
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 0);
  await drain();
  assert.equal(sent.length, 0);
  await api('c2', 'POST', '/express/demand', look(plans()));
  await settled(db);
  await drain();
  assert.deepEqual(sent.map(m => m.title), ['A client needs plans now']);
});

test('only the newest counted alert leaves the queue and a partial expiry suppresses its retry', { skip: !DATABASE_URL }, async t => {
  let now = Date.now();
  const { db, api, drain, sent } = await setupDemandDelivery(t, () => now);
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  await api('c2', 'POST', '/express/demand', look(plans()));
  await settled(db);
  const notices = (await alerts(db)).filter(n => n.shopId === 'supplier');
  assert.equal(notices.length, 2);
  now = Date.parse(notices[1].at);
  await drain();
  assert.deepEqual(sent.map(m => m.title), ['2 clients near you want to print now']);
  await db.query("UPDATE express_demand_events SET expires_at=$1 WHERE client_id='c1'", [new Date(now + 1000)]);
  await db.query("UPDATE notification_push_outbox SET status='pending', next_attempt_at=now() WHERE notification_id=$1", [notices[1].id]);
  now += 1000;
  await drain();
  assert.equal(sent.length, 1);
});

test('B2: a shop that cannot work, or a person who is no longer a supplier, cannot read the waiting list', { skip: !DATABASE_URL }, async t => {
  for (const [name, change] of [
    ['suspended approval', "UPDATE approval_cases SET status = 'suspended', suspension_reason = 'Review' WHERE user_id = 'supplier' AND kind = 'supplier'"],
    ['rejected approval', "UPDATE approval_cases SET status = 'rejected', rejection_reason = 'Review' WHERE user_id = 'supplier' AND kind = 'supplier'"],
  ]) {
    await t.test(name, async t => {
      const { db, api } = await setup(t);
      await api('c1', 'POST', '/express/demand', look(docs()));
      await settled(db);
      assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 1);
      await db.query(change);
      assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).status, 403);
      assert.equal((await api('other', 'GET', '/me/clients-waiting', null, staff)).status, 403);
    });
  }
  await t.test('revoked supplier membership', async t => {
    const { db, api } = await setup(t);
    await api('c1', 'POST', '/express/demand', look(docs()));
    await settled(db);
    await db.query("DELETE FROM user_role_memberships WHERE user_id = 'supplier' AND role = 'supplier'");
    await db.query("DELETE FROM shop_memberships WHERE user_id = 'supplier'");
    const read = await api('supplier', 'GET', '/me/clients-waiting');
    assert.equal(read.status, 403, JSON.stringify(read.body));
  });
  await t.test('suspended client', async t => {
    const { db, api } = await setup(t);
    await db.query("UPDATE users SET account_status = 'suspended', account_status_reason = 'Review', account_status_at = now(), account_status_by = 'admin' WHERE id = 'c1'");
    assert.equal((await api('c1', 'POST', '/express/demand', look(docs()))).status, 403);
    assert.equal((await db.query('SELECT 1 FROM express_demand_events')).rowCount, 0);
  });
});

test('B3: several clients in one pass make one grouped alert, spend one budget unit, and none re-triggers that day', { skip: !DATABASE_URL }, async t => {
  // c5's far look holds nothing; it only proves the boot pass is over before c1 and c2 look.
  const { db, api } = await setup(t, { bootLook: true });
  await insertLook(db, 'dem_a', 'c1', docs(12, 'bw'), 400);
  await insertLook(db, 'dem_b', 'c2', plans(2), 600);
  await api('c3', 'POST', '/express/demand', look(docs(1, 'colour'), 1200)); // Kicks one pass over all three.
  await settled(db);
  let sent = (await alerts(db)).filter(n => n.shopId === 'supplier');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, '3 clients near you want to print now');
  assert.equal(sent[0].body, "You're closed. 12 pages B&W, 2 A1 plans and 1 page colour. Nearest is 400 m away.");
  let loaded = await loadStore(db);
  const history = loaded.supplierProfiles.find(p => p.userId === 'supplier').availability.demandPings;
  assert.equal(history.length, 1);
  assert.deepEqual([...history[0].clientIds].sort(), ['c1', 'c2', 'c3']);
  assert.equal(loaded.notifications.filter(n => n.type === 'ops_printer_demand' && n.userId === 'admin' && n.occurrenceKey?.includes(':supplier:')).length, 1);
  // A grouped client looking again with new facts after the wait does not alert again today.
  await db.query("UPDATE express_demand_events SET created_at = created_at - interval '20 minutes', last_seen_at = last_seen_at - interval '20 minutes' WHERE client_id = 'c1'");
  await api('c1', 'POST', '/express/demand', look(docs(30, 'bw'), 400));
  await settled(db);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 1);
  // A new client does, with the next budget unit.
  await api('c4', 'POST', '/express/demand', look(docs(2, 'bw'), 900));
  await settled(db);
  sent = (await alerts(db)).filter(n => n.shopId === 'supplier');
  assert.equal(sent.length, 2); assert.equal(sent[1].title, '4 clients near you want to print now');
});

test('B4: repeat looks inside the knock wait are ignored, a look never extends the wait, and a flooding client is rate limited', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t);
  await api('c1', 'POST', '/express/demand', look(docs(1)));
  await settled(db);
  const first = (await db.query('SELECT * FROM express_demand_events')).rows[0];
  // Inside the knock wait (15 minutes): no update, no new matching pass, no later expiry.
  for (const quantity of [2, 3, 4]) assert.deepEqual((await api('c1', 'POST', '/express/demand', look(docs(quantity), 300 + quantity))).body, { ok: true });
  let row = (await db.query('SELECT * FROM express_demand_events')).rows[0];
  assert.deepEqual(row.facts, first.facts); assert.equal(+row.expires_at, +first.expires_at); assert.ok(row.evaluated_at);
  // After the wait the look refreshes the facts, but the wait still ends one hour after the first look.
  await db.query("UPDATE express_demand_events SET created_at = created_at - interval '50 minutes', last_seen_at = last_seen_at - interval '50 minutes', expires_at = expires_at - interval '50 minutes'");
  await api('c1', 'POST', '/express/demand', look(docs(7)));
  row = (await db.query('SELECT * FROM express_demand_events')).rows[0];
  assert.equal(row.facts.quantity, 7);
  assert.equal(+row.expires_at, +row.created_at + CLIENT_WAITING_MINUTES * 60000);
  await settled(db);
  // Flooding: past the limit a look is answered but writes nothing.
  for (let n = 0; n < 30; n++) await api('c2', 'POST', '/express/demand', look(docs(1)));
  await settled(db);
  await db.query("UPDATE express_demand_events SET created_at = created_at - interval '20 minutes', last_seen_at = last_seen_at - interval '20 minutes' WHERE client_id = 'c2'");
  const before = (await db.query("SELECT last_seen_at FROM express_demand_events WHERE client_id = 'c2'")).rows[0].last_seen_at;
  assert.deepEqual((await api('c2', 'POST', '/express/demand', look(docs(9)))).body, { ok: true });
  assert.equal(+(await db.query("SELECT last_seen_at FROM express_demand_events WHERE client_id = 'c2'")).rows[0].last_seen_at, +before);
});

test('B5: an online delivery-only home printer counts as open: no alert, and its list says it is not closed', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { open: true });
  const store = await loadStore(db), profile = store.supplierProfiles.find(p => p.userId === 'supplier');
  // GRIDGO's delivery hours open all day, so the test does not depend on the clock.
  store.settings.operatingHours = { schedule: { utcOffsetMinutes: 480, week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 0, closesMinute: 1439 })), closures: [] } };
  Object.assign(profile, { supplierType: 'home', pickupAvailable: false, homePrinter: { barangay: 'Test barangay', street: 'Street', propertyType: 'boarding_house',
    startedAt: AT, pinChangedAt: AT, starterApprovedAt: AT, online: true, location: { ...SHOP, at: AT } } });
  await db.transaction(() => saveStore(db, store));
  const { shopOpenForExpress } = await import('../src/shop-availability.js');
  const reloaded = (await loadStore(db)).supplierProfiles.find(p => p.userId === 'supplier');
  assert.equal(shopOpenForExpress(reloaded, store.settings, new Date().toISOString()), true);
  await api('c1', 'POST', '/express/demand', look(docs(), 400, 'delivery'));
  await settled(db);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 0);
  const read = await api('supplier', 'GET', '/me/clients-waiting');
  assert.equal(read.status, 200, JSON.stringify(read.body)); assert.equal(read.body.closed, false);
});

test('F1, F2, F4: kept distances, plan sizes as written, hidden shops and SOON by subcategory', { skip: !DATABASE_URL }, async t => {
  await t.test('a client who only changes the job keeps the distance', async t => {
    const { db, api } = await setup(t);
    await api('c1', 'POST', '/express/demand', look(docs(12), 400));
    await settled(db);
    await db.query("UPDATE supplier_profiles SET shop_lat = shop_lat + 0.003 WHERE user_id = 'supplier'");
    await db.query("UPDATE express_demand_events SET created_at = created_at - interval '20 minutes', last_seen_at = last_seen_at - interval '20 minutes'");
    await api('c1', 'POST', '/express/demand', look(docs(13), 400));
    await settled(db);
    const read = await api('supplier', 'GET', '/me/clients-waiting');
    assert.equal(read.body.clients[0].quantity, 13); assert.equal(read.body.clients[0].distanceMeters, 400);
  });
  await t.test('plan sizes keep their written form', async t => {
    const { db, api } = await setup(t);
    await api('c1', 'POST', '/express/demand', look({ ...plans(2), paper: '24x36' }, 600));
    await settled(db);
    assert.equal((await alerts(db)).find(n => n.shopId === 'supplier').body, '2 sheets 24x36 Whiteprint, 600 m from your shop. Open now and the job can be yours.');
    assert.equal(clientsWaitingCopy([{ productType: 'plans', facts: { paper: '24x36', quantity: 1, colour: 'bw', planType: 'whiteprint' }, distanceMeters: 100 },
      { productType: 'plans', facts: { paper: 'a0', quantity: 3, colour: 'bw', planType: 'whiteprint' }, distanceMeters: 200 }]).body,
    "You're closed. 1 24x36 plan and 3 A0 plans. Nearest is 100 m away.");
  });
  await t.test('a shop hidden from clients on the map is not matched', async t => {
    const { db, api } = await setup(t);
    await db.query("UPDATE supplier_profiles SET visible_to_clients = false WHERE user_id = 'supplier'");
    await api('c1', 'POST', '/express/demand', look(docs()));
    await settled(db);
    assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 0);
    assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 0);
  });
  await t.test('a SOON service for the subcategory blocks the product even without an Express tag', async t => {
    const { db, api } = await setup(t);
    const store = await loadStore(db);
    store.addProductsServices = [{ id: 'ap_document_printing', subcategoryCode: 'document_printing', express: null, status: 'soon', active: true, sortOrder: 10, name: 'Document printing', version: 1, updatedAt: AT }];
    await db.transaction(() => saveStore(db, store));
    await api('c1', 'POST', '/express/demand', look(docs()));
    await settled(db);
    assert.equal((await alerts(db)).length, 0);
  });
});

test('F5: mute, radius, own shop, review data, day rollover, the 50-row cap, the 48-hour purge and the read method', { skip: !DATABASE_URL }, async t => {
  await t.test('muted shop, custom radius and day rollover', async t => {
    const { db, api } = await setup(t);
    const store = await loadStore(db);
    store.settings.shopMoney = { ...store.settings.shopMoney, demandRadiusMeters: 1000 };
    store.supplierProfiles.find(p => p.userId === 'replacement').availability.printerDemandPings = false;
    // Yesterday's spent budget does not carry over.
    const yesterday = new Date(Date.now() - 86400000).toISOString();
    store.supplierProfiles.find(p => p.userId === 'supplier').availability.demandPings =
      [1, 2, 3].map(n => ({ day: 'x', night: 'x', clientId: `old${n}`, at: yesterday }));
    await db.transaction(() => saveStore(db, store));
    await api('c1', 'POST', '/express/demand', look(docs(), 900));
    await api('c2', 'POST', '/express/demand', look(docs(), 1100)); // Beyond the 1 km radius of the main shop.
    await settled(db);
    const sent = await alerts(db);
    assert.equal(sent.filter(n => n.shopId === 'replacement').length, 0);
    assert.equal(sent.filter(n => n.shopId === 'supplier').length, 1);
    assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 1);
  });
  await t.test('own shop and review data are never counted', async t => {
    const { db, api } = await setup(t);
    await db.query("UPDATE users SET review_data = true WHERE id = 'c2'");
    await api('other', 'POST', '/express/demand', look(docs())); // The shop's own staff member, looking as a client.
    await api('c2', 'POST', '/express/demand', look(docs()));
    await settled(db);
    assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 0);
    assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 0);
  });
  await t.test('50 rows at most, the count covers all; old rows are purged; the read takes GET only', async t => {
    const { db, api } = await setup(t, { clients: 55 });
    for (let n = 2; n <= 55; n++) await insertLook(db, `dem_${n}`, `c${n}`, docs(n), 100 + n * 10);
    await api('c1', 'POST', '/express/demand', look(docs(1), 110)); // Kicks the pass.
    await settled(db);
    const read = await api('supplier', 'GET', '/me/clients-waiting');
    assert.equal(read.body.count, 55); assert.equal(read.body.clients.length, 50);
    assert.equal((await api('supplier', 'POST', '/me/clients-waiting', {})).status, 405);
    assert.equal((await api('other', 'POST', '/me/clients-waiting', {}, staff)).status, 403);
    const { purgeDemandEvents } = await import('../src/clients-waiting.js');
    await insertLook(db, 'dem_old', 'c2', docs(), 400, 49 * 60 + 60);
    await insertLook(db, 'dem_keep', 'c3', docs(), 400, 47 * 60 + 60);
    await purgeDemandEvents(db, new Date().toISOString());
    const ids = (await db.query("SELECT id FROM express_demand_events WHERE id IN ('dem_old','dem_keep')")).rows.map(r => r.id);
    assert.deepEqual(ids, ['dem_keep']);
  });
});

const evening = '2026-10-05T21:00:00+08:00';
const morning = '2026-10-06T07:00:00+08:00';
const businessHours = { utcOffsetMinutes: 480, closures: [],
  week: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 480, closesMinute: 1020 })) };

test('shop status gates each night preference separately, owner writes only, preserving omitted settings', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { enabled: false, clock: evening });
  const read = async () => (await api('supplier', 'GET', '/me/shop-status')).body;
  const patch = fields => api('supplier', 'PATCH', '/me/shop-status', { expectedVersion: 1, ...fields });
  const off = await read();
  const revised = version => ({ ...off, version, hours: { ...off.hours, version } });
  for (const key of ['nightKnocks', 'clientsWaitingNight']) {
    assert.ok(!Object.hasOwn(off, key));
    assert.equal((await patch({ [key]: true })).body.error, 'invalid_shop_status');
  }
  const flags = (knock, clientsWaiting) => db.query('UPDATE platform_settings SET settings = settings || $1::jsonb WHERE singleton',
    [{ knock: { enabled: knock }, clientsWaiting: { enabled: clientsWaiting } }]);
  await flags(true, false);
  assert.deepEqual(await read(), { ...off, nightKnocks: true });
  await flags(false, true);
  assert.deepEqual(await read(), { ...off, clientsWaitingNight: true });
  await flags(true, true);
  const both = { nightKnocks: false, clientsWaitingNight: false };
  const staffRead = await api('other', 'GET', '/me/shop-status', null, staff);
  assert.equal(staffRead.body.nightKnocks, true);
  assert.equal(staffRead.body.clientsWaitingNight, true);
  assert.equal((await api('other', 'PATCH', '/me/shop-status', { expectedVersion: 1, ...both }, staff)).status, 403);
  for (const key of Object.keys(both)) assert.equal((await patch({ [key]: 'false' })).status, 400);
  assert.deepEqual((await patch(both)).body, { ...revised(2), ...both });
  assert.equal((await patch({ nightKnocks: true })).status, 409);
  assert.equal((await patch({ expectedVersion: 2, printerDemandPings: true })).status, 200);
  assert.deepEqual(await read(), { ...revised(3), ...both });
  await flags(false, false);
  assert.deepEqual(await read(), revised(3));
});

test('night mute respects 21:00, closed days, opening and queued retries without using a budget slot', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { clock: evening, configure: store => {
    for (const p of store.supplierProfiles) p.schedule = businessHours;
  } });
  assert.equal((await api('supplier', 'PATCH', '/me/shop-status', { expectedVersion: 1, clientsWaitingNight: false })).status, 200);
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  const store = await loadStore(db);
  const profile = store.supplierProfiles.find(p => p.userId === 'supplier');
  assert.equal(profile.availability.demandPings, undefined);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 1);
  const sent = await alerts(db);
  assert.deepEqual(sent.map(n => n.shopId), ['replacement']);
  const retry = { ...sent[0], shopId: 'supplier', userId: 'supplier', at: '2026-10-05T20:59:00+08:00' };
  const phone = { userId: 'supplier', appRole: 'supplier', platform: 'ios' };
  assert.equal(deviceAcceptsNotification(store, phone, retry, retry.at), true);
  assert.equal(deviceAcceptsNotification(store, phone, retry, evening), false);
  assert.equal(nightPingsMuted(profile, '2026-10-11T15:00:00+08:00'), true);
  assert.equal(nightPingsMuted(profile, '2026-10-12T07:59:59+08:00'), true);
  assert.equal(nightPingsMuted(profile, '2026-10-12T08:00:00+08:00'), false);
  assert.equal(nightPingsMuted(profile, '2026-10-12T17:00:00+08:00'), false);
});

test('07:00 lifecycle recap counts distinct closed matches beyond budget, once across replicas', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { clock: evening, alertsPerDay: 1, configure: store => {
    for (const p of store.supplierProfiles) p.schedule = businessHours;
    store.supplierProfiles.find(p => p.userId === 'replacement').availability.openUntil = '2026-10-05T22:00:00+08:00';
    store.deviceTokens.push({ id: 'owner_phone', userId: 'supplier', appRole: 'supplier', platform: 'ios',
      token: 'test_owner_phone', createdAt: AT, updatedAt: AT });
  } });
  for (const client of ['c1', 'c2']) {
    await api(client, 'POST', '/express/demand', look(docs()));
    await settled(db);
  }
  assert.equal((await alerts(db)).length, 1);
  // A client who looked twice counts once. Another day's look cannot count.
  await db.query(`INSERT INTO express_demand_events
    (id, client_id, product_type, fulfillment_mode, facts, lat, lng, created_at, last_seen_at, expires_at, evaluated_at, closed_matches)
    SELECT 'again', client_id, product_type, fulfillment_mode, facts, lat, lng, created_at, last_seen_at, expires_at, evaluated_at,
      closed_matches || '{"2026-10-06":["replacement"]}'::jsonb FROM express_demand_events WHERE client_id='c1'`);
  await api('supplier', 'PATCH', '/me/shop-status', { expectedVersion: 1, clientsWaitingNight: false });
  const neverSave = () => assert.fail('unexpected recap');
  const check = at => createRecapSweep({ database: db, id, save: neverSave, now: () => at })();
  await check('2026-10-06T06:59:59+08:00');
  assert.equal((await db.query('SELECT * FROM express_demand_recap_runs')).rowCount, 0);
  // A failed save rolls the daily claim back, so the boot tick can retry.
  await assert.rejects(createRecapSweep({ database: db, id, now: () => morning,
    save: () => { throw new Error('retry me'); } })(), /retry me/);
  await apiForTest(t, { ...ENV, ...domainClockEnv(morning) });
  for (let i = 0; i < 250 && !(await db.query('SELECT 1 FROM express_demand_recap_runs')).rowCount; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  await check(morning);
  await check('2026-10-06T07:30:00+08:00');
  const store = await loadStore(db);
  const notices = store.notifications.filter(n => n.type === 'clients_waiting_recap');
  assert.deepEqual(notices.map(n => n.userId), ['supplier']);
  const [notice] = notices;
  assert.equal(notice.title, 'You missed 2 clients yesterday');
  assert.equal(notice.body, 'They looked for prints near you while you were closed. Turn on Open for a while next time.');
  assert.equal((await db.query('SELECT 1 FROM notification_push_outbox WHERE notification_id=$1', [notice.id])).rowCount, 1);
  assert.equal(store.supplierProfiles.find(p => p.userId === 'supplier').availability.demandPings.length, 1);
  assert.deepEqual(store.notifications.filter(n => n.type === 'ops_clients_waiting_recap').map(n => n.userId).sort(), ['admin', 'ops']);
  const delivery = await loadDeliveryStore(db, { userIds: ['supplier'], notificationIds: [notice.id] });
  const phone = { userId: 'supplier', appRole: 'supplier', platform: 'ios' };
  assert.ok(deviceAcceptsNotification(delivery, phone, notice, morning));
  delivery.settings.clientsWaiting.enabled = false;
  assert.equal(deviceAcceptsNotification(delivery, phone, notice, morning), false);
  const message = pushMessageFor(notice);
  assert.equal(message.title, notice.title);
  assert.deepEqual(Object.keys(message.data).sort(), ['at', 'notificationId', 'type']);
  for (const platform of ['android', 'ios']) {
    const payload = fcmRequestBody(message, 'test', { platform }).message;
    assert.deepEqual(payload.data, message.data);
    assert.equal(payload.notification.title, notice.title);
    assert.equal(payload.apns.payload.aps.category, undefined);
    assert.equal(payload.android.notification.click_action, undefined);
    assert.equal(payload.android.ttl, '18000s');
    assert.equal(payload.apns.headers['apns-expiration'], String(Date.parse(notice.expiresAt) / 1000));
  }
});

test('no recap with zero misses, master mute or release switch off', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { clock: evening, configure: store => {
    for (const p of store.supplierProfiles) p.schedule = businessHours;
  } });
  const check = at => createRecapSweep({ database: db, id, now: () => at, save: () => assert.fail('unexpected recap') })();
  await check('2026-10-05T07:00:00+08:00');
  await api('c1', 'POST', '/express/demand', look(plans()));
  await settled(db);
  await db.query(`UPDATE platform_settings SET settings=jsonb_set(settings,'{clientsWaiting,enabled}','false')`);
  await check(morning);
  assert.equal((await db.query("SELECT 1 FROM express_demand_recap_runs WHERE missed_day='2026-10-05'")).rowCount, 0);
  await db.query(`UPDATE platform_settings SET settings=jsonb_set(settings,'{clientsWaiting,enabled}','true')`);
  assert.equal((await api('supplier', 'PATCH', '/me/shop-status', { expectedVersion: 1, printerDemandPings: false })).status, 200);
  await check(morning);
});

test('temporary opening needs room for both the queue and turnaround, even for a manual closure', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { clock: evening, configure: store => {
    for (const profile of store.supplierProfiles) {
      profile.schedule = businessHours;
      profile.isClosed = true;
    }
    store.orderJobs[0].state = 'production';
    store.orderJobs[0].estimatedHours = 4; // At 21:00 both the longest preset and midnight are three hours away.
    // The other shop fits exactly. The closing instant is inclusive.
    Object.assign(store.catalogItems.find(item => item.supplierId === 'replacement'), { turnaroundHours: 1, turnaroundMinutes: 60 });
    store.files.push({ fileId: 'art_c1', ownerId: 'c1', purpose: 'artwork', state: 'ready', objectKey: 'client/test.pdf',
      declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'test.pdf',
      size: 100, createdAt: AT, detected: { pageCount: 12 }, artworkCheck: { status: 'passed' }, references: [] });
  } });
  const count = async shop => (await api(shop, 'GET', '/me/clients-waiting')).body.count;
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  assert.deepEqual((await alerts(db)).map(n => n.shopId), ['replacement']);
  assert.equal(await count('supplier'), 0);
  assert.equal(await count('replacement'), 1);
  const event = (await db.query('SELECT matched_shop_ids, closed_matches FROM express_demand_events')).rows[0];
  assert.deepEqual(event.matched_shop_ids, ['replacement']);
  assert.deepEqual(Object.values(event.closed_matches), [['replacement']]);
  for (const shop of ['supplier', 'replacement']) {
    const res = await api(shop, 'PATCH', '/me/shop-status', { expectedVersion: 1, openFor: 60 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  const map = async () => {
    const res = await api('c1', 'POST', '/express/shops', { location: SHOP, fulfillmentMode: 'pickup', includeUnavailable: true,
      acceptFirst: true, files: [{ fileId: 'art_c1', copies: 1, colour: 'bw', paper: 'a4', sides: 'one',
        layout: 'fit_to_paper', acceptedWarnings: [] }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return Object.fromEntries(res.body.shops.map(card => [card.supplierId, card]));
  };
  const first = await map();
  assert.equal(first.supplier.unavailableReason, 'express_night_capacity');
  assert.equal(first.supplier.selectable, false);
  assert.equal(first.replacement.selectable, true);
  assert.equal(first.replacement.quote.status, 'priced');
  await db.query("UPDATE platform_settings SET settings=jsonb_set(settings,'{closedShopPrice}', '{\"enabled\":true}')");
  const second = await map();
  assert.equal(second.supplier.unavailableReason, 'express_night_capacity');
  assert.deepEqual(second.replacement.price, first.replacement.price);
  await api('c2', 'POST', '/express/demand', look(docs()));
  await settled(db);
  assert.equal(await count('supplier'), 0);
  assert.equal(await count('replacement'), 2);
});

test('a three-hour opening can fit work beyond midnight, until the shop chooses one hour', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { clock: '2026-10-05T23:30:00+08:00', configure: store => {
    for (const profile of store.supplierProfiles) profile.schedule = businessHours;
    // Two hours of existing work plus one minute of printing.
    store.orderJobs[0].state = 'production';
  } });
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 1);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 1);
  assert.equal((await api('supplier', 'PATCH', '/me/shop-status', { expectedVersion: 1, openFor: 60 })).status, 200);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 0);
});

test('a closed shop can fit work until Manila midnight beyond its longest preset', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { clock: '2026-10-05T18:00:00+08:00', configure: store => {
    for (const profile of store.supplierProfiles) profile.isClosed = true;
    Object.assign(store.orderJobs[0], { state: 'production', estimatedHours: 4 });
  } });
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 1);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 1);
});

test('a queue change rechecks existing matches for the waiting list and grouped alerts', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t);
  await api('c1', 'POST', '/express/demand', look(docs()));
  await settled(db);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 1);
  await db.query("UPDATE order_jobs SET state='production', estimated_hours=25 WHERE id='job'");
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 0);
  await api('c2', 'POST', '/express/demand', look(docs()));
  await settled(db);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 1);
  assert.equal((await api('other', 'GET', '/me/clients-waiting', null, staff)).body.count, 0);
});
