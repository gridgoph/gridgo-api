import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { defaultShopSchedule } from '../src/availability.js';
import { startListingReview } from '../src/catalog-review-state.js';
import { closedByHours, closedShopPriceEnabled } from '../src/express-unavailable-shops.js';
import { fixture as schedFixture, addShop, caller } from './fixtures/scheduling.js';
import { fixture as pgFixture, AT as PG_AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;

// Wednesday 09:00 Manila (open for default Mon-Sat 08:00-18:00 schedule)
const OPEN_AT = '2026-09-23T01:00:00.000Z';
// Wednesday 20:00 Manila (closed for default Mon-Sat 08:00-18:00 schedule, opens Thu 08:00 Manila = 2026-09-24T00:00:00.000Z)
const EVENING_AT = '2026-09-23T12:00:00.000Z';
// Sunday 10:00 Manila (closed day for Mon-Sat schedule, opens Mon 08:00 Manila = 2026-09-27T00:00:00.000Z)
const SUNDAY_AT = '2026-09-27T02:00:00.000Z';
const LOCATION = { lat: 7.064, lng: 125.6085 };
const FILES = [{ fileId: 'file_art', copies: 2, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }];
const REQUEST = { location: LOCATION, fulfillmentMode: 'pickup', files: FILES, acceptFirst: true, includeUnavailable: true };

function scheduleWith({ week, closures = [] }) {
  return { utcOffsetMinutes: 480, week, closures };
}

// Open 08:00-18:00 Mon-Sat; closed at EVENING_AT and SUNDAY_AT.
const DAYTIME_HOURS = defaultShopSchedule();
// Open 08:00-22:00 every day; open at OPEN_AT, EVENING_AT, and SUNDAY_AT.
const LATE_HOURS = scheduleWith({ week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 8 * 60, closesMinute: 22 * 60 })) });

function unitSetup({ switchOn = false } = {}) {
  const { store, client } = schedFixture({ express: true });
  store.settings.expressDeliveryMinimumMinor = 0;
  store.settings.closedShopPrice = { enabled: switchOn };
  addShop(store, 'shop_hours', { express: true, lat: 7.066, lng: 125.6085, schedule: structuredClone(DAYTIME_HOURS) });
  addShop(store, 'shop_closure', { express: true, lat: 7.067, lng: 125.6085, schedule: scheduleWith({
    week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 8 * 60, closesMinute: 22 * 60 })),
    closures: [{ startDay: '2026-09-23', endDay: '2026-09-23' }],
  }) });
  addShop(store, 'shop_manual_closed', { express: true, lat: 7.068, lng: 125.6085, schedule: structuredClone(DAYTIME_HOURS), closed: true });
  addShop(store, 'shop_paused', { express: true, lat: 7.069, lng: 125.6085, schedule: structuredClone(DAYTIME_HOURS) });
  addShop(store, 'shop_missed', { express: true, lat: 7.070, lng: 125.6085, schedule: structuredClone(DAYTIME_HOURS) });
  addShop(store, 'shop_overdue', { express: true, lat: 7.071, lng: 125.6085, schedule: structuredClone(DAYTIME_HOURS) });
  addShop(store, 'shop_express_off', { express: false, lat: 7.072, lng: 125.6085, schedule: structuredClone(DAYTIME_HOURS) });
  addShop(store, 'shop_a4_only_closed', { express: true, lat: 7.073, lng: 125.6085, schedule: structuredClone(DAYTIME_HOURS) });
  addShop(store, 'shop_far_closed', { express: true, lat: 14.6, lng: 120.98, schedule: structuredClone(DAYTIME_HOURS) });

  // shop_a stays open at EVENING_AT; shop_b is open and pricier
  const profile = id => store.supplierProfiles.find(row => row.userId === id);
  profile('shop_a').schedule = structuredClone(LATE_HOURS);
  profile('shop_b').schedule = structuredClone(LATE_HOURS);
  profile('shop_paused').availability = { pausedUntil: '2026-09-24T00:00:00.000Z' };
  profile('shop_missed').availability = { missedJobPause: { active: true, since: OPEN_AT } };
  store.shopMoneyEvents = [{
    id: 'sme_overdue', supplierId: 'shop_overdue', kind: 'pay_request',
    createdAt: '2026-09-18T00:00:00.000Z',
    data: { amountMinor: 5000, deadlineAt: '2026-09-20T00:00:00.000Z' },
  }];

  for (const item of store.catalogItems) {
    Object.assign(item, {
      express: item.supplierId !== 'shop_express_off',
      pricingUnit: 'per_page',
      subcategoryCode: 'document_printing',
      printLayouts: ['fit_to_paper'],
      basePriceMinor: item.supplierId === 'shop_hours' ? 200 : item.supplierId === 'shop_a' ? 500 : 400,
    });
  }
  for (const service of store.supplierServices) {
    Object.assign(service, { categoryCode: 'document_publication', turnaroundHours: 1, standardTurnaroundHours: 1 });
  }
  store.files.find(f => f.fileId === 'file_art').detected = { pageCount: 3 };
  return { store, client, profile, call: (at = EVENING_AT) => caller(store, client, at) };
}

test('closedShopPrice switch off preserves exact legacy closed_now response and unpriced shape', async () => {
  const { store, call } = unitSetup({ switchOn: false });
  assert.equal(closedShopPriceEnabled(store.settings), false);
  assert.equal(closedShopPriceEnabled({}), false);

  const before = JSON.stringify(store);
  const res = await call(EVENING_AT)('POST', '/express/shops', REQUEST);
  assert.equal(res.status, 200);
  assert.equal(JSON.stringify(store), before);

  const byId = new Map(res.body.shops.map(s => [s.supplierId, s]));
  assert.equal(byId.get('shop_a').selectable, true);
  assert.equal(byId.get('shop_a').expressAvailable, true);
  assert.equal(Object.hasOwn(byId.get('shop_a'), 'closedPrice'), false);

  for (const id of ['shop_hours', 'shop_closure', 'shop_manual_closed', 'shop_paused', 'shop_missed', 'shop_overdue']) {
    const shop = byId.get(id);
    assert.equal(shop.unavailableReason, 'closed_now', `${id} must stay closed_now when switch is off`);
    assert.equal(shop.selectable, false);
    assert.equal(shop.expressAvailable, false);
    assert.deepEqual(shop.catalogItemIds, []);
    for (const field of ['closedPrice', 'quote', 'price', 'paymentTiming', 'deliveryFareMinor', 'nextOpeningAt', 'hours']) {
      assert.equal(Object.hasOwn(shop, field), false, `${id} must omit ${field} when switch is off`);
    }
  }
  assert.equal(byId.get('shop_express_off').unavailableReason, 'express_off');

  const dir = await call(EVENING_AT)('GET', '/express/shops/locations?productType=documents&paper=a4');
  assert.equal(dir.status, 200);
  const dirById = new Map(dir.body.shops.map(s => [s.supplierId, s]));
  assert.equal(dirById.get('shop_hours').availability, 'closed_now');
  assert.equal(dirById.get('shop_manual_closed').availability, 'closed_now');
  assert.equal(dirById.get('shop_missed').availability, 'closed_now');
});

test('switch off: A3 delivery map read near an online home printer returns 200, drops the home printer, and lists capable shops', async () => {
  const { store, profile, call } = unitSetup({ switchOn: false });
  store.settings.supplierOnboarding = { ...store.settings.supplierOnboarding, unverifiedShopsEnabled: true };
  store.supplierPayoutAccounts = [{ supplierId: 'shop_b', qrFileId: 'qr_home_online' }];
  store.files.push({ fileId: 'qr_home_online', ownerId: 'shop_b', purpose: 'supplier_payout_qr', state: 'ready', objectKey: 'shop_b/qr.jpg', references: [] });
  Object.assign(profile('shop_b'), {
    supplierType: 'home',
    barangay: 'Online home barangay',
    shopName: 'Private online home',
    pickupAvailable: true,
    homePrinter: {
      startedAt: OPEN_AT, starterApprovedAt: OPEN_AT, onboardingLiveAt: OPEN_AT,
      barangay: 'Online home barangay', street: 'Private street', online: true,
      location: { ...profile('shop_b').shop, at: OPEN_AT },
      pinConsent: { accepted: true }, privacyAgreement: { accepted: true },
    },
  });
  // shop_a offers A3; shop_b is an online home printer (short/A4/long only)
  const itemA = store.catalogItems.find(item => item.supplierId === 'shop_a');
  store.catalogOptionGroups.push({ id: `size_${itemA.id}`, catalogItemId: itemA.id, name: 'Size', kind: 'spec', required: true });
  store.catalogOptions.push({ id: `a3_${itemA.id}`, optionGroupId: `size_${itemA.id}`, label: 'A3', specBinding: { fieldCode: 'size', value: 'A3' }, active: true, priceModifierMinor: 0 });

  const a3Delivery = {
    location: LOCATION,
    fulfillmentMode: 'delivery',
    dropoff: { ...LOCATION, label: 'Destination' },
    acceptFirst: true,
    files: [{ ...FILES[0], paper: 'a3' }],
  };

  // Legacy read (no includeUnavailable): 200, home printer dropped, shop_a listed and selectable
  const legacy = await call(OPEN_AT)('POST', '/express/shops', a3Delivery);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.shops.some(s => s.supplierId === 'shop_b'), false);
  const openShop = legacy.body.shops.find(s => s.supplierId === 'shop_a');
  assert.equal(openShop?.selectable, true);
  assert.ok(Number.isSafeInteger(openShop?.price?.totalMinor));

  // Map read (includeUnavailable: true): 200, shop_a selectable, home printer unpriced product_not_offered
  const mapRead = await call(OPEN_AT)('POST', '/express/shops', { ...a3Delivery, includeUnavailable: true });
  assert.equal(mapRead.status, 200);
  assert.equal(mapRead.body.shops.find(s => s.supplierId === 'shop_a')?.selectable, true);
  const homePin = mapRead.body.shops.find(s => s.supplierId === 'shop_b');
  assert.equal(homePin?.selectable, false);
  assert.equal(homePin?.unavailableReason, 'product_not_offered');
  assert.equal(Object.hasOwn(homePin, 'price'), false);
  assert.equal(Object.hasOwn(homePin, 'closedPrice'), false);
});

test('switch on splits closed_hours and on_hold, prices closed_hours identically to open, and never leaks hold causes', async () => {
  const { store, call } = unitSetup({ switchOn: true });
  assert.equal(closedShopPriceEnabled(store.settings), true);

  // Measure shop_hours's exact price while it is open (OPEN_AT = Wed 09:00 Manila)
  const openRead = await call(OPEN_AT)('POST', '/express/shops', REQUEST);
  const openShopHours = openRead.body.shops.find(s => s.supplierId === 'shop_hours');
  assert.equal(openShopHours.selectable, true);
  assert.equal(openShopHours.expressAvailable, true);

  // Now read at EVENING_AT (Wed 20:00 Manila): shop_hours is closed by weekly hours, shop_closure by closed day
  const before = JSON.stringify(store);
  const eveningRead = await call(EVENING_AT)('POST', '/express/shops', REQUEST);
  assert.equal(eveningRead.status, 200);
  assert.equal(JSON.stringify(store), before, 'closed-shop pricing never mutates the store');

  const byId = new Map(eveningRead.body.shops.map(s => [s.supplierId, s]));
  const closedHours = byId.get('shop_hours');
  assert.equal(closedHours.unavailableReason, 'closed_hours');
  assert.equal(closedHours.closedPrice, true);
  assert.equal(closedHours.selectable, false);
  assert.equal(closedHours.expressAvailable, false);
  assert.equal(closedHours.isOpenNow, false);
  assert.equal(closedHours.openStatus, 'closed');
  assert.equal(closedHours.readyAt, null);
  assert.deepEqual(closedHours.catalogItemIds, openShopHours.catalogItemIds);
  assert.ok(closedHours.catalogItemIds.length > 0);
  // Exact price equality between open and closed_hours
  assert.deepEqual(closedHours.price, openShopHours.price);
  assert.equal(closedHours.quote.totalMinor, openShopHours.quote.totalMinor);
  assert.equal(closedHours.quote.clientItemSubtotalMinor, openShopHours.quote.clientItemSubtotalMinor);
  assert.equal(closedHours.quote.deliveryFeeMinor, openShopHours.quote.deliveryFeeMinor);
  assert.equal(closedHours.paymentTiming, openShopHours.paymentTiming);
  assert.equal(closedHours.deliveryFareMinor, openShopHours.deliveryFareMinor);
  assert.equal(closedHours.walkingTimeMinutes, openShopHours.walkingTimeMinutes);
  // Opening time and hours preserved for "Closed today · Opens ..." line
  assert.equal(closedHours.nextOpeningAt, '2026-09-24T00:00:00.000Z');
  assert.equal(closedHours.hours.nextOpeningAt, '2026-09-24T00:00:00.000Z');
  assert.equal(closedHours.hours.isOpenNow, false);
  assert.equal(closedHours.hours.timeZone, 'Asia/Manila');
  assert.ok(Array.isArray(closedHours.hours.schedule.week));

  // Closed-day closure also classifies as closed_hours with next opening
  const closedDay = byId.get('shop_closure');
  assert.equal(closedDay.unavailableReason, 'closed_hours');
  assert.equal(closedDay.closedPrice, true);
  assert.equal(closedDay.selectable, false);
  assert.equal(closedDay.nextOpeningAt, '2026-09-24T00:00:00.000Z');
  assert.ok(Number.isSafeInteger(closedDay.price?.totalMinor));

  // Sunday closed day -> opens Monday 08:00 Manila (2026-09-28T00:00:00.000Z)
  const sundayRead = await call(SUNDAY_AT)('POST', '/express/shops', REQUEST);
  const sundayShop = sundayRead.body.shops.find(s => s.supplierId === 'shop_hours');
  assert.equal(sundayShop.unavailableReason, 'closed_hours');
  assert.equal(sundayShop.closedPrice, true);
  assert.equal(sundayShop.nextOpeningAt, '2026-09-28T00:00:00.000Z');

  // Every hold reason collapses to identical opaque on_hold shape (both after hours AND during open hours!)
  const holdIds = ['shop_manual_closed', 'shop_paused', 'shop_missed', 'shop_overdue'];
  for (const readAt of [OPEN_AT, EVENING_AT]) {
    const read = await call(readAt)('POST', '/express/shops', REQUEST);
    const shapes = [];
    for (const id of holdIds) {
      const shop = read.body.shops.find(s => s.supplierId === id);
      assert.equal(shop.unavailableReason, 'on_hold', `${id} at ${readAt} must be on_hold`);
      assert.equal(shop.selectable, false);
      assert.equal(shop.expressAvailable, false);
      assert.deepEqual(shop.catalogItemIds, []);
      for (const field of ['closedPrice', 'quote', 'price', 'paymentTiming', 'deliveryFareMinor', 'nextOpeningAt', 'hours']) {
        assert.equal(Object.hasOwn(shop, field), false, `${id} must omit ${field}`);
      }
      shapes.push(Object.keys(shop).sort());
    }
    // Every hold kind has the exact same set of keys — impossible to distinguish hold cause
    for (const keys of shapes.slice(1)) assert.deepEqual(keys, shapes[0]);
  }

  // express_off stays unpriced
  const expressOff = byId.get('shop_express_off');
  assert.equal(expressOff.unavailableReason, 'express_off');
  assert.equal(Object.hasOwn(expressOff, 'closedPrice'), false);
  assert.equal(Object.hasOwn(expressOff, 'price'), false);
  assert.deepEqual(expressOff.catalogItemIds, []);

  // File-free directory splits closed_hours vs on_hold with unchanged wire keys
  const dir = await call(EVENING_AT)('GET', '/express/shops/locations?productType=documents&paper=a4');
  assert.equal(dir.status, 200);
  const dirById = new Map(dir.body.shops.map(s => [s.supplierId, s]));
  assert.equal(dirById.get('shop_a').availability, 'open');
  assert.equal(dirById.get('shop_hours').availability, 'closed_hours');
  assert.equal(dirById.get('shop_closure').availability, 'closed_hours');
  for (const id of holdIds) assert.equal(dirById.get(id).availability, 'on_hold');
  assert.equal(dirById.get('shop_express_off').availability, 'express_off');
  for (const pin of dir.body.shops) {
    assert.deepEqual(Object.keys(pin).sort(), ['availability', 'barangay', 'location', 'name', 'printerType', 'supplierId']);
  }
});

test('open and closed cards use the approved listing and respect live turnaround and suspension', async () => {
  const { store, call } = unitSetup({ switchOn: true });
  const item = store.catalogItems.find(row => row.supplierId === 'shop_hours');
  const card = async at => (await call(at)('POST', '/express/shops', REQUEST)).body.shops
    .find(shop => shop.supplierId === item.supplierId);
  const original = await card(OPEN_AT);
  startListingReview(store, item);
  item.basePriceMinor += 100;
  item.printLayouts = [];
  Object.assign(item, { turnaroundMode: 'override', turnaroundHours: 2 });
  const open = await card(OPEN_AT);
  assert.equal(Date.parse(open.readyAt) - Date.parse(original.readyAt), 3600000);
  assert.deepEqual(open.price, original.price);
  const closed = await card(EVENING_AT);
  assert.deepEqual(closed.price, original.price);
  assert.deepEqual(closed.catalogItemIds, [item.id]);
  assert.equal(closed.readyAt, null);
  item.suspendedAt = OPEN_AT;
  assert.equal(await card(OPEN_AT), undefined);
  assert.equal(await card(EVENING_AT), undefined);
});

test('open shops always sort first, decide cheapest/filterData/nearby, and closed_hours cannot be drafted directly', async () => {
  const { store, call } = unitSetup({ switchOn: true });
  // shop_hours is cheaper (200) than open shop_a (500) and shop_b (400), yet open shops must come first
  const cheapest = await call(EVENING_AT)('POST', '/express/shops', { ...REQUEST, sort: 'cheapest' });
  const openCount = cheapest.body.shops.filter(s => s.expressAvailable).length;
  assert.equal(openCount, 2);
  assert.deepEqual(cheapest.body.shops.slice(0, 2).map(s => s.supplierId), ['shop_b', 'shop_a']);
  assert.equal(cheapest.body.shops[0].price.totalMinor > cheapest.body.shops.find(s => s.supplierId === 'shop_hours').price.totalMinor, true);
  // filterData counts only open shops and its price histogram excludes closed_hours
  assert.equal(cheapest.body.filterData.printers, 2);
  assert.equal(cheapest.body.filterData.openNow, 2);
  assert.equal(cheapest.body.filterData.price.total.minMinor, cheapest.body.shops[0].price.totalMinor);

  // Explicit Nearby delivery marks out-of-zone closed shop as too_far_for_delivery with no price
  const nearby = await call(EVENING_AT)('POST', '/express/shops', {
    ...REQUEST, fulfillmentMode: 'delivery', dropoff: { ...LOCATION, label: 'Destination' }, sort: 'nearby',
  });
  const farClosed = nearby.body.shops.find(s => s.supplierId === 'shop_far_closed');
  assert.equal(farClosed.unavailableReason, 'too_far_for_delivery');
  assert.equal(Object.hasOwn(farClosed, 'closedPrice'), false);
  assert.equal(Object.hasOwn(farClosed, 'price'), false);

  // Delivery below minimum still prices closed_hours with deliveryMinimumMet: false (matching open behaviour)
  store.settings.expressDeliveryMinimumMinor = 100_000;
  const minDelivery = await call(EVENING_AT)('POST', '/express/shops', {
    ...REQUEST, fulfillmentMode: 'delivery', dropoff: { ...LOCATION, label: 'Destination' }, sort: 'nearest',
  });
  const closedMin = minDelivery.body.shops.find(s => s.supplierId === 'shop_hours');
  assert.equal(closedMin.unavailableReason, 'closed_hours');
  assert.equal(closedMin.closedPrice, true);
  assert.equal(closedMin.deliveryMinimumMet, false);
  assert.equal(closedMin.selectable, false);
  assert.ok(Number.isSafeInteger(closedMin.price?.totalMinor));

  // Direct draft or just_print_it still refuses a closed_hours shop
  store.settings.expressDeliveryMinimumMinor = 0;
  await assert.rejects(
    call(EVENING_AT)('POST', '/express/drafts', { ...REQUEST, supplierId: 'shop_hours' }),
    { code: 'express_shop_unavailable' },
  );
  const { includeUnavailable: _unused, ...autoReq } = REQUEST;
  const auto = await call(EVENING_AT)('POST', '/express/drafts', {
    ...autoReq, selection: 'just_print_it', fareLimit: 'any',
  });
  assert.ok(['shop_a', 'shop_b'].includes(auto.body.shop.supplierId));
});

test('closed_hours shop that cannot print the requested paper falls back to product_not_offered without a price', async () => {
  const { store, call } = unitSetup({ switchOn: true });
  // Only shop_a and shop_hours offer A3; shop_a4_only_closed does NOT offer A3
  for (const item of store.catalogItems) {
    if (!['shop_a', 'shop_hours'].includes(item.supplierId)) continue;
    store.catalogOptionGroups.push({ id: `size_${item.id}`, catalogItemId: item.id, name: 'Size', kind: 'spec', required: true });
    store.catalogOptions.push({ id: `a3_${item.id}`, optionGroupId: `size_${item.id}`, label: 'A3', specBinding: { fieldCode: 'size', value: 'A3' }, active: true, priceModifierMinor: 0 });
  }
  const a3Req = { ...REQUEST, files: [{ ...FILES[0], paper: 'a3' }] };
  const openRes = await call(OPEN_AT)('POST', '/express/shops', a3Req);
  const closedRes = await call(EVENING_AT)('POST', '/express/shops', a3Req);
  const byId = new Map(closedRes.body.shops.map(s => [s.supplierId, s]));

  const pricedA3 = byId.get('shop_hours');
  assert.equal(pricedA3.unavailableReason, 'closed_hours');
  assert.equal(pricedA3.closedPrice, true);
  assert.deepEqual(pricedA3.price, openRes.body.shops.find(s => s.supplierId === 'shop_hours').price);

  const unsupportedA3 = byId.get('shop_a4_only_closed');
  assert.equal(unsupportedA3.unavailableReason, 'product_not_offered');
  assert.equal(Object.hasOwn(unsupportedA3, 'closedPrice'), false);
  assert.equal(Object.hasOwn(unsupportedA3, 'price'), false);
  assert.equal(Object.hasOwn(unsupportedA3, 'hours'), false);
  assert.deepEqual(unsupportedA3.catalogItemIds, []);

  const directory = await call(EVENING_AT)('GET', '/express/shops/locations?productType=documents&paper=a3');
  const pins = new Map(directory.body.shops.map(shop => [shop.supplierId, shop.availability]));
  assert.equal(pins.get('shop_hours'), 'closed_hours');
  assert.equal(pins.get('shop_a4_only_closed'), 'product_not_offered');
  assert.equal(pins.get('shop_manual_closed'), 'on_hold');
  assert.equal(pins.get('shop_express_off'), 'express_off');
  store.settings.closedShopPrice.enabled = false;
  const legacy = await call(EVENING_AT)('GET', '/express/shops/locations?productType=documents&paper=a3');
  assert.equal(legacy.body.shops.find(s => s.supplierId === 'shop_a4_only_closed').availability, 'closed_now');
});

test('closed_hours keeps Plans pricing identical and distinguishes QR reopening from shop hours', async () => {
  const { store, call } = unitSetup({ switchOn: true });
  Object.assign(store.settings, { expressCheckout: { manualQrReviewOpens: '08:30' } });
  for (const item of store.catalogItems) {
    if (!['shop_a', 'shop_hours', 'shop_manual_closed'].includes(item.supplierId)) continue;
    Object.assign(item, { subcategoryCode: 'blueprint_cad_plotting', pricingUnit: 'per_unit', basePriceMinor: item.supplierId === 'shop_hours' ? 6500 : 8000 });
    store.supplierServices.find(s => s.id === item.supplierServiceId).categoryCode = 'specialized_prototyping';
    store.catalogOptionGroups.push({ id: `size_${item.id}`, catalogItemId: item.id, name: 'Size', kind: 'spec', required: true });
    store.catalogOptions.push({ id: `a2_${item.id}`, optionGroupId: `size_${item.id}`, label: '20x30 / A2', specBinding: { fieldCode: 'size', value: 'A2' }, active: true, priceModifierMinor: 0 });
  }
  const plansReq = { ...REQUEST, productType: 'plans', files: [{ ...FILES[0], paper: 'a2' }] };
  const openRes = await call(OPEN_AT)('POST', '/express/shops', plansReq);
  const closedRes = await call(EVENING_AT)('POST', '/express/shops', plansReq);

  const openPlanShop = openRes.body.shops.find(s => s.supplierId === 'shop_hours');
  const closedPlanShop = closedRes.body.shops.find(s => s.supplierId === 'shop_hours');
  assert.equal(closedPlanShop.unavailableReason, 'closed_hours');
  assert.equal(closedPlanShop.closedPrice, true);
  const qrOpensAt = '2026-09-24T00:30:00.000Z';
  assert.equal(Object.hasOwn(openPlanShop.price, 'qrOpensAt'), false);
  assert.equal(Object.hasOwn(openPlanShop.quote, 'qrOpensAt'), false);
  assert.deepEqual(closedPlanShop.price, { ...openPlanShop.price, qrOpensAt });
  assert.equal(closedPlanShop.quote.qrOpensAt, qrOpensAt);
  assert.equal(closedPlanShop.quote.totalMinor, openPlanShop.quote.totalMinor);
  assert.equal(closedPlanShop.nextOpeningAt, '2026-09-24T00:00:00.000Z');

  const heldPlanShop = closedRes.body.shops.find(s => s.supplierId === 'shop_manual_closed');
  assert.equal(heldPlanShop.unavailableReason, 'on_hold');
  assert.equal(Object.hasOwn(heldPlanShop, 'closedPrice'), false);
  assert.equal(Object.hasOwn(heldPlanShop, 'price'), false);
});

test('home printer closed by own hours keeps privacy (no hours/location/name), while offline or rider-hours-closed is on_hold', async () => {
  const { store, profile, call } = unitSetup({ switchOn: true });
  store.settings.supplierOnboarding = { ...store.settings.supplierOnboarding, unverifiedShopsEnabled: true };
  store.supplierPayoutAccounts = [
    { supplierId: 'shop_hours', qrFileId: 'qr_home_hours' },
    { supplierId: 'shop_paused', qrFileId: 'qr_home_paused' },
    { supplierId: 'shop_b', qrFileId: 'qr_home_b' },
  ];
  for (const [ownerId, fileId] of [['shop_hours', 'qr_home_hours'], ['shop_paused', 'qr_home_paused'], ['shop_b', 'qr_home_b']]) {
    store.files.push({ fileId, ownerId, purpose: 'supplier_payout_qr', state: 'ready', objectKey: `${ownerId}/qr.jpg`, references: [] });
  }
  // Home printer closed by its own onboarding schedule
  Object.assign(profile('shop_hours'), {
    supplierType: 'home',
    barangay: 'Sample barangay',
    shopName: 'Private home name',
    pickupAvailable: true,
    schedule: structuredClone(DAYTIME_HOURS),
    homePrinter: {
      startedAt: OPEN_AT, starterApprovedAt: OPEN_AT, onboardingLiveAt: OPEN_AT,
      barangay: 'Sample barangay', street: 'Private street', online: true,
      location: { ...profile('shop_hours').shop, at: OPEN_AT },
      pinConsent: { accepted: true }, privacyAgreement: { accepted: true },
    },
  });
  // Offline home printer -> on_hold
  Object.assign(profile('shop_paused'), {
    supplierType: 'home',
    barangay: 'Other barangay',
    shopName: 'Private paused home',
    pickupAvailable: true,
    availability: {},
    homePrinter: {
      startedAt: OPEN_AT, starterApprovedAt: OPEN_AT, onboardingLiveAt: OPEN_AT,
      barangay: 'Other barangay', street: 'Private street 2', online: false,
      location: { ...profile('shop_paused').shop, at: OPEN_AT },
      pinConsent: { accepted: true }, privacyAgreement: { accepted: true },
    },
  });
  // Online home printer with no schedule, closed only by GRIDGO delivery hours at EVENING_AT -> on_hold
  Object.assign(profile('shop_b'), {
    supplierType: 'home',
    barangay: 'Delivery barangay',
    shopName: 'Private delivery home',
    pickupAvailable: true,
    schedule: null,
    homePrinter: {
      startedAt: OPEN_AT, starterApprovedAt: OPEN_AT,
      barangay: 'Delivery barangay', street: 'Private street 3', online: true,
      location: { ...profile('shop_b').shop, at: OPEN_AT },
      pinConsent: { accepted: true }, privacyAgreement: { accepted: true },
    },
  });

  assert.equal(closedByHours(profile('shop_hours'), EVENING_AT), true);
  assert.equal(closedByHours(profile('shop_paused'), EVENING_AT), false);
  assert.equal(closedByHours(profile('shop_b'), EVENING_AT), false);

  const pickupRead = await call(EVENING_AT)('POST', '/express/shops', REQUEST);
  const homeClosed = pickupRead.body.shops.find(s => s.supplierId === 'shop_hours');
  assert.equal(homeClosed.unavailableReason, 'closed_hours');
  assert.equal(homeClosed.closedPrice, true);
  assert.equal(homeClosed.printerType, 'home');
  assert.equal(homeClosed.name, 'Sample barangay');
  assert.equal(homeClosed.address, 'Sample barangay');
  assert.equal(homeClosed.location, null);
  assert.equal(homeClosed.logo, null);
  assert.equal(homeClosed.distanceApproximate, true);
  assert.equal(homeClosed.nextOpeningAt, '2026-09-24T00:00:00.000Z');
  assert.equal(Object.hasOwn(homeClosed, 'hours'), false, 'home printer never exposes weekly schedule');
  assert.ok(Number.isSafeInteger(homeClosed.price?.totalMinor));

  const homeOffline = pickupRead.body.shops.find(s => s.supplierId === 'shop_paused');
  assert.equal(homeOffline.unavailableReason, 'on_hold');
  assert.equal(Object.hasOwn(homeOffline, 'closedPrice'), false);

  // Delivery outside GRIDGO rider hours (EVENING_AT = 20:00 Manila; riders close 18:00):
  // online home printer (shop_b) and open physical shop (shop_a) are NOT closed by their own hours -> on_hold
  const deliveryRead = await call(EVENING_AT)('POST', '/express/shops', {
    ...REQUEST, fulfillmentMode: 'delivery', dropoff: { ...LOCATION, label: 'Destination' },
  });
  const riderClosedHome = deliveryRead.body.shops.find(s => s.supplierId === 'shop_b');
  assert.equal(riderClosedHome.unavailableReason, 'on_hold');
  assert.equal(Object.hasOwn(riderClosedHome, 'closedPrice'), false);
  const riderClosedOpenShop = deliveryRead.body.shops.find(s => s.supplierId === 'shop_a');
  assert.equal(riderClosedOpenShop.unavailableReason, 'on_hold');
  assert.equal(Object.hasOwn(riderClosedOpenShop, 'closedPrice'), false);

  // Filters: shopsOnly hides closed home printer; verifiedOnly hides starter (unverified) home printer
  const shopsOnly = await call(EVENING_AT)('POST', '/express/shops', { ...REQUEST, shopsOnly: true });
  assert.equal(shopsOnly.body.shops.some(s => s.supplierId === 'shop_hours'), false);
  const verifiedOnly = await call(EVENING_AT)('POST', '/express/shops', { ...REQUEST, verifiedOnly: true });
  assert.equal(verifiedOnly.body.shops.some(s => s.supplierId === 'shop_hours'), false);
  assert.equal(verifiedOnly.body.shops.some(s => s.supplierId === 'shop_closure'), true);

  // A3 request with home printer does not crash the map (falls back to product_not_offered)
  for (const item of store.catalogItems) {
    if (item.supplierId !== 'shop_a') continue;
    store.catalogOptionGroups.push({ id: `size_${item.id}`, catalogItemId: item.id, name: 'Size', kind: 'spec', required: true });
    store.catalogOptions.push({ id: `a3_${item.id}`, optionGroupId: `size_${item.id}`, label: 'A3', specBinding: { fieldCode: 'size', value: 'A3' }, active: true, priceModifierMinor: 0 });
  }
  const a3Read = await call(EVENING_AT)('POST', '/express/shops', { ...REQUEST, files: [{ ...FILES[0], paper: 'a3' }] });
  assert.equal(a3Read.status, 200);
  const homeA3 = a3Read.body.shops.find(s => s.supplierId === 'shop_hours');
  assert.equal(homeA3.unavailableReason, 'product_not_offered');
  assert.equal(Object.hasOwn(homeA3, 'closedPrice'), false);
});

test('allowPendingPreviews marks offering closed_hours shops as closedPrice with pricePending until prepared', async () => {
  const { store, call } = unitSetup({ switchOn: true });
  for (const item of store.catalogItems) {
    item.expressPricing = { a4: { bw: 200, light: 400, full: 600 } };
  }
  const v2File = {
    fileId: 'file_art', copies: 1, printVersion: 2, paper: 'a4',
    colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [],
  };
  const pendingRes = await call(EVENING_AT)('POST', '/express/shops', {
    location: LOCATION, fulfillmentMode: 'pickup', acceptFirst: true,
    includeUnavailable: true, allowPendingPreviews: true, files: [v2File],
  });
  assert.equal(pendingRes.status, 200);
  assert.equal(pendingRes.body.pricesPending, true);
  const closedPending = pendingRes.body.shops.find(s => s.supplierId === 'shop_hours');
  assert.equal(closedPending.unavailableReason, 'closed_hours');
  assert.equal(closedPending.closedPrice, true);
  assert.equal(closedPending.pricePending, true);
  assert.equal(closedPending.quote, null);
  assert.equal(closedPending.price, null);
  assert.equal(closedPending.selectable, false);
  assert.equal(closedPending.nextOpeningAt, '2026-09-24T00:00:00.000Z');
  assert.equal(closedPending.hours.nextOpeningAt, '2026-09-24T00:00:00.000Z');

  const onHold = pendingRes.body.shops.find(s => s.supplierId === 'shop_manual_closed');
  assert.equal(onHold.unavailableReason, 'on_hold');
  assert.equal(Object.hasOwn(onHold, 'closedPrice'), false);
  assert.equal(Object.hasOwn(onHold, 'pricePending'), false);
});

// ---------------------------------------------------------------------------
// PostgreSQL HTTP parity, settings switch, Knock parity, and 40-shop benchmark
// ---------------------------------------------------------------------------
const PG_RESET = 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats, express_knocks RESTART IDENTITY CASCADE';

function seedMarketStore(shopCount = 40) {
  const store = pgFixture();
  store.taxonomy = defaultTaxonomy();
  store.settings.expressDeliveryMinimumMinor = 0;
  for (const item of store.catalogItems) item.active = false;
  const template = store.supplierProfiles.find(row => row.userId === 'supplier');
  template.isClosed = true; // hide fixture default supplier from open pool

  for (let i = 0; i < shopCount; i++) {
    const id = `shop_${String(i + 1).padStart(2, '0')}`;
    const lat = LOCATION.lat + (i % 8) * 0.002;
    const lng = LOCATION.lng + Math.floor(i / 8) * 0.002;
    store.users.push({
      id, role: 'supplier', email: `${id}@example.invalid`, name: `Shop ${id}`,
      clerkUserId: `clerk_${id}`, createdAt: PG_AT, verificationStatus: 'approved',
    });
    store.userRoleMemberships.push({ userId: id, role: 'supplier', createdAt: PG_AT });
    store.approvalCases.push({
      id: `case_${id}`, userId: id, kind: 'supplier', status: 'approved',
      version: 1, applicationRevision: 1, submittedAt: PG_AT, decidedAt: PG_AT, createdAt: PG_AT, updatedAt: PG_AT,
    });
    // Mix of states at EVENING_AT (20:00 Manila):
    // 0..14: open (LATE_HOURS)
    // 15..29: closed_hours (DAYTIME_HOURS)
    // 30..32: manual close (on_hold)
    // 33..34: missed jobs pause (on_hold)
    // 35..36: payment overdue (on_hold)
    // 37..39: express off
    const isOpen = i < 15;
    const isManualClosed = i >= 30 && i < 33;
    const isMissed = i >= 33 && i < 35;
    const isOverdue = i >= 35 && i < 37;
    const isExpressOff = i >= 37;
    store.supplierProfiles.push({
      ...structuredClone(template),
      userId: id,
      shopName: `Shop ${id}`,
      shop: { lat, lng, label: 'Pickup counter' },
      isClosed: isManualClosed,
      expressEnabled: !isExpressOff,
      schedule: structuredClone(isOpen ? LATE_HOURS : DAYTIME_HOURS),
      availability: isMissed ? { missedJobPause: { active: true, since: OPEN_AT } } : {},
    });
    if (isOverdue) {
      (store.shopMoneyEvents ||= []).push({
        id: `sme_${id}`, key: `pay_request:${id}`, supplierId: id, kind: 'pay_request',
        at: '2026-09-18T00:00:00.000Z',
        data: { amountMinor: 4000, deadlineAt: '2026-09-20T00:00:00.000Z' },
      });
    }
    const serviceId = `service_${id}_doc`, itemId = `item_${id}_doc`, photoId = `photo_${id}_doc`;
    store.supplierServices.push({
      id: serviceId, supplierId: id, categoryCode: 'document_publication', state: 'live',
      pricingBasis: 'per_unit', referenceRateMinor: 1000, standardTurnaroundHours: 1, turnaroundHours: 1,
      version: 1, createdAt: PG_AT, updatedAt: PG_AT,
    });
    store.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: 'pdf' });
    store.files.push({
      fileId: photoId, ownerId: id, purpose: 'catalog_item_photo', state: 'ready',
      objectKey: `public/${id}.jpg`, declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg',
      originalFilename: `${id}.jpg`, size: 128, createdAt: PG_AT, references: [],
    });
    store.catalogItems.push({
      id: itemId, supplierId: id, supplierServiceId: serviceId, subcategoryCode: 'document_printing',
      name: 'Documents', description: 'Express documents', basePriceMinor: 200 + (i % 5) * 100,
      pricingUnit: 'per_page', turnaroundMode: 'inherit', fileFormatMode: 'inherit',
      active: true, sortOrder: 0, version: 1, express: !isExpressOff,
      printLayouts: ['fit_to_paper'],
      expressPricing: { a4: { bw: 200 + (i % 5) * 100, light: 400, full: 600 } },
      createdAt: PG_AT, updatedAt: PG_AT,
    });
    store.catalogItemPhotos.push({ catalogItemId: itemId, fileId: photoId, sortOrder: 0, createdAt: PG_AT });
  }
  store.files.push({
    fileId: 'file_doc', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/doc.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'doc.pdf', size: 1024, detected: { pageCount: 5 },
    artworkCheck: { status: 'passed', checkedAt: PG_AT }, createdAt: PG_AT, references: [],
  });
  return store;
}

test('PostgreSQL parity, switch toggle via PATCH /settings, and 40-shop map size and latency before/after', { skip }, async t => {
  const db = createDatabase({ DATABASE_URL });
  await resetDatabase(db, PG_RESET);
  const store = seedMarketStore(40);
  await db.transaction(() => saveStore(db, store));

  const scoped = await parityApiForTest(t, false, Date.parse(EVENING_AT), { stableFixture: true, rejectFullLoad: true });
  const full = await parityApiForTest(t, true, Date.parse(EVENING_AT), { stableFixture: true });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await resetDatabase(db, PG_RESET); } finally { await db.close(); } });

  const payload = {
    location: LOCATION,
    fulfillmentMode: 'pickup',
    acceptFirst: true,
    includeUnavailable: true,
    files: [{ fileId: 'file_doc', copies: 2, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }],
  };

  // 1. Switch OFF (default): parity + measure baseline
  const offBaseline = await full('client', 'POST', '/express/shops', payload);
  const offScoped = await scoped('client', 'POST', '/express/shops', payload);
  assert.equal(offScoped.status, 200, JSON.stringify(offScoped.body));
  assert.deepEqual(offScoped.body, offBaseline.body);
  assert.equal(offScoped.body.shops.filter(s => s.unavailableReason === 'closed_now').length, 22); // 15 hours + 7 holds
  assert.equal(offScoped.body.shops.some(s => s.closedPrice), false);

  const measure = async (fn, rounds = 10) => {
    // Warm up once
    const sample = await fn();
    const bytes = Buffer.byteLength(JSON.stringify(sample.body), 'utf8');
    const times = [];
    for (let r = 0; r < rounds; r++) {
      const start = performance.now();
      const res = await fn();
      assert.equal(res.status, 200);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const medianMs = times[Math.floor(times.length / 2)];
    const avgMs = times.reduce((a, b) => a + b, 0) / times.length;
    return { bytes, medianMs, avgMs, maxMs: times.at(-1) };
  };

  const beforeMap = await measure(() => scoped('client', 'POST', '/express/shops', payload));
  const beforeDir = await measure(() => scoped('client', 'GET', '/express/shops/locations?productType=documents&paper=a4'));

  // 2. Super Admin enables closedShopPrice via PATCH /settings
  const current = await full('admin', 'GET', '/settings');
  assert.deepEqual(current.body.settings.closedShopPrice, { enabled: false });
  const flipped = await full('admin', 'PATCH', '/settings', {
    expectedVersion: current.body.version,
    reason: 'Enable closed shop pricing',
    closedShopPrice: { enabled: true },
  });
  assert.equal(flipped.status, 200, JSON.stringify(flipped.body));
  assert.deepEqual(flipped.body.settings.closedShopPrice, { enabled: true });

  // 3. Switch ON: parity between scoped loadExpressReadStore (rejectFullLoad: true) and full loadStore
  const onBaseline = await full('client', 'POST', '/express/shops', payload);
  const onScoped = await scoped('client', 'POST', '/express/shops', payload);
  assert.equal(onScoped.status, 200, JSON.stringify(onScoped.body));
  assert.deepEqual(onScoped.body, onBaseline.body, 'scoped Express read must match full loadStore with closedShopPrice on');

  const closedHoursShops = onScoped.body.shops.filter(s => s.unavailableReason === 'closed_hours');
  const onHoldShops = onScoped.body.shops.filter(s => s.unavailableReason === 'on_hold');
  const expressOffShops = onScoped.body.shops.filter(s => s.unavailableReason === 'express_off');
  assert.equal(closedHoursShops.length, 15);
  assert.equal(onHoldShops.length, 7); // 3 manual + 2 missed + 2 overdue
  assert.equal(expressOffShops.length, 3);
  assert.equal(onScoped.body.shops.some(s => s.unavailableReason === 'closed_now'), false);
  for (const s of closedHoursShops) {
    assert.equal(s.closedPrice, true);
    assert.equal(s.selectable, false);
    assert.equal(s.expressAvailable, false);
    assert.ok(s.catalogItemIds.length > 0);
    assert.ok(Number.isSafeInteger(s.price?.totalMinor));
    assert.equal(s.nextOpeningAt, '2026-09-24T00:00:00.000Z');
    assert.equal(s.hours.nextOpeningAt, '2026-09-24T00:00:00.000Z');
  }
  for (const s of onHoldShops) {
    assert.equal(Object.hasOwn(s, 'closedPrice'), false);
    assert.equal(Object.hasOwn(s, 'price'), false);
    assert.equal(Object.hasOwn(s, 'nextOpeningAt'), false);
    assert.equal(Object.hasOwn(s, 'hours'), false);
    assert.deepEqual(s.catalogItemIds, []);
  }

  // Directory parity too
  const dirBaseline = await full('client', 'GET', '/express/shops/locations?productType=documents&paper=a4');
  const dirScoped = await scoped('client', 'GET', '/express/shops/locations?productType=documents&paper=a4');
  assert.equal(dirScoped.status, 200);
  assert.deepEqual(dirScoped.body, dirBaseline.body);
  assert.equal(dirScoped.body.shops.filter(s => s.availability === 'closed_hours').length, 15);
  assert.equal(dirScoped.body.shops.filter(s => s.availability === 'on_hold').length, 7);

  const afterMap = await measure(() => scoped('client', 'POST', '/express/shops', payload));
  const afterDir = await measure(() => scoped('client', 'GET', '/express/shops/locations?productType=documents&paper=a4'));

  // Budget guard: 40-shop map with 15 closed_hours priced stays well under 1 s
  assert.ok(afterMap.medianMs < 1000, `median map latency too high: ${afterMap.medianMs.toFixed(1)} ms`);
  t.diagnostic(`POST /express/shops (40 shops, 15 open, 15 closed_hours, 7 on_hold, 3 express_off): `
    + `OFF=${beforeMap.bytes} B (${beforeMap.medianMs.toFixed(1)} ms median, ${beforeMap.avgMs.toFixed(1)} ms avg) -> `
    + `ON=${afterMap.bytes} B (${afterMap.medianMs.toFixed(1)} ms median, ${afterMap.avgMs.toFixed(1)} ms avg)`);
  t.diagnostic(`GET /express/shops/locations: `
    + `OFF=${beforeDir.bytes} B (${beforeDir.medianMs.toFixed(1)} ms median) -> `
    + `ON=${afterDir.bytes} B (${afterDir.medianMs.toFixed(1)} ms median)`);
});

test('Knock acceptance charges the exact totalMinor shown on the closed_hours map card', { skip }, async t => {
  const db = createDatabase({ DATABASE_URL });
  await resetDatabase(db, PG_RESET);
  const store = seedMarketStore(20);
  store.settings.closedShopPrice = { enabled: true };
  store.settings.knock = { enabled: true };
  store.deviceTokens = [{ id: 'dev_16', userId: 'shop_16', token: 'tok_16', platform: 'android',
    appRole: 'supplier', capabilities: ['express_knock'], createdAt: EVENING_AT, updatedAt: EVENING_AT }];
  await db.transaction(() => saveStore(db, store));

  const api = await apiForTest(t, domainClockEnv(EVENING_AT));
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await resetDatabase(db, PG_RESET); } finally { await db.close(); } });
  const files = [{ fileId: 'file_doc', copies: 2, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }];
  const mapRes = await api('client', 'POST', '/express/shops', {
    location: LOCATION, fulfillmentMode: 'pickup', acceptFirst: true, includeUnavailable: true, files,
  });
  assert.equal(mapRes.status, 200);
  const closedCard = mapRes.body.shops.find(s => s.supplierId === 'shop_16');
  assert.equal(closedCard.unavailableReason, 'closed_hours');
  assert.equal(closedCard.closedPrice, true);

  // Create a normal Express draft on an open shop (as client holds before knocking)
  const draftRes = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_01', location: LOCATION, fulfillmentMode: 'pickup', acceptFirst: true, files,
  });
  assert.equal(draftRes.status, 201, JSON.stringify(draftRes.body));

  // Client knocks on closed shop_16
  const knockRes = await api('client', 'POST', '/express/knocks', {
    cartId: draftRes.body.cartId, supplierId: 'shop_16',
  });
  assert.equal(knockRes.status, 201, JSON.stringify(knockRes.body));

  // Shop accepts the knock -> creates the Express order at the exact shown totalMinor
  const acceptRes = await api('shop_16', 'POST', `/me/knocks/${knockRes.body.knock.id}/accept`, {});
  assert.equal(acceptRes.status, 201, JSON.stringify(acceptRes.body));
  assert.equal(acceptRes.body.order.totalMinor, closedCard.price.totalMinor);
  assert.equal(acceptRes.body.order.totalMinor, closedCard.quote.totalMinor);
});
