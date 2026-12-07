// Knock, the client side (api#583, piece S2). Every instant is fixed: the
// module calls take `at`, and the HTTP server runs under domainClockEnv, so no
// test depends on the wall clock (see gridgoph/gridgo-api#592).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadKnockStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, id, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { pushMessageFor } from '../src/push.js';
import { createKnock, expireKnocks, knockAnswerNotice, knockEligibility, readKnock, KNOCK_REFUSALS } from '../src/express-knocks.js';

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
// Manila is UTC+8. The fixture's AT is Monday 5 October 2026, 08:00 Manila.
const manila = (day, time) => new Date(`2026-10-${String(day).padStart(2, '0')}T${time}:00+08:00`).toISOString();
const MON_19 = manila(5, '19:00');
const SHOP = { lat: 7.06, lng: 125.6 };
const north = meters => ({ lat: SHOP.lat + meters / 111195, lng: SHOP.lng });
// The draft's shop is open 06:00-22:00 every day; knocked shops 08:00-17:00 Monday to Saturday.
const LATE_HOURS = { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 360, closesMinute: 1320 })) };
const DAY_HOURS = { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 480, closesMinute: 1020 })) };
const CLOSED = ['replacement', 'k2', 'k3', 'k4', 'night', 'paused', 'held', 'missed', 'fees', 'suspended', 'banned', 'expressoff', 'hidden', 'noservice'];

async function setup(t, { enabled = true, mutate = () => {}, http = false, clock = MON_19 } = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture({ additionalSuppliers: CLOSED.filter(s => s !== 'replacement') });
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  store.settings.knock = { enabled };
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) Object.assign(item, { subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page',
    printLayouts: ['fit_to_paper'], basePriceMinor: 300, turnaroundMode: 'override', turnaroundMinutes: 1, turnaroundHours: 1 / 60 });
  store.supplierProfiles.forEach((profile, n) => {
    profile.shopName = profile.userId === 'replacement' ? 'Dara Blueprint' : `Shop ${profile.userId}`;
    profile.schedule = structuredClone(profile.userId === 'supplier' ? LATE_HOURS : DAY_HOURS);
    profile.availability = { nightJobs: 'off', printerDemandPings: true };
    if (profile.userId !== 'supplier') profile.shop = { ...north(250 + n * 100), label: `Counter ${profile.userId}` };
  });
  const profile = shop => store.supplierProfiles.find(p => p.userId === shop);
  profile('night').availability.nightKnocks = false;
  profile('paused').isClosed = true;
  profile('held').availability.pausedUntil = manila(6, '08:00');
  profile('missed').availability.missedJobPause = { active: true, at: AT };
  store.shopMoneyEvents = [{ id: 'fees_due', key: 'fees_due', kind: 'pay_request', supplierId: 'fees', at: AT, data: { amountMinor: 100, deadlineAt: AT } }];
  Object.assign(store.approvalCases.find(c => c.userId === 'suspended'), { status: 'suspended', suspensionReason: 'Test suspension' });
  Object.assign(store.users.find(u => u.id === 'banned'), { accountStatus: 'suspended', accountStatusAt: AT, accountStatusReason: 'Test hold', accountStatusBy: 'admin' });
  profile('expressoff').expressEnabled = false;
  profile('hidden').mapVisibility = { clients: false, shops: true, riders: true, version: 2 };
  store.catalogItems.find(i => i.supplierId === 'noservice').active = false;
  for (const owner of ['client', 'other']) store.files.push({ fileId: `art_${owner}`, ownerId: owner, purpose: 'artwork', state: 'ready',
    objectKey: `${owner}/thesis.pdf`, declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'thesis.pdf', size: 100, createdAt: AT, detected: { pageCount: 12 }, artworkCheck: { status: 'passed' }, references: [] });
  mutate(store);
  const draft = async (owner, at = MON_19) => (await routeOrderMatch({ req: { method: 'POST' }, url: new URL('http://test/express/drafts'), store,
    user: { id: owner, role: 'client' }, id, now: () => at, readBody: async () => ({ acceptFirst: true, supplierId: 'supplier',
      location: SHOP, fulfillmentMode: 'pickup',
      files: [{ fileId: `art_${owner}`, copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] }) })).body;
  const drafts = { client: await draft('client'), other: await draft('other') };
  assert.ok(drafts.client?.cartId, JSON.stringify(drafts.client));
  await db.transaction(() => saveStore(db, store));
  const users = Object.fromEntries(store.users.map(u => [u.id, u]));
  const knock = (client, supplierId, at, body = {}) => db.transaction(async () => {
    const settings = (await db.query('SELECT settings FROM platform_settings WHERE singleton')).rows[0].settings;
    return createKnock(db, { client: users[client], at, id, settings, body: { cartId: drafts[client].cartId, supplierId, ...body },
      loadStore: (cartId, shop) => loadKnockStore(db, client, { cartId, supplierId: shop, at }) });
  });
  const refused = async (promise, status, code) => {
    await assert.rejects(promise, error => { assert.equal(error.code, code); assert.equal(error.status, status); return true; });
  };
  const rows = async () => (await db.query('SELECT * FROM express_knocks ORDER BY created_at, id')).rows;
  const api = http ? await apiForTest(t, { ...domainClockEnv(clock), GRIDGO_FCM_SERVICE_ACCOUNT_FILE: '', GRIDGO_WEB_PUSH_VAPID_PRIVATE_KEY: '' }) : null;
  return { db, store, drafts, users, knock, refused, rows, api };
}

test('a client knocks on a shop closed by its weekly hours: one waiting knock with the job facts only', { skip }, async t => {
  const { db, knock, rows } = await setup(t);
  const result = await knock('client', 'replacement', MON_19);
  assert.deepEqual(Object.keys(result).sort(), ['knock', 'knocksLeftToday', 'nextKnockAt']);
  assert.equal(result.knocksLeftToday, 2);
  assert.equal(result.nextKnockAt, manila(5, '19:15'));
  assert.deepEqual({ ...result.knock, id: 'x' }, { id: 'x', supplierId: 'replacement', shopName: 'Dara Blueprint', status: 'waiting',
    job: { productType: 'documents', fulfillmentMode: 'pickup', items: [{ paper: 'a4', colour: 'bw', quantity: 12 }] },
    distanceMeters: result.knock.distanceMeters, createdAt: MON_19, expiresAt: manila(5, '19:15'), answeredAt: null });
  // Rounded up to 100 m; the shop is about 350 m away.
  assert.equal(result.knock.distanceMeters % 100, 0);
  const [row] = await rows();
  assert.equal(row.client_id, 'client');
  // The shop's own list price: 12 pages at PHP 3.00, without the GRIDGO fee.
  assert.equal(Number(row.list_price_minor), 3600);
  assert.deepEqual(row.facts, result.knock.job);
  assert.equal(JSON.stringify(row.facts).includes('thesis'), false);
  const audit = (await db.query("SELECT actor_id, actor_role, action, entity_id, data FROM audit_log WHERE action LIKE 'express_knock.%'")).rows;
  assert.deepEqual(audit.map(a => [a.action, a.actor_id, a.actor_role, a.entity_id]), [['express_knock.created', null, 'client', row.id]]);
  assert.equal(JSON.stringify(audit).includes('client@'), false);
  assert.equal(audit[0].data.actorName, 'Client');
});

test('each shop that is not closed by its hours refuses with its own reason', { skip }, async t => {
  const { knock, refused, rows } = await setup(t, { mutate: store => {
    // A second client, so the daily limit never interferes.
    for (let n = 0; n < 12; n++) {
      store.users.push({ id: `x${n}`, role: 'client', email: `x${n}@example.invalid`, name: `x${n}`, clerkUserId: `clerk_x${n}`, createdAt: AT, accountType: 'individual' });
    }
  } });
  const at = MON_19;
  await refused(knock('client', 'supplier', at), 409, 'shop_open');
  await refused(knock('client', 'paused', at), 409, 'shop_paused');
  await refused(knock('client', 'held', at), 409, 'shop_paused');
  await refused(knock('client', 'missed', at), 409, 'shop_paused_missed_jobs');
  await refused(knock('client', 'fees', at), 409, 'shop_fees_overdue');
  await refused(knock('client', 'suspended', at), 409, 'shop_suspended');
  await refused(knock('client', 'banned', at), 409, 'shop_suspended');
  await refused(knock('client', 'expressoff', at), 409, 'express_off');
  await refused(knock('client', 'noservice', at), 409, 'service_not_offered');
  await refused(knock('client', 'hidden', at), 404, 'shop_not_found');
  await refused(knock('client', 'nobody', at), 404, 'shop_not_found');
  // Refusals spend nothing: the client still has all three knocks today.
  assert.equal((await rows()).length, 0);
  const ok = await knock('client', 'k2', at);
  assert.equal(ok.knocksLeftToday, 2);
  assert.deepEqual(Object.keys(KNOCK_REFUSALS).sort(), ['express_off', 'night_knocks_off', 'service_coming_soon', 'service_not_offered',
    'shop_fees_overdue', 'shop_not_found', 'shop_open', 'shop_paused', 'shop_paused_missed_jobs', 'shop_suspended', 'shop_unavailable']);
});

test('a product shown as SOON cannot be knocked', { skip }, async t => {
  const soon = await setup(t, { mutate: store => {
    store.addProductsServices = [{ id: 'ap_document_printing', subcategoryCode: 'document_printing', express: 'documents', status: 'soon', active: true, sortOrder: 10, name: 'Document printing', version: 1, updatedAt: AT }];
  } });
  await soon.refused(soon.knock('client', 'replacement', MON_19), 409, 'service_coming_soon');
});

test('a closed day (Sunday) is closed by the weekly hours and can be knocked', { skip }, async t => {
  const { knock, store } = await setup(t);
  const sunday = manila(11, '10:00');
  assert.equal((await knock('client', 'replacement', sunday)).knock.status, 'waiting');
  // The same shop's own closure dates count too.
  store.supplierProfiles.find(p => p.userId === 'k2').schedule.closures = [{ startDay: '2026-10-12', endDay: '2026-10-12' }];
  const verdict = knockEligibility(store, { client: store.users.find(u => u.id === 'client'), supplierId: 'k2', at: manila(12, '10:00') });
  assert.deepEqual(verdict, { eligible: true, reason: null, nextOpeningAt: manila(13, '08:00') });
});

test('night knocks off: allowed at 20:59, refused from 21:00 until the next opening, open again at opening', { skip }, async t => {
  const { knock, refused, store } = await setup(t);
  const client = store.users.find(u => u.id === 'client');
  const verdict = (supplierId, at) => knockEligibility(store, { client, supplierId, at });
  assert.equal(verdict('night', manila(5, '20:59')).eligible, true);
  assert.deepEqual(verdict('night', manila(5, '21:00')), { eligible: false, reason: 'night_knocks_off', nextOpeningAt: manila(6, '08:00') });
  assert.equal(verdict('night', manila(6, '02:00')).reason, 'night_knocks_off');
  assert.equal(verdict('night', manila(6, '07:59')).reason, 'night_knocks_off');
  assert.equal(verdict('night', manila(6, '08:00')).reason, 'shop_open');
  // Saturday 9 PM to Monday 8 AM: the closed Sunday stays quiet all day.
  assert.equal(verdict('night', manila(10, '20:59')).eligible, true);
  assert.equal(verdict('night', manila(11, '12:00')).reason, 'night_knocks_off');
  assert.equal(verdict('night', manila(11, '20:59')).reason, 'night_knocks_off');
  assert.equal(verdict('night', manila(12, '07:59')).reason, 'night_knocks_off');
  // On by default: the same hours with no setting can be knocked at night.
  assert.equal(verdict('k2', manila(5, '21:00')).eligible, true);
  assert.equal(verdict('k2', manila(6, '02:00')).eligible, true);
  // Through the route: refused at 21:00 with the next opening, nothing stored.
  await refused(knock('client', 'night', manila(5, '21:00')), 409, 'night_knocks_off');
  await assert.rejects(knock('client', 'night', manila(5, '21:00')), error => error.details.nextOpeningAt === manila(6, '08:00'));
  assert.equal((await knock('client', 'night', manila(5, '20:59'))).knock.status, 'waiting');
});

test('one knock per shop per wait, three per Manila day, and the day rolls over at Manila midnight', { skip }, async t => {
  const { knock, refused, rows } = await setup(t);
  const first = await knock('client', 'replacement', MON_19);
  await assert.rejects(knock('client', 'replacement', manila(5, '19:14')), error => {
    assert.equal(error.code, 'knock_too_soon'); assert.equal(error.status, 409);
    assert.deepEqual(error.details, { nextKnockAt: manila(5, '19:15'), knocksLeftToday: 2 });
    return true;
  });
  // At exactly the wait the first knock has expired and a second may go.
  const again = await knock('client', 'replacement', manila(5, '19:15'));
  assert.equal(again.knocksLeftToday, 1);
  assert.deepEqual((await rows()).map(r => [r.id === first.knock.id, r.status]), [[true, 'expired'], [false, 'waiting']]);
  assert.equal((await knock('client', 'k2', manila(5, '19:20'))).knocksLeftToday, 0);
  await assert.rejects(knock('client', 'k3', manila(5, '23:59')), error => {
    assert.equal(error.code, 'knock_daily_limit');
    assert.deepEqual(error.details, { nextKnockAt: manila(6, '00:00'), knocksLeftToday: 0 });
    return true;
  });
  // Manila midnight is 16:00 UTC: a new day, three knocks again.
  const tomorrow = await knock('client', 'k3', manila(6, '00:00'));
  assert.equal(tomorrow.knocksLeftToday, 2);
  await refused(knock('client', 'k3', manila(6, '00:05')), 409, 'knock_too_soon');
});

test('a knock expires at exactly its wait, in the sweep and in the read', { skip }, async t => {
  const { db, knock } = await setup(t);
  const { knock: made } = await knock('client', 'replacement', MON_19);
  const end = manila(5, '19:15');
  const before = new Date(Date.parse(end) - 1).toISOString();
  assert.equal(await db.transaction(() => expireKnocks(db, before)), 0);
  assert.equal((await readKnock(db, { id: made.id, clientId: 'client', at: before, settings: {} })).knock.status, 'waiting');
  // The read shows the end at once, before any sweep.
  assert.equal((await readKnock(db, { id: made.id, clientId: 'client', at: end, settings: {} })).knock.status, 'expired');
  assert.equal(await db.transaction(() => expireKnocks(db, end)), 1);
  const [row] = (await db.query('SELECT status, closed_at FROM express_knocks')).rows;
  assert.deepEqual([row.status, new Date(row.closed_at).toISOString()], ['expired', end]);
  const audit = (await db.query("SELECT action, actor_role FROM audit_log WHERE action='express_knock.expired'")).rows;
  assert.deepEqual(audit, [{ action: 'express_knock.expired', actor_role: 'system' }]);
  // No notice exists for an expired knock (its wording is not approved yet).
  assert.equal((await db.query("SELECT count(*)::int AS n FROM notifications WHERE type LIKE '%knock%'")).rows[0].n, 0);
  assert.equal(await db.transaction(() => expireKnocks(db, end)), 0);
});

test('a concurrent double tap makes one knock', { skip }, async t => {
  const { knock, rows } = await setup(t);
  const results = await Promise.allSettled([knock('client', 'replacement', MON_19), knock('client', 'replacement', MON_19)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'knock_too_soon');
  assert.equal((await rows()).length, 1);
});

test('the draft must be the client\'s own unsent Express draft with ready files', { skip }, async t => {
  const { db, knock, refused, drafts } = await setup(t);
  await refused(knock('client', 'replacement', MON_19, { cartId: drafts.other.cartId }), 404, 'cart_not_found');
  await refused(knock('client', 'replacement', MON_19, { cartId: 'cart_missing' }), 404, 'cart_not_found');
  await refused(knock('client', 'replacement', MON_19, { extra: true }), 400, 'invalid_knock');
  await refused(knock('client', 'replacement', MON_19, { supplierId: 5 }), 400, 'invalid_knock');
  await db.query("UPDATE files SET state='delete_pending' WHERE file_id='art_client'");
  await refused(knock('client', 'replacement', MON_19), 409, 'express_files_not_ready');
  await db.query("UPDATE files SET state='ready' WHERE file_id='art_client'");
  await db.query("DELETE FROM client_cart_lines WHERE cart_id=$1", [drafts.client.cartId]);
  await db.query("UPDATE client_carts SET state='discarded' WHERE id=$1", [drafts.client.cartId]);
  await refused(knock('client', 'replacement', MON_19), 409, 'cart_discarded');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_knocks')).rows[0].n, 0);
});

test('HTTP: switch off answers 404 to both routes and stores nothing', { skip }, async t => {
  const { api, drafts, db } = await setup(t, { enabled: false, http: true });
  const created = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.deepEqual([created.status, created.body], [404, { error: 'not_found' }]);
  assert.equal((await api('client', 'GET', '/express/knocks/knk_1')).status, 404);
  assert.equal((await api(null, 'GET', '/express/knocks/knk_1')).status, 404);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_knocks')).rows[0].n, 0);
});

test('HTTP: knock, read it back; only that client reads it; nothing private reaches the response', { skip }, async t => {
  const { api, drafts, db } = await setup(t, { http: true });
  assert.equal((await api(null, 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' })).status, 401);
  const shopCall = await api('supplier', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.deepEqual([shopCall.status, shopCall.body.error], [403, 'membership_required']);
  const created = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const text = JSON.stringify(created.body);
  for (const secret of ['"client"', 'thesis', 'art_client', String(SHOP.lat), 'listPrice', '3600', 'example.invalid']) assert.equal(text.includes(secret), false, secret);
  assert.ok(text.length < 1024, `${text.length} bytes`);
  const read = await api('client', 'GET', `/express/knocks/${created.body.knock.id}`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, created.body);
  const other = await api('other', 'GET', `/express/knocks/${created.body.knock.id}`);
  assert.deepEqual([other.status, other.body.error], [404, 'knock_not_found']);
  assert.equal((await api('supplier', 'GET', `/express/knocks/${created.body.knock.id}`)).status, 403);
  assert.equal((await api('replacement', 'GET', `/express/knocks/${created.body.knock.id}`)).status, 403);
  // A refusal carries its facts in the body.
  const again = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.deepEqual([again.status, again.body.error, again.body.nextKnockAt, again.body.knocksLeftToday], [409, 'knock_too_soon', manila(5, '19:15'), 2]);
  const open = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'supplier' });
  assert.deepEqual([open.status, open.body.error], [409, 'shop_open']);
  assert.equal((await api('client', 'PATCH', '/express/knocks', {})).status, 405);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_knocks')).rows[0].n, 1);
});

test('HTTP: a double tap makes one knock', { skip }, async t => {
  const { api, drafts, db } = await setup(t, { http: true });
  const body = { cartId: drafts.client.cartId, supplierId: 'replacement' };
  const [a, b] = await Promise.all([api('client', 'POST', '/express/knocks', body), api('client', 'POST', '/express/knocks', body)]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_knocks')).rows[0].n, 1);
});

test('HTTP: sending the job to a shop withdraws the waiting knock in the same transaction', { skip }, async t => {
  const { api, drafts, db } = await setup(t, { http: true });
  const created = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(created.status, 201);
  // Another client's knock is untouched.
  const others = await api('other', 'POST', '/express/knocks', { cartId: drafts.other.cartId, supplierId: 'k2' });
  assert.equal(others.status, 201);
  const sent = await api('client', 'POST', `/me/carts/${drafts.client.cartId}/checkout`, { looksRight: true, expressConfirmation: drafts.client.confirmation });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const status = Object.fromEntries((await db.query('SELECT client_id, status, closed_at FROM express_knocks')).rows.map(r => [r.client_id, [r.status, r.closed_at ? new Date(r.closed_at).toISOString() : null]]));
  assert.deepEqual(status, { client: ['withdrawn', MON_19], other: ['waiting', null] });
  const read = await api('client', 'GET', `/express/knocks/${created.body.knock.id}`);
  assert.equal(read.body.knock.status, 'withdrawn');
  const audit = (await db.query("SELECT action, entity_id FROM audit_log WHERE action='express_knock.withdrawn'")).rows;
  assert.deepEqual(audit, [{ action: 'express_knock.withdrawn', entity_id: created.body.knock.id }]);
});

test('HTTP: the accept-first sweep ends a knock whose wait is over', { skip }, async t => {
  // The server's clock stands at 19:20; the knock made at 19:00 ended at 19:15.
  const { api, db, knock } = await setup(t, { http: true, clock: manila(5, '19:20') });
  const { knock: made } = await knock('client', 'replacement', MON_19);
  for (let n = 0; n < 200 && (await db.query("SELECT status FROM express_knocks")).rows[0].status === 'waiting'; n++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const [row] = (await db.query('SELECT status, closed_at FROM express_knocks')).rows;
  assert.deepEqual([row.status, new Date(row.closed_at).toISOString()], ['expired', manila(5, '19:15')]);
  assert.equal((await api('client', 'GET', `/express/knocks/${made.id}`)).body.knock.status, 'expired');
});

test('the client\'s answer notices use the approved words, and push data stays the allowlist', () => {
  assert.deepEqual(knockAnswerNotice({ status: 'accepted', shopName: 'Dara Blueprint' }), { type: 'express_knock_answer', title: 'Dara Blueprint can take it', body: '' });
  assert.deepEqual(knockAnswerNotice({ status: 'declined', shopName: 'Dara Blueprint' }), { type: 'express_knock_answer', title: "Dara Blueprint can't take it today", body: '' });
  assert.equal(knockAnswerNotice({ status: 'expired', shopName: 'Dara Blueprint' }), null);
  assert.equal(knockAnswerNotice({ status: 'withdrawn', shopName: 'Dara Blueprint' }), null);
  const notice = { id: 'ntf_1', userId: 'client', appRole: 'client', at: AT, read: false, knockId: 'knk_secret', ...knockAnswerNotice({ status: 'declined', shopName: 'Dara Blueprint' }) };
  const message = pushMessageFor(notice);
  assert.equal(message.title, "Dara Blueprint can't take it today");
  assert.equal(message.body, '');
  assert.deepEqual(message.data, { notificationId: 'ntf_1', type: 'express_knock_answer', at: AT });
});

test('loading the knock graph reads one draft and one shop, not the store', { skip }, async t => {
  const { db, drafts } = await setup(t);
  const store = await loadKnockStore(db, 'client', { cartId: drafts.client.cartId, supplierId: 'replacement', at: MON_19 });
  assert.deepEqual([...new Set(store.supplierProfiles.map(p => p.userId))], ['replacement']);
  assert.deepEqual(store.carts.map(c => c.id), [drafts.client.cartId]);
  assert.deepEqual(store.files.filter(f => f.purpose === 'artwork').map(f => f.fileId), ['art_client']);
  assert.equal((await loadStore(db)).supplierProfiles.length, CLOSED.length + 1);
});
