// Knock, the closed card on the Express map (api#583 piece S7) and the knock
// draft for a closed shop. The HTTP server runs under domainClockEnv, so every
// instant is fixed and no test depends on the wall clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { saveStore, loadKnockStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, id, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { createKnock, declineShopKnock } from '../src/express-knocks.js';

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
// Manila is UTC+8. The fixture's AT is Monday 5 October 2026, 08:00 Manila.
const manila = (day, time) => new Date(`2026-10-${String(day).padStart(2, '0')}T${time}:00+08:00`).toISOString();
const MON_19 = manila(5, '19:00');
const SHOP = { lat: 7.06, lng: 125.6 };
const north = meters => ({ lat: SHOP.lat + meters / 111195, lng: SHOP.lng });
// The draft's shop ('supplier') is open 06:00-22:00 every day; the others 08:00-17:00 Monday to Saturday.
const LATE_HOURS = { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 360, closesMinute: 1320 })) };
const DAY_HOURS = { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 480, closesMinute: 1020 })) };
const WEEKLY = [{ days: [1, 2, 3, 4, 5, 6], opensMinute: 480, closesMinute: 1020 }];
const CLOSED = ['replacement', 'k2', 'k3', 'k4', 'night', 'paused', 'held', 'missed', 'fees', 'hidden'];
const FILES = owner => [{ fileId: `art_${owner}`, copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }];
const MAP = owner => ({ location: SHOP, fulfillmentMode: 'pickup', acceptFirst: true, includeUnavailable: true, files: FILES(owner) });
const mapPath = (owner, includeUnavailable = true) => '/express/shops?' + new URLSearchParams({
  lat: SHOP.lat, lng: SHOP.lng, acceptFirst: true, includeUnavailable, files: JSON.stringify(FILES(owner)),
});
const DRAFT = (owner, supplierId, extra = {}) => ({ acceptFirst: true, supplierId, location: SHOP, fulfillmentMode: 'pickup', files: FILES(owner), ...extra });
// The unavailable card's keys before S7, exactly.
const LEGACY_CARD_KEYS = ['address', 'barangay', 'catalogItemIds', 'distanceApproximate', 'distanceMeters', 'expressAvailable', 'location', 'logo',
  'name', 'printerType', 'selectable', 'supplierId', 'unavailableReason', 'verificationLevel', 'verified'];
const NO_KNOCK = { canKnock: true, reason: null, id: null, status: null, expiresAt: null, nextKnockAt: null, knocksLeftToday: 3 };

async function setup(t, { enabled = true, clock = MON_19, mutate = () => {} } = {}) {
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
  profile('hidden').mapVisibility = { clients: false, shops: true, riders: true, version: 2 };
  store.shopMoneyEvents = [{ id: 'fees_due', key: 'fees_due', kind: 'pay_request', supplierId: 'fees', at: AT, data: { amountMinor: 100, deadlineAt: AT } }];
  // The debt behind that request; the shop-money sweep closes a request without one.
  store.supplierVerificationLedger = [{ id: 'fees_debt', supplierId: 'fees', payoutKey: 'recovery:fees', kind: 'recovery_due', amountMinor: 100, at: AT, data: {} }];
  for (const owner of ['client', 'other']) store.files.push({ fileId: `art_${owner}`, ownerId: owner, purpose: 'artwork', state: 'ready',
    objectKey: `${owner}/thesis.pdf`, declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'thesis.pdf', size: 100, createdAt: AT, detected: { pageCount: 12 }, artworkCheck: { status: 'passed' }, references: [] });
  mutate(store);
  const draft = async owner => (await routeOrderMatch({ req: { method: 'POST' }, url: new URL('http://test/express/drafts'), store,
    user: { id: owner, role: 'client' }, id, now: () => MON_19, readBody: async () => DRAFT(owner, 'supplier') })).body;
  const drafts = { client: await draft('client'), other: await draft('other') };
  assert.ok(drafts.client?.cartId, JSON.stringify(drafts.client));
  await db.transaction(() => saveStore(db, store));
  const users = Object.fromEntries(store.users.map(u => [u.id, u]));
  const knock = (client, supplierId, at) => db.transaction(async () => {
    const settings = (await db.query('SELECT settings FROM platform_settings WHERE singleton')).rows[0].settings;
    return createKnock(db, { client: users[client], at, id, settings, body: { cartId: drafts[client].cartId, supplierId },
      loadStore: (cartId, shop) => loadKnockStore(db, client, { cartId, supplierId: shop, at }) });
  });
  const api = await apiForTest(t, { ...domainClockEnv(clock), GRIDGO_FCM_SERVICE_ACCOUNT_FILE: '', GRIDGO_WEB_PUSH_VAPID_PRIVATE_KEY: '' });
  const cards = async (client = 'client', body = MAP(client)) => {
    const res = await api(client, 'POST', '/express/shops', body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return Object.fromEntries(res.body.shops.filter(s => s.expressAvailable === false).map(s => [s.supplierId, s]));
  };
  return { db, store, drafts, users, knock, api, cards };
}

test('switch off: the closed cards are exactly as before', { skip }, async t => {
  const { cards } = await setup(t, { enabled: false });
  const closed = await cards();
  for (const shop of ['replacement', 'paused', 'night']) {
    assert.equal(closed[shop].unavailableReason, 'closed_now');
    assert.deepEqual(Object.keys(closed[shop]).sort(), LEGACY_CARD_KEYS, shop);
  }
});

test('switch on: the new fields are additive; everything else is the same bytes as switch off', { skip }, async t => {
  const { api, db } = await setup(t);
  const onBody = (await api('client', 'POST', '/express/shops', MAP('client'))).body;
  const legacyGet = await api('client', 'GET', mapPath('client'));
  assert.equal(legacyGet.status, 200);
  assert.deepEqual(Object.keys(legacyGet.body.shops.find(s => s.supplierId === 'replacement')).sort(), LEGACY_CARD_KEYS);
  await db.query(`UPDATE platform_settings SET settings = jsonb_set(settings, '{knock}', '{"enabled":false}') WHERE singleton`);
  const offBody = (await api('client', 'POST', '/express/shops', MAP('client'))).body;
  assert.equal(JSON.stringify(offBody).includes('knocksLeftToday'), false);
  const strip = body => ({ ...body, shops: body.shops.map(({ nextOpeningAt, weeklyHours, knock, ...card }) => card) });
  assert.deepEqual(strip(onBody), strip(offBody));
  // A read without includeUnavailable gets no closed cards and no knock fields.
  await db.query(`UPDATE platform_settings SET settings = jsonb_set(settings, '{knock}', '{"enabled":true}') WHERE singleton`);
  const legacy = (await api('client', 'POST', '/express/shops', { ...MAP('client'), includeUnavailable: false })).body;
  assert.equal(JSON.stringify(legacy).includes('knocksLeftToday'), false);
});

test('closed by its weekly hours: the next opening in Manila time, the weekly hours and a free knock', { skip }, async t => {
  const { cards, api } = await setup(t);
  const card = (await cards()).replacement;
  assert.equal(card.unavailableReason, 'closed_now');
  assert.equal(card.nextOpeningAt, manila(6, '08:00'));
  assert.deepEqual(card.weeklyHours, WEEKLY);
  assert.deepEqual(card.knock, NO_KNOCK);
  assert.deepEqual(Object.keys(card).sort(), [...LEGACY_CARD_KEYS, 'knock', 'nextOpeningAt', 'weeklyHours'].sort());
  // The open shop's card is untouched.
  const open = (await api('client', 'POST', '/express/shops', MAP('client'))).body.shops.find(s => s.supplierId === 'supplier');
  assert.equal(open.expressAvailable, true);
  assert.equal(Object.hasOwn(open, 'knock'), false);
});

test('a closed day (Sunday) and a closure date give the next opening after them', { skip }, async t => {
  const { cards } = await setup(t, { clock: manila(11, '10:00'), mutate: store => {
    const k2 = store.supplierProfiles.find(p => p.userId === 'k2').schedule;
    k2.closures = [{ startDay: '2026-10-12', endDay: '2026-10-12' }];
    // Saturday is a half day: its own row in the summary.
    k2.week = k2.week.map(row => row.weekday === 6 ? { ...row, closesMinute: 720 } : row);
  } });
  const closed = await cards();
  assert.deepEqual(closed.k2.weeklyHours, [{ days: [1, 2, 3, 4, 5], opensMinute: 480, closesMinute: 1020 }, { days: [6], opensMinute: 480, closesMinute: 720 }]);
  assert.equal(closed.replacement.nextOpeningAt, manila(12, '08:00'));
  assert.equal(closed.k2.nextOpeningAt, manila(13, '08:00'));
  assert.equal(closed.replacement.knock.canKnock, true);
});

test('manually closed and every hold give nextOpeningAt null and no Knock', { skip }, async t => {
  const { cards } = await setup(t);
  const closed = await cards();
  for (const shop of ['paused', 'held', 'missed', 'fees']) {
    assert.equal(closed[shop].unavailableReason, 'closed_now', shop);
    assert.equal(closed[shop].nextOpeningAt, null, shop);
    assert.deepEqual(closed[shop].knock, { ...NO_KNOCK, canKnock: false, reason: 'shop_not_knockable' }, shop);
    // Same bytes for every hold: the card never says which one applies.
    assert.deepEqual({ ...closed[shop], supplierId: 'x', name: 'x', address: 'x', location: null, distanceMeters: 0, logo: null },
      { ...closed.paused, supplierId: 'x', name: 'x', address: 'x', location: null, distanceMeters: 0, logo: null }, shop);
  }
  // A shop hidden from clients has no card at all.
  assert.equal(closed.hidden, undefined);
});

test('Night knocks off: knockable at 19:00', { skip }, async t => {
  const { cards } = await setup(t);
  assert.deepEqual((await cards()).night.knock, NO_KNOCK);
});

test('Night knocks off: no Knock from 21:00, with the next opening', { skip }, async t => {
  const { cards } = await setup(t, { clock: manila(5, '21:30') });
  const card = (await cards()).night;
  assert.equal(card.nextOpeningAt, manila(6, '08:00'));
  assert.deepEqual(card.knock, { ...NO_KNOCK, canKnock: false, reason: 'night_knocks_off', nightKnocksOff: true });
});

test('owner night setting controls the card, draft and send even when a client limit wins', { skip }, async t => {
  const { api, cards, knock, drafts } = await setup(t, { clock: manila(5, '21:00') });
  const before = await api('replacement', 'GET', '/me/shop-status');
  assert.equal(before.body.nightKnocks, true);
  const saved = await api('replacement', 'PATCH', '/me/shop-status', { expectedVersion: before.body.version, nightKnocks: false });
  assert.equal(saved.body.nightKnocks, false);
  const card = (await cards()).replacement;
  assert.equal(card.knock.nightKnocksOff, true);
  assert.equal(card.knock.reason, 'night_knocks_off');
  for (const [path, body] of [
    ['/express/drafts', DRAFT('client', 'replacement', { knock: true })],
    ['/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' }],
  ]) {
    const result = await api('client', 'POST', path, body);
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'night_knocks_off');
    assert.equal(result.body.nextOpeningAt, manila(6, '08:00'));
  }
  for (const shop of ['k2', 'k3', 'k4']) await knock('client', shop, MON_19);
  const limited = (await cards()).replacement.knock;
  assert.equal(limited.reason, 'knock_daily_limit');
  assert.equal(limited.nightKnocksOff, true);
  await api('replacement', 'PATCH', '/me/shop-status', { expectedVersion: saved.body.version, nightKnocks: true });
  assert.deepEqual((await cards('other')).replacement.knock, NO_KNOCK);
});

test('knock state is the reading client\'s own: waiting, then too soon on that shop only', { skip }, async t => {
  const { cards, knock } = await setup(t);
  const made = await knock('client', 'replacement', MON_19);
  const mine = await cards('client');
  assert.deepEqual(mine.replacement.knock, { canKnock: false, reason: 'knock_too_soon', id: made.knock.id, status: 'waiting',
    expiresAt: manila(5, '19:15'), nextKnockAt: manila(5, '19:15'), knocksLeftToday: 2 });
  assert.deepEqual(mine.k2.knock, { ...NO_KNOCK, knocksLeftToday: 2 });
  // Another client sees nothing of it.
  const theirs = await cards('other');
  assert.deepEqual(theirs.replacement.knock, NO_KNOCK);
  assert.equal(JSON.stringify(theirs).includes(made.knock.id), false);
});

test('a declined knock', { skip }, async t => {
  const { knock, db, users, cards } = await setup(t);
  const made = await knock('client', 'replacement', MON_19);
  await db.transaction(() => declineShopKnock(db, { id: made.knock.id, user: users.replacement, at: MON_19, createId: id }));
  assert.deepEqual((await cards()).replacement.knock, { canKnock: false, reason: 'knock_too_soon', id: made.knock.id, status: 'declined',
    expiresAt: manila(5, '19:15'), nextKnockAt: manila(5, '19:15'), knocksLeftToday: 2 });
});

test('an expired knock: the shop can be knocked again', { skip }, async t => {
  // At 19:20 the 19:00 knock has expired (whether or not the sweep has run).
  const { knock, cards } = await setup(t, { clock: manila(5, '19:20') });
  const old = await knock('client', 'replacement', MON_19);
  assert.deepEqual((await cards()).replacement.knock, { canKnock: true, reason: null, id: old.knock.id, status: 'expired',
    expiresAt: manila(5, '19:15'), nextKnockAt: null, knocksLeftToday: 2 });
});

test('the daily limit: no knock on any shop until Manila midnight', { skip }, async t => {
  const { cards, knock } = await setup(t);
  for (const shop of ['replacement', 'k2', 'k3']) await knock('client', shop, MON_19);
  const card = (await cards()).k4;
  assert.deepEqual(card.knock, { ...NO_KNOCK, canKnock: false, reason: 'knock_daily_limit', nextKnockAt: manila(6, '00:00'), knocksLeftToday: 0 });
  // A shop still within its wait also reads the daily limit: the later of the two times binds.
  assert.deepEqual((await cards()).replacement.knock.nextKnockAt, manila(6, '00:00'));
});

/* ------------------------------------------------------------------ */
/* The knock draft: POST /express/drafts with knock: true               */
/* ------------------------------------------------------------------ */

test('a knock draft for a knockable closed shop, then the knock, then Yes at the snapshot price', { skip }, async t => {
  const { api, db } = await setup(t);
  const made = await api('client', 'POST', '/express/drafts', DRAFT('client', 'replacement', { knock: true }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.knockDraft, true);
  assert.equal(made.body.shop.supplierId, 'replacement');
  assert.equal(made.body.acceptFirst, true);
  // Checkout and send refuse it while the shop is closed, exactly as any draft for a closed shop.
  const sent = await api('client', 'POST', `/me/carts/${made.body.cartId}/checkout`, { looksRight: true, expressConfirmation: made.body.confirmation });
  assert.deepEqual([sent.status, sent.body.error], [409, 'express_shop_unavailable']);
  const knocked = await api('client', 'POST', '/express/knocks', { cartId: made.body.cartId, supplierId: 'replacement' });
  assert.equal(knocked.status, 201, JSON.stringify(knocked.body));
  const [row] = (await db.query('SELECT list_price_minor FROM express_knocks')).rows;
  assert.equal(Number(row.list_price_minor), 3600);
  // The shop edits its price after the knock; Yes still uses the snapshot.
  await db.query("UPDATE supplier_catalog_items SET base_price_minor = 500 WHERE supplier_id='replacement'");
  const accepted = await api('replacement', 'POST', `/me/knocks/${knocked.body.knock.id}/accept`, {},
    { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'replacement' } });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const [order] = (await db.query('SELECT supplier_subtotal_minor FROM orders WHERE id=$1', [accepted.body.orderId])).rows;
  assert.equal(Number(order.supplier_subtotal_minor), 3600);
});

test('a knock draft is refused as POST /express/knocks would refuse the knock', { skip }, async t => {
  const { api, knock } = await setup(t);
  const refused = async (client, supplierId, status, error) => {
    const res = await api(client, 'POST', '/express/drafts', DRAFT(client, supplierId, { knock: true }));
    assert.deepEqual([res.status, res.body.error], [status, error], `${supplierId}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  await refused('client', 'paused', 409, 'shop_not_knockable');
  await refused('client', 'missed', 409, 'shop_not_knockable');
  await refused('client', 'supplier', 409, 'shop_open');
  await refused('client', 'hidden', 404, 'shop_not_found');
  await knock('client', 'replacement', MON_19);
  assert.equal((await refused('client', 'replacement', 409, 'knock_too_soon')).nextKnockAt, manila(5, '19:15'));
  const bad = await api('client', 'POST', '/express/drafts', DRAFT('client', 'replacement', { knock: 'yes' }));
  assert.deepEqual([bad.status, bad.body.error], [400, 'invalid_knock']);
  // A shop account cannot make one.
  const shop = await api('replacement', 'POST', '/express/drafts', DRAFT('client', 'k2', { knock: true }),
    { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'replacement' } });
  assert.ok([403, 404].includes(shop.status), JSON.stringify(shop.body));
  // Without the flag a closed shop is refused as before.
  const plain = await api('client', 'POST', '/express/drafts', DRAFT('client', 'k2'));
  assert.deepEqual([plain.status, plain.body.error], [409, 'express_shop_unavailable']);
});

test('switch off: knock: true is ignored and the route answers as before', { skip }, async t => {
  const { api } = await setup(t, { enabled: false });
  const withFlag = await api('client', 'POST', '/express/drafts', DRAFT('client', 'replacement', { knock: true }));
  const without = await api('client', 'POST', '/express/drafts', DRAFT('client', 'replacement'));
  assert.deepEqual([withFlag.status, withFlag.body], [without.status, without.body]);
  assert.deepEqual([withFlag.status, withFlag.body.error], [409, 'express_shop_unavailable']);
  const bad = await api('client', 'POST', '/express/drafts', DRAFT('client', 'replacement', { knock: 'yes' }));
  assert.deepEqual([bad.status, bad.body], [without.status, without.body]);
});

test('closedShopPrice on: the priced closed_hours card carries the knock facts; on_hold never does', { skip }, async t => {
  const { cards, api, knock, db } = await setup(t, { mutate: store => {
    store.settings.closedShopPrice = { enabled: true };
    store.deviceTokens = store.deviceTokens.filter(device => device.userId !== 'k3');
  } });
  const closed = await cards();
  assert.equal(closed.replacement.unavailableReason, 'closed_hours');
  assert.equal(closed.replacement.nextOpeningAt, manila(6, '08:00'));
  assert.deepEqual(closed.replacement.weeklyHours, WEEKLY);
  assert.deepEqual(closed.replacement.knock, NO_KNOCK);
  for (const shop of ['paused', 'held', 'missed', 'fees']) {
    assert.equal(closed[shop].unavailableReason, 'on_hold', shop);
    assert.deepEqual(Object.keys(closed[shop]).sort(), LEGACY_CARD_KEYS, shop);
  }

  const made = await knock('client', 'replacement', MON_19);
  for (const owner of ['client', 'other']) {
    const get = await api(owner, 'GET', mapPath(owner));
    assert.equal(get.status, 200);
    const byId = Object.fromEntries(get.body.shops.filter(s => !s.expressAvailable).map(s => [s.supplierId, s]));
    assert.equal(byId.replacement.knock?.id, owner === 'client' ? made.knock.id : null);
    assert.equal(byId.k2.knock.canKnock, true);
    assert.equal(byId.k3.knock.reason, 'shop_app_outdated');
    assert.deepEqual(byId, await cards(owner));
  }
  const legacy = await api('client', 'GET', mapPath('client', false));
  assert.equal(legacy.status, 200);
  assert.ok(legacy.body.shops.every(shop => !shop.knock && !shop.closedPrice));
  await db.query(`UPDATE platform_settings SET settings = jsonb_set(settings, '{knock}', '{"enabled":false}') WHERE singleton`);
  const off = await api('client', 'GET', mapPath('client'));
  assert.equal(off.status, 200);
  assert.ok(off.body.shops.find(s => s.supplierId === 'replacement').closedPrice);
  assert.ok(off.body.shops.every(shop => !shop.knock && !shop.weeklyHours));
});

test('device registration controls the card and both writes without changing the public device', { skip }, async t => {
  const { api, cards, db, drafts } = await setup(t, { mutate: store => { store.deviceTokens = []; } });
  const supplierId = 'replacement';
  const registration = { token: 'shop-install', platform: 'android', appRole: 'supplier' };
  const register = (body = {}, user = supplierId) => api(user, 'POST', '/devices', { ...registration, ...body });
  const card = async () => (await cards())[supplierId].knock;
  const hidden = async () => assert.deepEqual(await card(), { ...NO_KNOCK, canKnock: false, reason: 'shop_app_outdated' });
  const old = await register();
  assert.equal(old.status, 201);
  assert.equal(Object.hasOwn(old.body.device, 'capabilities'), false);
  await hidden();
  for (const [path, body] of [
    ['/express/drafts', DRAFT('client', supplierId, { knock: true })],
    ['/express/knocks', { cartId: drafts.client.cartId, supplierId }],
  ]) {
    const res = await api('client', 'POST', path, body);
    assert.deepEqual([res.status, res.body.error], [409, 'shop_app_outdated']);
  }
  assert.equal((await db.query('SELECT 1 FROM express_knocks')).rowCount, 0);
  assert.equal((await db.query("SELECT 1 FROM notifications WHERE type='express_knock'")).rowCount, 0);
  for (const capabilities of [null, 'express_knock', [1], [''], ['Express_knock'], ['has space'], ['x'.repeat(41)], Array(17).fill('a')]) {
    const res = await register({ capabilities });
    assert.deepEqual([res.status, res.body.error], [400, 'invalid_device_capabilities']);
  }
  const capabilities = ['express_knock', 'x'.repeat(40), ...Array.from({ length: 14 }, (_, i) => 'future_' + i)];
  const refreshed = await register({ capabilities });
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.body.device, old.body.device);
  const read = async () => (await db.query('SELECT capabilities FROM device_tokens WHERE token=$1', [registration.token])).rows[0].capabilities;
  assert.deepEqual(await read(), capabilities);
  await assert.rejects(db.query("UPDATE device_tokens SET capabilities=ARRAY['UPPER']"), { code: '23514' });
  assert.deepEqual(await card(), NO_KNOCK);
  assert.equal((await register({ capabilities: [] })).status, 200);
  await hidden();
  await register({ capabilities });
  await register();
  assert.deepEqual(await read(), []);
  await hidden();
  await register({ capabilities });
  const moved = await register({ capabilities }, 'k2');
  assert.equal(moved.body.reassigned, true);
  await hidden();
  assert.equal((await cards()).k2.knock.canKnock, true);
  await register({ capabilities });
  assert.equal((await api(supplierId, 'POST', '/devices/unregister', { token: registration.token })).status, 200);
  await hidden();
});
