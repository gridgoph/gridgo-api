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
import { createKnock, expireKnocks, knockAnswerNotice, knockEligibility, nightKnockQuiet, readKnock, KNOCK_REFUSALS } from '../src/express-knocks.js';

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
const CLOSED = ['replacement', 'k2', 'k3', 'k4', 'night', 'paused', 'held', 'missed', 'fees', 'suspended', 'banned', 'expressoff', 'hidden', 'noservice', 'hiddenbanned', 'home'];

async function setup(t, { enabled = true, mutate = () => {}, http = false, clock = MON_19 } = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture({ additionalSuppliers: CLOSED.filter(s => s !== 'replacement') });
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  store.settings.knock = { enabled };
  store.deviceTokens = CLOSED.map(userId => ({ id: `dev_${userId}`, userId, token: `tok_${userId}`, platform: 'android',
    appRole: 'supplier', capabilities: ['express_knock'], createdAt: AT, updatedAt: AT }));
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
  profile('hiddenbanned').mapVisibility = { clients: false, shops: true, riders: true, version: 2 };
  Object.assign(store.approvalCases.find(c => c.userId === 'hiddenbanned'), { status: 'suspended', suspensionReason: 'Test suspension' });
  // An online home printer, delivery only, live by onboarding (no weekly hours unless a test sets them).
  Object.assign(profile('home'), { pickupAvailable: false, schedule: undefined, barangay: 'Buhangin',
    homePrinter: { barangay: 'Buhangin', startedAt: AT, starterApprovedAt: AT, online: true, location: { ...profile('home').shop },
      pinConsent: { accepted: true }, privacyAgreement: { accepted: true } } });
  store.supplierPayoutAccounts = [...(store.supplierPayoutAccounts || []).filter(a => a.supplierId !== 'home'),
    { supplierId: 'home', provider: 'gcash', accountName: 'Home', accountNumber: '09171234567', qrFileId: 'qr_home', version: 1, updatedAt: AT }];
  store.files.push({ fileId: 'qr_home', ownerId: 'home', purpose: 'supplier_payout_qr', state: 'ready', objectKey: 'home/qr.png',
    declaredContentType: 'image/png', detectedContentType: 'image/png', originalFilename: 'qr.png', size: 100, createdAt: AT, references: [] });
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

for (const status of ['accepted', 'declined', 'expired', 'withdrawn', 'waiting at expiry', 'no knock']) {
  test(`Express draft discard with ${status}`, { skip }, async t => {
    const clock = status === 'waiting at expiry' ? manila(5, '19:15') : MON_19;
    const { db, api, drafts, knock } = await setup(t, { http: true, clock });
    const cartId = drafts.client.cartId;
    const discard = () => api('client', 'DELETE', `/express/drafts/${cartId}`);
    if (status !== 'no knock') {
      const sent = await knock('client', 'replacement', MON_19);
      if (status !== 'waiting at expiry') {
        await db.query(`UPDATE express_knocks SET status=$2, closed_at=$3,
          answered_at=CASE WHEN $2 IN ('declined','accepted') THEN $3::timestamptz END WHERE id=$1`,
        [sent.knock.id, status, clock]);
      }
      if (status === 'accepted') {
        // An accepted knock still needs its draft until the order is linked.
        const blocked = await discard();
        assert.equal(blocked.status, 409);
        assert.equal(blocked.body.error, 'draft_has_waiting_knock');
        await db.query("UPDATE express_knocks SET order_id='ordered' WHERE id=$1", [sent.knock.id]);
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await discard();
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body, { cartId, state: 'discarded' });
    }
    assert.equal((await db.query('SELECT 1 FROM client_cart_lines WHERE cart_id=$1', [cartId])).rowCount, 0);
  });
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

test('the client hears no more than the map: no pin is shop_not_found, every folded standing is shop_not_knockable', { skip }, async t => {
  const { knock, rows, store } = await setup(t);
  const at = MON_19;
  const answer = promise => promise.then(() => 'created', error => ({ status: error.status, code: error.code, message: error.message, details: error.details }));
  const folded = { status: 409, code: 'shop_not_knockable', message: 'shop_not_knockable', details: {} };
  const missing = { status: 404, code: 'shop_not_found', message: 'shop_not_found', details: {} };
  // No pin on this client's map, whatever the reason.
  for (const shop of ['suspended', 'banned', 'hidden', 'hiddenbanned', 'noservice', 'nobody']) assert.deepEqual(await answer(knock('client', shop, at)), missing, shop);
  // Owner pause or close, GRIDGO's missed-jobs pause, fees overdue: one answer, no other field.
  for (const shop of ['paused', 'held', 'missed', 'fees']) assert.deepEqual(await answer(knock('client', shop, at)), folded, shop);
  // What the pin itself shows stays distinct.
  assert.deepEqual(await answer(knock('client', 'supplier', at)), { status: 409, code: 'shop_open', message: 'shop_open', details: {} });
  assert.deepEqual(await answer(knock('client', 'expressoff', at)), { status: 409, code: 'express_off', message: 'express_off', details: {} });
  // Refusals spend nothing: the client still has all three knocks today.
  assert.equal((await rows()).length, 0);
  assert.equal((await knock('client', 'k2', at)).knocksLeftToday, 2);
  // The distinct reasons stay inside, for the shop pieces and the closed card.
  const client = store.users.find(u => u.id === 'client');
  const reason = supplierId => knockEligibility(store, { client, supplierId, at }).reason;
  assert.deepEqual(['paused', 'held', 'missed', 'fees', 'suspended', 'banned', 'hiddenbanned', 'hidden', 'noservice', 'expressoff'].map(reason),
    ['shop_paused', 'shop_paused', 'shop_paused_missed_jobs', 'shop_fees_overdue', 'shop_suspended', 'shop_suspended', 'shop_suspended',
      'shop_not_found', 'service_not_listed', 'express_off']);
  assert.deepEqual(Object.keys(KNOCK_REFUSALS).sort(), ['express_off', 'night_knocks_off', 'service_coming_soon', 'service_not_offered',
    'shop_app_outdated', 'shop_not_found', 'shop_not_knockable', 'shop_open']);
});

test('a home printer is knockable only when closed by its own weekly hours', { skip }, async t => {
  const { store } = await setup(t);
  const client = store.users.find(u => u.id === 'client');
  const home = store.supplierProfiles.find(p => p.userId === 'home');
  const verdict = (at, fulfillmentMode = 'delivery') => knockEligibility(store, { client, supplierId: 'home', fulfillmentMode, at });
  // Online, delivery only, no weekly hours: open while GRIDGO delivers...
  assert.equal(verdict(manila(5, '12:00')).reason, 'shop_open');
  // ...and outside GRIDGO's delivery hours it is closed by GRIDGO's hours, not its own: no knock, no invented opening.
  assert.deepEqual(verdict(MON_19), { eligible: false, reason: 'home_not_closed_by_hours', nextOpeningAt: null });
  // Pickup from a printer that offers none is what the pin says.
  assert.equal(verdict(MON_19, 'pickup').reason, 'service_not_offered');
  // Offline is the owner's pause.
  home.homePrinter.online = false;
  assert.equal(verdict(MON_19).reason, 'shop_paused');
  home.homePrinter.online = true;
  // Live by onboarding with its own weekly hours: closed by them at 19:00, knockable until it opens.
  Object.assign(home.homePrinter, { onboardingLiveAt: AT });
  home.schedule = structuredClone(DAY_HOURS);
  assert.deepEqual(verdict(MON_19), { eligible: true, reason: null, nextOpeningAt: manila(6, '08:00') });
});

test('the route acts as the client: an account that began as a shop cannot knock a shop hidden from clients', { skip }, async t => {
  const { api, drafts, db } = await setup(t, { http: true });
  await db.query("UPDATE users SET role='supplier', account_type=NULL, verification_status='approved' WHERE id='client'");
  const headers = { 'x-gridgo-role': 'client' };
  const body = supplierId => ({ cartId: drafts.client.cartId, supplierId });
  const hidden = await api('client', 'POST', '/express/knocks', body('hidden'), { headers });
  assert.deepEqual([hidden.status, hidden.body.error], [404, 'shop_not_found']);
  const visible = await api('client', 'POST', '/express/knocks', body('replacement'), { headers });
  assert.equal(visible.status, 201, JSON.stringify(visible.body));
  // Over HTTP the folded answers are the same bytes.
  const paused = await api('client', 'POST', '/express/knocks', body('paused'), { headers });
  const missed = await api('client', 'POST', '/express/knocks', body('missed'), { headers });
  assert.equal(paused.status, 409);
  assert.deepEqual(paused.body, missed.body);
  assert.deepEqual(Object.keys(paused.body).sort(), ['error', 'message']);
  // A client whose own account is on hold cannot knock at all.
  await db.query("UPDATE users SET account_status='suspended', account_status_at=$1, account_status_reason='Test hold', account_status_by='admin' WHERE id='other'", [AT]);
  const held = await api('other', 'POST', '/express/knocks', { cartId: drafts.other.cartId, supplierId: 'replacement' });
  assert.equal(held.status, 403);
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
  // Hours that run through midnight (18:00-02:00 daily, stored as two windows): quiet from the
  // 02:00 close until the 18:00 opening, never at 3 AM.
  const late = { availability: { nightKnocks: false }, schedule: { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6]
    .flatMap(weekday => [{ weekday, opensMinute: 0, closesMinute: 120 }, { weekday, opensMinute: 1080, closesMinute: 1440 }]) } };
  for (const time of ['02:00', '03:00', '10:00', '17:59']) assert.equal(nightKnockQuiet(late, manila(6, time)), true, time);
  assert.equal(nightKnockQuiet(late, manila(6, '18:00')), false);
  // A night shop that opens after 9 PM (22:00-02:00): its night stretch starts that evening, so
  // it is quiet before it opens and after it closes, until it opens again.
  const owl = { availability: { nightKnocks: false }, schedule: { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6]
    .flatMap(weekday => [{ weekday, opensMinute: 0, closesMinute: 120 }, { weekday, opensMinute: 1320, closesMinute: 1440 }]) } };
  for (const time of ['21:30', '21:59']) assert.equal(nightKnockQuiet(owl, manila(5, time)), true, time);
  for (const time of ['02:00', '03:00', '21:59']) assert.equal(nightKnockQuiet(owl, manila(6, time)), true, time);
  // An ordinary shop's next-morning opening is not a night stretch: Tuesday 08:00 ends the quiet (below).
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
    assert.match(error.message, /today.*tomorrow\./);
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
  // CEO Q11: an expired knock tells the client using the approved words.
  const answers = (await db.query("SELECT user_id, type, data->>'title' AS title, data->>'body' AS body, data->>'knockStatus' AS knock_status FROM notifications WHERE type='express_knock_answer'")).rows;
  assert.deepEqual(answers, [{
    user_id: 'client',
    type: 'express_knock_answer',
    title: "Dara Blueprint didn't answer in time",
    body: 'Try another shop or order the regular way. Nothing was charged.',
    knock_status: 'expired',
  }]);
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
  assert.match(again.body.message, /wait.*again\./);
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
  assert.deepEqual(knockAnswerNotice({ status: 'expired', shopName: 'Dara Blueprint' }), {
    type: 'express_knock_answer',
    title: "Dara Blueprint didn't answer in time",
    body: 'Try another shop or order the regular way. Nothing was charged.',
  });
  assert.deepEqual(knockAnswerNotice({ status: 'missed', shopName: 'Dara Blueprint' }), {
    type: 'express_knock_answer',
    title: "Dara Blueprint didn't answer in time",
    body: 'Try another shop or order the regular way. Nothing was charged.',
  });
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
