import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadDeliveryStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import { deviceAcceptsNotification } from '../src/push-outbox.js';
import { pushMessageFor, fcmRequestBody } from '../src/push.js';
import { clientsWaitingCopy, distanceWords, CLIENT_WAITING_MINUTES } from '../src/clients-waiting.js';

const DATABASE_URL = process.env.DATABASE_URL;
const ENV = { GRIDGO_FCM_SERVICE_ACCOUNT_FILE: '', GRIDGO_WEB_PUSH_VAPID_PRIVATE_KEY: '' };
const SHOP = { lat: 7.06, lng: 125.6 };
// About 0.0036 degrees of latitude per 400 m.
const near = meters => ({ lat: SHOP.lat + meters / 111195, lng: SHOP.lng });
const docs = (quantity = 12, colour = 'bw') => ({ productType: 'documents', paper: 'a4', quantity, colour });
const plans = (quantity = 2) => ({ productType: 'plans', paper: 'a1', quantity, colour: 'bw', planType: 'whiteprint' });
const look = (job, meters = 400, fulfillmentMode = 'pickup') => ({ location: near(meters), fulfillmentMode, job });
const staff = { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' } };

async function setup(t, { enabled = true, open = false, alertsPerDay, soon = false, clients = 5 } = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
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
  await db.transaction(() => saveStore(db, store));
  return { db, api: await apiForTest(t, ENV) };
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

test('switch off: demand behaves exactly as on dev, stores no event, and the read is 404', { skip: !DATABASE_URL }, async t => {
  const { db, api } = await setup(t, { enabled: false });
  // Today's body, and a body with job facts (ignored as today), both answer {ok:true}.
  assert.deepEqual((await api('c1', 'POST', '/express/demand', { location: near(400), fulfillmentMode: 'pickup' })).body, { ok: true });
  assert.deepEqual((await api('c2', 'POST', '/express/demand', look(docs()))).body, { ok: true });
  assert.equal((await api(null, 'POST', '/express/demand', look(docs()))).status, 401);
  assert.equal((await api('supplier', 'POST', '/express/demand', look(docs()))).status, 403);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_demand_events')).rows[0].n, 0);
  const sent = await alerts(db);
  assert.ok(sent.length >= 2 && sent.every(n => n.demandVersion === 2 && n.body === 'A client nearby is looking for printing. Open Jobs to choose your availability.'));
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).status, 404);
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
  await api('client', 'POST', '/express/demand', look(docs(20), 700)); // New facts: matched again, still one client.
  await settled(db);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_demand_events')).rows[0].n, 1);
  assert.equal((await alerts(db)).filter(n => n.shopId === 'supplier').length, 1);
  const read = await api('supplier', 'GET', '/me/clients-waiting');
  assert.equal(read.body.count, 1); assert.equal(read.body.clients[0].quantity, 20); assert.equal(read.body.clients[0].distanceMeters, 700);
  const { rows: [row] } = await db.query('SELECT expires_at - last_seen_at AS wait FROM express_demand_events');
  assert.equal(row.wait.hours ?? (row.wait.minutes / 60), CLIENT_WAITING_MINUTES / 60);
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
  const both = await Promise.all([api('c2', 'POST', '/express/demand', look(plans(), 500)), otherApi('c3', 'POST', '/express/demand', look(docs(3), 800))]);
  for (const response of both) assert.deepEqual(response.body, { ok: true });
  await settled(db);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM express_demand_events WHERE client_id = 'c1'")).rows[0].n, 1);
  assert.equal((await api('supplier', 'GET', '/me/clients-waiting')).body.count, 3);
  const sent = (await alerts(db)).filter(n => n.shopId === 'supplier');
  assert.equal(sent.length, 3); // Default budget of 3, one per client.
  assert.equal(sent.at(-1).title, '3 clients near you want to print now');
  const history = (await loadStore(db)).supplierProfiles.find(p => p.userId === 'supplier').availability.demandPings;
  assert.deepEqual(history.map(p => p.clientId).sort(), ['c1', 'c2', 'c3']);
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
  assert.deepEqual(Object.keys(message.data).sort(), ['at', 'notificationId', 'type']);
  assert.equal(message.collapseKey, 'clients-waiting-supplier');
  const body = fcmRequestBody(message, 'token');
  assert.equal(body.message.android.notification.tag, 'clients-waiting-supplier');
  assert.equal(body.message.apns.headers['apns-collapse-id'], 'clients-waiting-supplier');
  assert.ok(message.ttlSeconds <= CLIENT_WAITING_MINUTES * 60);
});

test('copy: both forms of screen 5, with the interim "now" and at most three jobs named', () => {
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
