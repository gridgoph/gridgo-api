// Knock, shop side and Yes -> 60-second accept (api#583, pieces S3 & S4).
// Every instant is fixed: module calls take `at` and HTTP servers run under
// domainClockEnv, so no test depends on the wall clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadKnockStore, loadKnockAcceptStore, loadPushDeliveryStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, id, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { pushMessageFor, fcmRequestBody } from '../src/push.js';
import { apnsPayload } from '../src/apns.js';
import { createOutboxWorker } from '../src/push-outbox.js';
import { sweepAcceptFirst } from '../src/express-accept-first.js';
import { shopJobPerformance } from '../src/shop-job-policy.js';
import { expressOfferOutcomes } from '../src/express-checkout-rules.js';
import { ensureExpressPreview } from '../src/express-print.js';
import { createKnock, expireKnocks } from '../src/express-knocks.js';
import { syncSupplierPerformance } from '../src/supplier-performance.js';
import { assessProductionLapses } from '../src/production-penalties.js';

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
// Manila is UTC+8. The fixture's AT is Monday 5 October 2026, 08:00 Manila.
const manila = (day, time) => new Date(`2026-10-${String(day).padStart(2, '0')}T${time}:00+08:00`).toISOString();
const MON_19 = manila(5, '19:00');
const SUN_10 = manila(11, '10:00');
const SHOP = { lat: 7.06, lng: 125.6 };
const north = meters => ({ lat: SHOP.lat + meters / 111195, lng: SHOP.lng });
// Open shop: 06:00-22:00 every day; closed shops: 08:00-17:00 Mon-Sat (closed Sun and evenings).
const LATE_HOURS = { utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 360, closesMinute: 1320 })) };
const DAY_HOURS = { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 480, closesMinute: 1020 })) };

async function setup(t, {
  enabled = true,
  mutate = () => {},
  http = false,
  clock = MON_19,
  replacementRateMinor = 300,
  extraEnv = {},
} = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture({ additionalSuppliers: ['k2', 'k3', 'k4', 'k5'] });
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  store.settings.knock = { enabled };
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) {
    Object.assign(item, {
      subcategoryCode: 'document_printing',
      express: true,
      pricingUnit: 'per_page',
      printLayouts: ['fit_to_paper'],
      basePriceMinor: item.supplierId === 'replacement' ? replacementRateMinor : 300,
      turnaroundMode: 'override',
      turnaroundMinutes: 5,
      turnaroundHours: 5 / 60,
    });
  }
  // Add a plans Express listing on open shop `supplier` and closed shop `replacement` for multi-product tests.
  for (const shopId of ['supplier', 'replacement']) {
    const svcId = `svc_plans_${shopId}`;
    const itemId = `item_plans_${shopId}`;
    store.supplierServices.push({
      id: svcId, supplierId: shopId, categoryCode: 'specialized_prototyping', state: 'live',
      referenceRateMinor: 4500, turnaroundHours: 1, turnaroundMinutes: 15, pricingBasis: 'per_unit',
      standardTurnaroundHours: 1, rushEnabled: false, version: 1, createdAt: AT, updatedAt: AT,
    });
    store.supplierServiceFileFormats.push({ supplierServiceId: svcId, formatCode: 'pdf' });
    store.files.push({
      fileId: `photo_plans_${shopId}`, ownerId: shopId, purpose: 'catalog_item_photo', state: 'ready',
      objectKey: `private/${shopId}_plans`, originalFilename: 'plans.png', declaredContentType: 'image/png',
      detectedContentType: 'image/png', size: 100, createdAt: AT, references: [],
    });
    store.catalogItemPhotos.push({ catalogItemId: itemId, fileId: `photo_plans_${shopId}`, sortOrder: 0, createdAt: AT });
    store.catalogItems.push({
      id: itemId, supplierId: shopId, supplierServiceId: svcId,
      reviewStatus: 'approved', subcategoryCode: 'blueprint_cad_plotting', name: 'Plans Express',
      description: 'Wide-format plans', basePriceMinor: 4500, pricingUnit: 'per_page',
      printLayouts: ['actual_size_centered'], express: true, active: true, fileFormatMode: 'inherit',
      turnaroundMode: 'override', turnaroundMinutes: 15, turnaroundHours: 0.25,
      expressPricing: { plans: { whiteprint: { a1: { bw: 4500, colour: 6000 } } } },
      sortOrder: 2, version: 1, createdAt: AT, updatedAt: AT,
    });
  }
  store.supplierProfiles.forEach((profile, n) => {
    profile.shopName = profile.userId === 'replacement' ? 'Dara Blueprint' : `Shop ${profile.userId}`;
    profile.schedule = structuredClone(profile.userId === 'supplier' ? LATE_HOURS : DAY_HOURS);
    profile.availability = { nightJobs: 'off', printerDemandPings: true };
    if (profile.userId !== 'supplier') profile.shop = { ...north(300 + n * 100), label: `Counter ${profile.userId}` };
  });

  // Add shop team on `replacement`: active staff (alerts on), active manager (alerts on),
  // active staff (alerts off), pending staff, removed staff.
  const teamSpecs = [
    { id: 'staff_on', name: 'Staff On', role: 'staff', status: 'active', jobAlerts: true, manager: false },
    { id: 'manager_on', name: 'Manager On', role: 'staff', status: 'active', jobAlerts: true, manager: true },
    { id: 'staff_off', name: 'Staff Off', role: 'staff', status: 'active', jobAlerts: false, manager: false },
    { id: 'staff_pending', name: 'Staff Pending', role: 'staff', status: 'pending', jobAlerts: true, manager: false },
    { id: 'staff_removed', name: 'Staff Removed', role: 'staff', status: 'removed', jobAlerts: true, manager: false },
  ];
  store.shopMemberships ||= [];
  store.shopTeamMemberSettings ||= [];
  if (!store.shopMemberships.some(m => m.shopId === 'replacement' && m.userId === 'replacement')) {
    store.shopMemberships.push({ shopId: 'replacement', userId: 'replacement', role: 'owner', status: 'active', createdAt: AT, updatedAt: AT });
  }
  for (const member of teamSpecs) {
    store.users.push({
      id: member.id, clerkUserId: `clerk_${member.id}`, email: `${member.id}@example.test`,
      name: member.name, role: 'staff', accountStatus: 'active', version: 1, createdAt: AT,
    });
    store.shopMemberships.push({
      shopId: 'replacement', userId: member.id, role: member.role, status: member.status, createdAt: AT, updatedAt: AT,
    });
    store.shopTeamMemberSettings.push({
      shopId: 'replacement', userId: member.id, manager: member.manager, jobAlerts: member.jobAlerts, photoFileId: null, updatedAt: AT,
    });
  }
  // Ensure ops_admin exists alongside super_admin (`admin`) to check privileged admin notifications.
  if (!store.users.some(u => u.id === 'ops')) {
    store.users.push({ id: 'ops', clerkUserId: 'clerk_ops', email: 'ops@example.test', name: 'Operations', role: 'ops_admin', accountStatus: 'active', version: 1, createdAt: AT });
    store.userRoleMemberships.push({ userId: 'ops', role: 'ops_admin', createdAt: AT });
  }

  // Register device tokens for push/outbox verification.
  store.deviceTokens ||= [];
  for (const [userId, platform, appRole] of [
    ...['k2', 'k3', 'k4', 'k5'].map(shop => [shop, 'android', 'supplier']),
    ['replacement', 'android', 'supplier'],
    ['replacement', 'ios', 'supplier'],
    ['staff_on', 'android', 'supplier'],
    ['manager_on', 'ios', 'supplier'],
    ['staff_off', 'android', 'supplier'],
    ['staff_removed', 'android', 'supplier'],
    ['client', 'android', 'client'],
    ['other', 'ios', 'client'],
  ]) {
    store.deviceTokens.push({
      id: `dev_${userId}_${platform}`, userId, token: `tok_${userId}_${platform}`,
      platform, appRole, capabilities: appRole === 'supplier' ? ['express_knock'] : [], createdAt: AT, updatedAt: AT,
    });
  }

  store.users.find(u => u.id === 'client').name = 'Unique Client Person';
  store.users.find(u => u.id === 'client').phone = '+639179998888';
  for (const owner of ['client', 'other']) {
    store.files.push({
      fileId: `art_${owner}`, ownerId: owner, purpose: 'artwork', state: 'ready',
      objectKey: `${owner}/thesis.pdf`, declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
      originalFilename: 'thesis.pdf', size: 100, createdAt: AT, detected: { pageCount: 12 }, artworkCheck: { status: 'passed' }, references: [],
    });
    const planFile = {
      fileId: `plan_${owner}`, ownerId: owner, purpose: 'artwork', state: 'ready',
      objectKey: `${owner}/elevation.pdf`, declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
      originalFilename: 'elevation.pdf', size: 100, createdAt: AT, detected: { pageCount: 3 }, artworkCheck: { status: 'passed' }, references: [],
    };
    store.files.push(planFile);
    const planSpec = { fileId: planFile.fileId, copies: 1, colour: 'bw', paper: 'a1', planType: 'whiteprint', sides: 'one', orientation: 'auto', layout: 'actual_size_centered', acceptedWarnings: [] };
    const { analysis } = ensureExpressPreview(store, planFile, planSpec, 'plans', AT);
    Object.assign(analysis, { status: 'failed', error: 'colour_print_resolution_limit' });
  }

  mutate(store);

  const makeDraft = async (owner, { productType = 'documents', at = clock } = {}) => {
    const body = productType === 'plans'
      ? {
          acceptFirst: true, supplierId: 'supplier', location: SHOP, fulfillmentMode: 'pickup', productType: 'plans',
          files: [{ fileId: `plan_${owner}`, copies: 1, colour: 'bw', paper: 'a1', planType: 'whiteprint', sides: 'one', orientation: 'auto', layout: 'actual_size_centered', acceptedWarnings: [] }],
        }
      : {
          acceptFirst: true, supplierId: 'supplier', location: SHOP, fulfillmentMode: 'pickup',
          files: [{ fileId: `art_${owner}`, copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }],
        };
    const res = await routeOrderMatch({
      req: { method: 'POST' }, url: new URL('http://test/express/drafts'), store,
      user: { id: owner, role: 'client' }, id, now: () => at, readBody: async () => body,
    });
    assert.ok(res.body?.cartId, JSON.stringify(res.body));
    return res.body;
  };
  const drafts = {
    client: await makeDraft('client'),
    other: await makeDraft('other'),
    otherPlans: await makeDraft('other', { productType: 'plans' }),
  };

  await db.transaction(() => saveStore(db, store));
  const users = Object.fromEntries(store.users.map(u => [u.id, u]));
  const api = http ? await apiForTest(t, {
    ...domainClockEnv(clock),
    GRIDGO_FCM_SERVICE_ACCOUNT_FILE: '',
    GRIDGO_WEB_PUSH_VAPID_PRIVATE_KEY: '',
    ...extraEnv,
  }) : null;
  const shopHeaders = { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'replacement' };
  return { db, store, drafts, users, api, shopHeaders };
}

test('HTTP switch off: all four shop knock routes answer 404 and store nothing', { skip }, async t => {
  const { api, shopHeaders } = await setup(t, { enabled: false, http: true });
  for (const [method, path] of [
    ['GET', '/me/knocks'],
    ['GET', '/me/knocks/knk_missing'],
    ['POST', '/me/knocks/knk_missing/decline'],
    ['POST', '/me/knocks/knk_missing/accept'],
  ]) {
    const res = await api('replacement', method, path, method === 'POST' ? {} : undefined, shopHeaders);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.deepEqual(res.body, { error: 'not_found' });
  }
});

test('S3: recipients (Q1 B), grouping/collapse key, privacy/payload allowlist, and staff price visibility', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true, replacementRateMinor: 500 });

  // First knock: 12 pages A4 B&W pickup, closed shop list price = 12 * 500 = 6000 minor.
  const k1 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(k1.status, 201, JSON.stringify(k1.body));
  const knock1Id = k1.body.knock.id;

  const firstNotes = (await db.query(
    `SELECT id, user_id, type, created_at, data FROM notifications WHERE type IN ('express_knock','ops_express_knock') ORDER BY position`,
  )).rows;
  const shopNotes1 = firstNotes.filter(r => r.type === 'express_knock');
  const opsNotes1 = firstNotes.filter(r => r.type === 'ops_express_knock');
  // Owner + active staff/manager with job alerts on receive it; muted/pending/removed do NOT.
  assert.deepEqual(shopNotes1.map(r => r.user_id).sort(), ['manager_on', 'replacement', 'staff_on']);
  assert.deepEqual(opsNotes1.map(r => r.user_id).sort(), ['admin', 'ops']);
  assert.equal(JSON.stringify(opsNotes1).includes('client@'), false);
  assert.equal(JSON.stringify(opsNotes1).includes('thesis'), false);

  // Verify single-knock push payload: allowlisted data, Q7 "now", collapse key, category buttons.
  const ownerRow = shopNotes1.find(r => r.user_id === 'replacement');
  const ownerNotif = { id: ownerRow.id, userId: ownerRow.user_id, type: ownerRow.type, at: new Date(ownerRow.created_at).toISOString(), ...ownerRow.data };
  const msg1 = pushMessageFor(ownerNotif, {}, { at: MON_19 });
  assert.equal(msg1.title, 'A client is knocking: can you take this job?');
  assert.match(msg1.body, /12 pages A4 B&W · pick up now · \d+ m away\. You're closed, so only you got this\./);
  assert.equal(msg1.collapseKey, 'express-knock-replacement');
  assert.equal(msg1.category, 'gridgo_express_knock');
  assert.deepEqual(msg1.data, { notificationId: ownerRow.id, type: 'express_knock', at: ownerNotif.at });
  for (const forbidden of ['Unique Client Person', 'client@', '+639179998888', 'thesis', '6000', '7.06', '125.6', knock1Id]) {
    assert.equal(JSON.stringify(msg1.data).includes(forbidden), false, `push data must not leak ${forbidden}`);
    assert.equal(msg1.title.includes(forbidden), false, `push title must not leak ${forbidden}`);
    assert.equal(msg1.body.includes(forbidden), false, `push body must not leak ${forbidden}`);
  }
  const fcmAndroid1 = fcmRequestBody(msg1, 'tok_replacement_android', { platform: 'android' });
  assert.equal(fcmAndroid1.message.android.collapse_key, 'express-knock-replacement');
  assert.equal(fcmAndroid1.message.data.categoryId, 'gridgo_express_knock');
  assert.equal(fcmAndroid1.message.data.channelId, 'gridgo_express');
  assert.equal(fcmAndroid1.message.data.tag, 'express-knock-replacement');
  assert.deepEqual(JSON.parse(fcmAndroid1.message.data.body), msg1.data);
  const fcmIos1 = fcmRequestBody(msg1, 'tok_replacement_ios', { platform: 'ios' });
  assert.equal(fcmIos1.message.apns.headers['apns-collapse-id'], 'express-knock-replacement');
  assert.equal(fcmIos1.message.apns.payload.aps.category, 'gridgo_express_knock');
  const nativeApns1 = apnsPayload(msg1);
  assert.equal(nativeApns1.aps.category, 'gridgo_express_knock');
  assert.deepEqual(Object.keys(nativeApns1).sort(), ['aps', 'at', 'notificationId', 'type']);

  // Both owner AND staff see `needed: 'now'` and `listPriceMinor: 6000` (CEO Q1 B & Q7), within 2 KB budget and zero client PII.
  for (const caller of ['replacement', 'staff_on', 'manager_on']) {
    const listRes = await api(caller, 'GET', '/me/knocks', undefined, shopHeaders);
    assert.equal(listRes.status, 200, caller);
    assert.equal(listRes.body.count, 1);
    assert.equal(listRes.body.knocks.length, 1);
    assert.equal(listRes.body.knocks[0].needed, 'now');
    assert.equal(listRes.body.knocks[0].listPriceMinor, 6000);
    assert.ok(Buffer.byteLength(JSON.stringify(listRes.body), 'utf8') <= 2048);

    const detailRes = await api(caller, 'GET', `/me/knocks/${knock1Id}`, undefined, shopHeaders);
    assert.equal(detailRes.status, 200, caller);
    assert.equal(detailRes.body.knock.id, knock1Id);
    assert.equal(detailRes.body.knock.needed, 'now');
    assert.equal(detailRes.body.knock.listPriceMinor, 6000);
    assert.ok(Buffer.byteLength(JSON.stringify(detailRes.body), 'utf8') <= 2048);
    const serialized = JSON.stringify(detailRes.body);
    for (const secret of ['Unique Client Person', 'client@', '+639179998888', 'thesis', 'art_client', '7.06', '125.6']) {
      assert.equal(serialized.includes(secret), false, `${caller} response must not contain ${secret}`);
    }
  }

  // Unauthorized roles & other shops are rejected cleanly.
  assert.equal((await api('client', 'GET', '/me/knocks')).status, 403);
  assert.equal((await api('staff_pending', 'GET', '/me/knocks', undefined, shopHeaders)).status, 403);
  assert.equal((await api('staff_removed', 'GET', '/me/knocks', undefined, shopHeaders)).status, 403);
  assert.equal((await api('k2', 'GET', `/me/knocks/${knock1Id}`, undefined, { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'k2' })).status, 404);
  assert.equal((await api('replacement', 'POST', '/me/knocks', {}, shopHeaders)).status, 405);
  assert.equal((await api('replacement', 'GET', `/me/knocks/${knock1Id}/accept`, undefined, shopHeaders)).status, 405);

  // Second knock while first is waiting: grouped counted copy, same collapse key, NO action category.
  const k2 = await api('other', 'POST', '/express/knocks', { cartId: drafts.otherPlans.cartId, supplierId: 'replacement' });
  assert.equal(k2.status, 201, JSON.stringify(k2.body));
  const groupedRow = (await db.query(
    `SELECT id, user_id, type, created_at, data FROM notifications WHERE type='express_knock' AND user_id='replacement' ORDER BY position DESC LIMIT 1`,
  )).rows[0];
  const groupedNotif = { id: groupedRow.id, userId: groupedRow.user_id, type: groupedRow.type, at: new Date(groupedRow.created_at).toISOString(), ...groupedRow.data };
  const msg2 = pushMessageFor(groupedNotif, {}, { at: MON_19 });
  assert.equal(msg2.title, '2 clients are knocking');
  assert.equal(msg2.body, 'Plans and documents, all pick up. Open GRIDGO to see each job.');
  assert.equal(msg2.collapseKey, 'express-knock-replacement');
  assert.equal(msg2.category, undefined);
  const fcmAndroid2 = fcmRequestBody(msg2, 'tok_replacement_android', { platform: 'android' });
  assert.equal(fcmAndroid2.message.android.collapse_key, 'express-knock-replacement');
  assert.equal(fcmAndroid2.message.data.tag, 'express-knock-replacement');
  assert.equal(fcmAndroid2.message.data.categoryId, undefined);
  assert.equal(apnsPayload(msg2).aps.category, undefined);

  const listTwo = await api('replacement', 'GET', '/me/knocks', undefined, shopHeaders);
  assert.equal(listTwo.status, 200);
  assert.equal(listTwo.body.count, 2);
  assert.equal(listTwo.body.knocks.length, 2);
});

test('delayed knock delivery sends only the current group per shop and destination, including retries', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true,
    extraEnv: { VAPID_SUBJECT: 'mailto:incomplete@example.invalid' } });
  await db.query(`INSERT INTO web_push_subscriptions (id, endpoint, p256dh, auth, user_id)
    VALUES ('web_owner', 'https://push.example.invalid/1', 'key', 'auth', 'replacement')`);
  const send = (user, draft, supplierId = 'replacement') =>
    api(user, 'POST', '/express/knocks', { cartId: draft.cartId, supplierId });
  const first = await send('client', drafts.client);
  assert.equal(first.status, 201);
  assert.equal((await send('client', drafts.client, 'k2')).status, 201);
  assert.equal((await send('other', drafts.otherPlans)).status, 201);

  const sent = [];
  const delivery = { configured: true, async send(message, [device]) {
    if (message.data.type === 'express_knock') sent.push({ message, id: device.id });
    return [{ ok: true }];
  } };
  const drain = createOutboxWorker({ database: db, loadStore: loadPushDeliveryStore, delivery,
    webDelivery: delivery, clock: () => Date.parse(MON_19) });
  await drain();
  const group = sent.filter(s => s.message.collapseKey === 'express-knock-replacement');
  assert.deepEqual(group.map(s => s.id).sort(), [
    'dev_manager_on_ios', 'dev_replacement_android', 'dev_replacement_ios', 'dev_staff_on_android', 'web_owner',
  ]);
  assert.ok(group.every(s => s.message.title === '2 clients are knocking' && !s.message.category));
  assert.equal(sent.filter(s => s.message.collapseKey === 'express-knock-k2').length, 1);

  const retry = async count => {
    await db.query(`UPDATE notification_push_outbox o SET status='pending', next_attempt_at=now()
      FROM notifications n WHERE n.id=o.notification_id AND n.type='express_knock'
        AND n.data->>'shopId'='replacement' AND n.data->>'knockCount'=$1`, [String(count)]);
    sent.length = 0;
    await drain();
  };
  // The first alert retries alone in a later batch. Its knock is still
  // live, but the grouped alert has already replaced it on every device.
  await retry(1);
  assert.equal(sent.length, 0);

  // A retry after one client leaves must not repeat the old count, or
  // attach a single-job decline action to an inbox entry for a group.
  assert.equal((await api('replacement', 'POST', `/me/knocks/${first.body.knock.id}/decline`, {}, shopHeaders)).status, 200);
  await retry(2);
  assert.equal(sent.length, group.length);
  for (const { message } of sent) {
    assert.match(message.body, /3 sheets A1 Whiteprint/);
    assert.equal(message.category, undefined);
    assert.deepEqual(Object.keys(message.data).sort(), ['at', 'notificationId', 'type']);
  }
  await db.query(`INSERT INTO add_products_services (id, subcategory_code, version, data)
    VALUES ('ap_plans', 'blueprint_cad_plotting', 1, '{"status":"soon"}')`);
  await retry(2);
  assert.equal(sent.length, 0);
});

test('S3 delivery recheck: suppresses expired, answered, withdrawn, removed-member, muted-member and suspended-shop knocks', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true });

  const k1 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(k1.status, 201);
  const knockId = k1.body.knock.id;

  // Verify outbox rows were enqueued for owner (2 devices), staff_on (1), manager_on (1), and NONE for staff_off / staff_removed.
  const outboxBefore = (await db.query(
    `SELECT o.id, o.user_id, o.status, n.type FROM notification_push_outbox o JOIN notifications n ON n.id=o.notification_id WHERE n.type='express_knock'`,
  )).rows;
  assert.deepEqual([...new Set(outboxBefore.map(r => r.user_id))].sort(), ['manager_on', 'replacement', 'staff_on']);

  // Remove staff_on and mute manager_on AFTER enqueue, BEFORE outbox drain!
  await db.query(`UPDATE shop_memberships SET status='removed' WHERE shop_id='replacement' AND user_id='staff_on'`);
  await db.query(`UPDATE shop_team_member_settings SET job_alerts=false WHERE shop_id='replacement' AND user_id='manager_on'`);

  const delivered = [];
  const delivery = {
    configured: true,
    async send(message, devices) {
      delivered.push({ message, devices });
      return devices.map(d => ({ deviceId: d.id, ok: true, prune: false, code: 'ok' }));
    },
  };
  const drainAt = instant => createOutboxWorker({
    database: db,
    loadStore: loadPushDeliveryStore,
    delivery,
    clock: () => Date.parse(instant),
  })();

  // Drain while waiting: ONLY owner receives push; removed staff_on and muted manager_on are suppressed.
  await drainAt(MON_19);
  assert.deepEqual([...new Set(delivered.flatMap(d => d.devices.map(dev => dev.userId)))], ['replacement']);
  assert.equal(delivered.length, 2); // android + ios for owner
  const statuses1 = (await db.query(
    `SELECT o.user_id, o.status FROM notification_push_outbox o JOIN notifications n ON n.id=o.notification_id WHERE n.type='express_knock'`,
  )).rows;
  assert.equal(statuses1.find(r => r.user_id === 'staff_on').status, 'suppressed');
  assert.equal(statuses1.find(r => r.user_id === 'manager_on').status, 'suppressed');

  // Removed member also no longer sees the knock notification in their inbox.
  const removedInbox = await api('staff_on', 'GET', '/notifications?role=supplier', undefined, shopHeaders);
  assert.equal(removedInbox.status, 403); // removed membership cannot read supplier inbox

  // Reset owner outbox row to pending and test expiry suppression at expiresAt.
  delivered.length = 0;
  await db.query(`UPDATE notification_push_outbox SET status='pending', attempts=0, next_attempt_at=now() WHERE user_id='replacement'`);
  await drainAt(manila(5, '19:15'));
  assert.equal(delivered.length, 0);
  const expiredStatuses = (await db.query(
    `SELECT status FROM notification_push_outbox o JOIN notifications n ON n.id=o.notification_id WHERE n.type='express_knock' AND o.user_id='replacement'`,
  )).rows;
  assert.deepEqual(expiredStatuses.map(r => r.status), ['suppressed', 'suppressed']);

  // Test declined suppression before drain (while clock is still MON_19).
  await db.query(`UPDATE express_knocks SET status='declined', answered_at=$2, closed_at=$2 WHERE id=$1`, [knockId, MON_19]);
  await db.query(`UPDATE notification_push_outbox SET status='pending', attempts=0, next_attempt_at=now() WHERE user_id='replacement'`);
  await drainAt(MON_19);
  assert.equal(delivered.length, 0);

  // Test withdrawn suppression before drain.
  await db.query(`UPDATE express_knocks SET status='withdrawn', answered_at=NULL, closed_at=$2 WHERE id=$1`, [knockId, MON_19]);
  await db.query(`UPDATE notification_push_outbox SET status='pending', attempts=0, next_attempt_at=now() WHERE user_id='replacement'`);
  await drainAt(MON_19);
  assert.equal(delivered.length, 0);

  // Test suspended shop suppression even if knock is waiting.
  await db.query(`UPDATE express_knocks SET status='waiting', answered_at=NULL, closed_at=NULL WHERE id=$1`, [knockId]);
  await db.query(`UPDATE approval_cases SET status='suspended', suspension_reason='Test hold' WHERE user_id='replacement' AND kind='supplier'`);
  await db.query(`UPDATE notification_push_outbox SET status='pending', attempts=0, next_attempt_at=now() WHERE user_id='replacement'`);
  await drainAt(MON_19);
  assert.equal(delivered.length, 0);
});

test('S3 decline ("Not today"), withdrawn copy (Q8), and expiry copy (Q11)', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true });

  // Staff member declines a knock ("Not today").
  const k1 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(k1.status, 201);
  const declineRes = await api('staff_on', 'POST', `/me/knocks/${k1.body.knock.id}/decline`, {}, shopHeaders);
  assert.equal(declineRes.status, 200, JSON.stringify(declineRes.body));
  assert.equal(declineRes.body.knock.status, 'declined');
  assert.equal(declineRes.body.knock.answeredAt, MON_19);

  // Duplicate decline is refused; no orders were created; client received approved Q8 copy.
  const dupDecline = await api('replacement', 'POST', `/me/knocks/${k1.body.knock.id}/decline`, {}, shopHeaders);
  assert.equal(dupDecline.status, 409);
  assert.equal(dupDecline.body.error, 'knock_already_answered');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, 0);
  const clientDeclineNotes = (await db.query(
    `SELECT data->>'title' AS title, data->>'body' AS body, data->>'knockStatus' AS status FROM notifications WHERE user_id='client' AND type='express_knock_answer'`,
  )).rows;
  assert.deepEqual(clientDeclineNotes, [{ title: "Dara Blueprint can't take it today", body: '', status: 'declined' }]);

  // Second client knocks, then orders from the open shop -> knock withdrawn with Q8 copy.
  const k2 = await api('other', 'POST', '/express/knocks', { cartId: drafts.other.cartId, supplierId: 'replacement' });
  assert.equal(k2.status, 201);
  const checkout = await api('other', 'POST', `/me/carts/${drafts.other.cartId}/checkout`, { looksRight: true, expressConfirmation: drafts.other.confirmation });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));

  const withdrawnView = await api('replacement', 'GET', `/me/knocks/${k2.body.knock.id}`, undefined, shopHeaders);
  assert.equal(withdrawnView.status, 200);
  assert.equal(withdrawnView.body.knock.status, 'withdrawn');
  assert.equal(withdrawnView.body.knock.statusMessage, 'This client found another shop');

  const acceptWithdrawn = await api('replacement', 'POST', `/me/knocks/${k2.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(acceptWithdrawn.status, 409);
  assert.equal(acceptWithdrawn.body.error, 'knock_withdrawn');
  assert.equal(acceptWithdrawn.body.statusMessage, 'This client found another shop');

  const declineWithdrawn = await api('replacement', 'POST', `/me/knocks/${k2.body.knock.id}/decline`, {}, shopHeaders);
  assert.equal(declineWithdrawn.status, 409);
  assert.equal(declineWithdrawn.body.error, 'knock_withdrawn');

  // Unanswered knock expires at expiresAt -> Q11 client notice, zero missed jobs.
  const k3 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'k2' });
  assert.equal(k3.status, 201);
  const end = manila(5, '19:15');
  assert.equal(await db.transaction(() => expireKnocks(db, end)), 1);
  const expireNotes = (await db.query(
    `SELECT data->>'title' AS title, data->>'body' AS body, data->>'knockStatus' AS status FROM notifications WHERE user_id='client' AND type='express_knock_answer' AND data->>'knockId'=$1`,
    [k3.body.knock.id],
  )).rows;
  assert.deepEqual(expireNotes, [{
    title: "Shop k2 didn't answer in time",
    body: 'Try another shop or order the regular way. Nothing was charged.',
    status: 'expired',
  }]);
  const storeAfter = await loadStore(db);
  const perf = shopJobPerformance(storeAfter, 'k2', end);
  assert.equal(perf.consecutiveMisses, 0);
  assert.equal(perf.missedToday.length, 0);
  assert.equal(perf.paused, false);
});

test('Knock accept preserves a prior late finish and production lapse at another shop', { skip }, async t => {
  // Keep the finish after the database performance launch, at 18:00 Manila.
  const clock = '2099-10-05T11:00:00.000Z';
  const { api, db, drafts, shopHeaders } = await setup(t, {
    http: true, clock, replacementRateMinor: 500,
    mutate(store) {
      const { orders, orderJobs, orderLineItems, orderLineItemOptions } = fixture();
      Object.assign(store, { orders, orderJobs, orderLineItems, orderLineItemOptions });
      Object.assign(orders[0], {
        readyBy: '2099-10-05T08:00:00.000Z', readyAt: '2099-10-05T10:00:00.000Z',
        state: 'ready_for_dispatch', shopClock: { version: 1, supplierId: 'supplier', schedule: LATE_HOURS },
      });
      store.supplierPerformanceLaunchedAt = AT;
      syncSupplierPerformance(store, { at: clock, id });
      assessProductionLapses(store, { at: clock, createId: id });
    },
  });
  const cartId = drafts.client.cartId;
  const sent = await api('client', 'POST', '/express/knocks', { cartId, supplierId: 'replacement' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  await db.query(`UPDATE supplier_catalog_items SET base_price_minor = 900 WHERE supplier_id = 'replacement' AND subcategory_code = 'document_printing'`);
  const before = await loadStore(db);
  assert.deepEqual(before.supplierPerformanceEvents.map(event => event.kind), ['late_finish']);
  assert.equal(before.productionLapses.length, 1);

  const accepted = await api('staff_on', 'POST', `/me/knocks/${sent.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const after = await loadStore(db);
  assert.equal(after.orders.length, 2);
  const order = after.orders.find(row => row.id === accepted.body.orderId);
  assert.equal(order.supplierId, 'replacement');
  assert.equal(order.supplierSubtotalMinor, 6000);
  assert.deepEqual(after.supplierPerformanceEvents, before.supplierPerformanceEvents);
  assert.deepEqual(after.productionLapses, before.productionLapses);
  const scoped = await db.transaction(() => loadKnockAcceptStore(db, {
    clientId: 'client', cartId, supplierId: 'replacement', callerUserId: 'staff_on', at: clock,
  }));
  assert.deepEqual(scoped.productionLapses, before.productionLapses);
});

test('S4 accept: creates one-shop order at list price snapshot, ready from now, stays closed to other clients, and normal 60s accept works', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true, replacementRateMinor: 500 });

  // Client knocks on `replacement` (list price = 12 * 500 = 6000) AND on `k2`.
  const k1 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  const k2 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'k2' });
  assert.equal(k1.status, 201);
  assert.equal(k2.status, 201);

  // A timed-out client may try to clean up its draft after the knock committed.
  const discard = await api('client', 'DELETE', `/express/drafts/${drafts.client.cartId}`);
  assert.equal(discard.status, 409);
  assert.equal(discard.body.error, 'draft_has_waiting_knock');

  // Shop raises its catalog rate AFTER the knock from 500 to 900 minor/page:
  // the order MUST still lock the knock's 6000 list_price_minor snapshot.
  await db.query(`UPDATE supplier_catalog_items SET base_price_minor = 900 WHERE supplier_id = 'replacement' AND subcategory_code = 'document_printing'`);

  // Active staff accepts the knock ("Yes, I'll take it").
  const accepted = await api('staff_on', 'POST', `/me/knocks/${k1.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const orderId = accepted.body.orderId;
  assert.ok(orderId);
  assert.equal(accepted.body.knock.status, 'accepted');
  assert.equal(accepted.body.knock.orderId, orderId);
  assert.equal(accepted.body.order.id, orderId);
  assert.equal(accepted.body.order.state, 'supplier_assigned');
  assert.equal(accepted.body.order.expressOrder.fromKnock, true);
  assert.equal(accepted.body.order.shopAcceptance.status, 'pending');

  // Verify DB order facts: exact list_price_minor snapshot, single-shop routing, ready time counted from now (NOT tomorrow 08:00).
  const full = await loadStore(db);
  const order = full.orders.find(o => o.id === orderId);
  assert.ok(order);
  assert.equal(order.supplierId, 'replacement');
  assert.equal(order.supplierSubtotalMinor, 6000);
  assert.equal(order.expressOrder.routing.shopsPerRound, 1);
  assert.deepEqual(order.expressOrder.knock, { id: k1.body.knock.id, supplierId: 'replacement', sourceCartId: drafts.client.cartId });
  // F2: original Express draft is closed while the knock order is live so it cannot be sent to another shop.
  const origCart = full.carts.find(c => c.id === drafts.client.cartId);
  assert.equal(origCart.state, 'discarded');
  const doubleCheckout = await api('client', 'POST', `/me/carts/${drafts.client.cartId}/checkout`, { looksRight: true, expressConfirmation: drafts.client.confirmation });
  assert.equal(doubleCheckout.status, 409);
  assert.equal(doubleCheckout.body.error, 'cart_discarded');
  const doubleKnock = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'k3' });
  assert.equal(doubleKnock.status, 409);
  assert.equal(doubleKnock.body.error, 'cart_discarded');
  // MON_19 is 19:00 Manila; readyBy must be Monday evening (within 30 minutes), NOT Tuesday 08:00.
  assert.ok(Date.parse(order.readyBy) > Date.parse(MON_19));
  assert.ok(Date.parse(order.readyBy) < Date.parse(manila(5, '20:00')), `expected same-evening readyBy, got ${order.readyBy}`);

  // Client's other waiting knock on k2 was withdrawn in the same transaction.
  const k2Row = (await db.query(`SELECT status FROM express_knocks WHERE id=$1`, [k2.body.knock.id])).rows[0];
  assert.equal(k2Row.status, 'withdrawn');

  // Client received "<shop> can take it" with push NOT silenced (actor was staff_on, not client).
  const clientNotice = full.notifications.find(n => n.userId === 'client' && n.type === 'express_knock_answer' && n.knockId === k1.body.knock.id);
  assert.ok(clientNotice);
  assert.equal(clientNotice.title, 'Dara Blueprint can take it');
  assert.equal(clientNotice.orderId, orderId);
  assert.notEqual(clientNotice.push, false);
  const clientOutbox = (await db.query(
    `SELECT o.id FROM notification_push_outbox o WHERE o.notification_id=$1 AND o.user_id='client'`,
    [clientNotice.id],
  )).rows;
  assert.equal(clientOutbox.length, 1);

  // Closed shop STILL stays closed to every other client!
  const otherDraft = await api('other', 'POST', '/express/drafts', {
    acceptFirst: true, supplierId: 'replacement', location: SHOP, fulfillmentMode: 'pickup',
    files: [{ fileId: 'art_other', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }],
  });
  assert.equal(otherDraft.status, 409);
  assert.equal(otherDraft.body.error, 'express_shop_unavailable');

  // Client reads their knock back: sees accepted status and orderId.
  const clientRead = await api('client', 'GET', `/express/knocks/${k1.body.knock.id}`);
  assert.equal(clientRead.status, 200);
  assert.equal(clientRead.body.knock.status, 'accepted');
  assert.equal(clientRead.body.knock.orderId, orderId);

  // Normal 60-second Express accept succeeds while the shop stays closed!
  const expressAccept = await api('staff_on', 'POST', `/orders/${orderId}/express/accept`, {}, shopHeaders);
  assert.equal(expressAccept.status, 200, JSON.stringify(expressAccept.body));
  assert.equal(expressAccept.body.state, 'awaiting_initial_payment');
  const afterAccept = (await loadStore(db)).orders.find(o => o.id === orderId);
  assert.equal(afterAccept.shopAcceptance.status, 'accepted');
  assert.ok(afterAccept.expressOrder.payBy);
});

test('S4 accept keeps the design links the knock sent beside the file', { skip }, async t => {
  const { api, db, drafts, users, shopHeaders } = await setup(t, { http: true, replacementRateMinor: 500 });
  const links = [{ formatCode: 'canva_link', url: 'https://www.canva.com/design/DAGabc123/view', label: 'Cover' }];
  // The draft as POST /express/drafts stores it; the knock route checked the link before this create.
  await db.query('UPDATE client_cart_lines SET artwork_links=$1::jsonb WHERE cart_id=$2', [JSON.stringify(links), drafts.client.cartId]);
  const knock = await db.transaction(async () => createKnock(db, { client: users.client, at: MON_19, id,
    settings: (await db.query('SELECT settings FROM platform_settings WHERE singleton')).rows[0].settings,
    body: { cartId: drafts.client.cartId, supplierId: 'replacement' },
    loadStore: (cartId, supplierId) => loadKnockStore(db, 'client', { cartId, supplierId, at: MON_19 }) }));
  const accepted = await api('staff_on', 'POST', `/me/knocks/${knock.knock.id}/accept`, {}, shopHeaders);
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const full = await loadStore(db);
  const order = full.orders.find(o => o.id === accepted.body.orderId);
  assert.equal(order.supplierSubtotalMinor, 6000);
  assert.deepEqual(full.orderLineItems.filter(l => l.orderId === order.id).map(l => l.artworkLinks), [links]);
});

test('S4 concurrency & expiry: two staff accepting at once makes one order; accept after expiry is refused', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true });

  // Concurrent accept by two staff members -> strictly one order created.
  const k1 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(k1.status, 201);
  const [r1, r2] = await Promise.all([
    api('staff_on', 'POST', `/me/knocks/${k1.body.knock.id}/accept`, {}, shopHeaders),
    api('manager_on', 'POST', `/me/knocks/${k1.body.knock.id}/accept`, {}, shopHeaders),
  ]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409], JSON.stringify([r1.body, r2.body]));
  const winner = r1.status === 201 ? r1 : r2;
  const loser = r1.status === 409 ? r1 : r2;
  assert.equal(loser.body.error, 'knock_already_answered');
  assert.equal(loser.body.orderId, winner.body.orderId);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, 1);

  // Accept after expiry is refused and creates no order.
  const k2 = await api('other', 'POST', '/express/knocks', { cartId: drafts.other.cartId, supplierId: 'k2' });
  assert.equal(k2.status, 201);
  // Set created_at < expires_at <= server clock (MON_19) so the knock is expired.
  await db.query(`UPDATE express_knocks SET created_at = $2, expires_at = $3 WHERE id = $1`, [k2.body.knock.id, manila(5, '18:45'), MON_19]);
  const expiredAccept = await api('k2', 'POST', `/me/knocks/${k2.body.knock.id}/accept`, {}, { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'k2' });
  assert.equal(expiredAccept.status, 409);
  assert.equal(expiredAccept.body.error, 'knock_expired');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, 1);
});

test('S4 miss or decline during 60s window: no reroute, Q11/Q8 client copy, nothing charged, never counts as missed job or triggers pause', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, {
    http: true,
    mutate(store) {
      // Configure strict missed-job pause (limit = 1) so any counted miss would immediately pause the shop.
      store.settings.expressCheckout = {
        ...(store.settings.expressCheckout || {}),
        missedJobLimit: 1,
        missedJobPauseEnabled: true,
      };
    },
  });

  // 1) Shop accepts knock -> misses the 60-second Express accept window.
  const k1 = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(k1.status, 201);
  const acc1 = await api('replacement', 'POST', `/me/knocks/${k1.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(acc1.status, 201);
  const order1Id = acc1.body.orderId;

  // Sweep 61 seconds later: must close without rerouting to open shop `supplier`.
  const after61s = new Date(Date.parse(MON_19) + 61_000).toISOString();
  await db.transaction(async () => {
    const store = await loadStore(db);
    assert.equal(sweepAcceptFirst(store, { at: after61s, id }), true);
    await saveStore(db, store);
  });

  const storeAfterMiss = await loadStore(db);
  // Strictly ONE order exists — NO reroute order was created for the open shop `supplier`!
  assert.equal(storeAfterMiss.orders.length, 1);
  const missedOrder = storeAfterMiss.orders[0];
  assert.equal(missedOrder.id, order1Id);
  assert.equal(missedOrder.state, 'cancelled');
  assert.equal(missedOrder.expressOrder.reroute.status, 'closed');
  assert.equal(missedOrder.expressOrder.reroute.reason, 'knock_missed');
  assert.equal(missedOrder.expressOrder.repickRequired, true);
  assert.equal(missedOrder.payments.initial.status, 'not_submitted');

  // Client received Q11 copy ("<shop> didn't answer in time") and NO duplicate order_cancelled notice.
  const missNotes = storeAfterMiss.notifications.filter(n => n.userId === 'client' && n.orderId === order1Id);
  const missAnswer = missNotes.find(n => n.type === 'express_knock_answer' && n.knockStatus === 'missed');
  assert.ok(missAnswer, JSON.stringify(missNotes));
  assert.equal(missAnswer.title, "Dara Blueprint didn't answer in time");
  assert.equal(missAnswer.body, 'Try another shop or order the regular way. Nothing was charged.');
  assert.equal(missNotes.some(n => n.type === 'order_cancelled'), false);

  // CEO Q11: NEVER counts as a missed job and NEVER triggers missed-job pause (even with limit=1!).
  const perf = shopJobPerformance(storeAfterMiss, 'replacement', after61s);
  assert.equal(perf.consecutiveMisses, 0);
  assert.equal(perf.missedToday.length, 0);
  assert.equal(perf.paused, false);
  const profileAfterMiss = storeAfterMiss.supplierProfiles.find(p => p.userId === 'replacement');
  assert.notEqual(profileAfterMiss.availability?.missedJobPause?.active, true);
  assert.equal(expressOfferOutcomes(storeAfterMiss, 'replacement', after61s).filter(o => o.status === 'timed_out').length, 0);
  // F2: after a knock order is missed, the original Express draft reopens so "Try another shop" works.
  assert.equal(storeAfterMiss.carts.find(c => c.id === drafts.client.cartId).state, 'draft');
  const retryOpenShop = await api('client', 'POST', `/me/carts/${drafts.client.cartId}/checkout`, { looksRight: true, expressConfirmation: drafts.client.confirmation });
  assert.equal(retryOpenShop.status, 201, JSON.stringify(retryOpenShop.body));

  // 2) Second client knocks -> shop accepts knock -> declines during 60s window: no reroute, Q8 declined copy, draft reopens.
  const k2 = await api('other', 'POST', '/express/knocks', { cartId: drafts.other.cartId, supplierId: 'replacement' });
  assert.equal(k2.status, 201);
  const acc2 = await api('staff_on', 'POST', `/me/knocks/${k2.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(acc2.status, 201);
  const order2Id = acc2.body.orderId;

  const decl2 = await api('staff_on', 'POST', `/orders/${order2Id}/express/decline`, { reason: 'Machine jammed' }, shopHeaders);
  assert.equal(decl2.status, 200, JSON.stringify(decl2.body));
  const storeAfterDecline = await loadStore(db);
  // Still strictly 3 orders (missed knock + client's Try another shop + declined knock) — NO reroute!
  assert.equal(storeAfterDecline.orders.length, 3);
  const declinedOrder = storeAfterDecline.orders.find(o => o.id === order2Id);
  assert.equal(declinedOrder.state, 'cancelled');
  assert.equal(declinedOrder.expressOrder.reroute.reason, 'knock_declined');
  const declNotes = storeAfterDecline.notifications.filter(n => n.userId === 'other' && n.orderId === order2Id);
  const declAnswer = declNotes.find(n => n.type === 'express_knock_answer' && n.knockStatus === 'declined');
  assert.ok(declAnswer);
  assert.equal(declAnswer.title, "Dara Blueprint can't take it today");
  assert.equal(declNotes.some(n => n.type === 'order_cancelled'), false);
  // F2: original draft reopened on decline too -> client can immediately knock another closed shop.
  assert.equal(storeAfterDecline.carts.find(c => c.id === drafts.other.cartId).state, 'draft');
  const tryAnother = await api('other', 'POST', '/express/knocks', { cartId: drafts.other.cartId, supplierId: 'k2' });
  assert.equal(tryAnother.status, 201, JSON.stringify(tryAnother.body));
});

test('S4 Sunday closed day + plans knock + scoped loader never loads unrelated shops', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true, clock: SUN_10 });

  // Sunday 10:00 Manila: `replacement` is closed all Sunday; plans knock accepted -> ready time is Sunday (not Monday 08:00).
  const k1 = await api('other', 'POST', '/express/knocks', { cartId: drafts.otherPlans.cartId, supplierId: 'replacement' });
  assert.equal(k1.status, 201, JSON.stringify(k1.body));

  // Verify loadKnockAcceptStore stays strictly scoped (1 shop, 1 client — never all 6 shops in DB).
  const scoped = await db.transaction(() => loadKnockAcceptStore(db, {
    clientId: 'other',
    cartId: drafts.otherPlans.cartId,
    supplierId: 'replacement',
    callerUserId: 'staff_on',
    at: SUN_10,
  }));
  assert.deepEqual(scoped.supplierProfiles.map(p => p.userId), ['replacement']);
  assert.equal((await loadStore(db)).supplierProfiles.length, 6);

  const acc = await api('staff_on', 'POST', `/me/knocks/${k1.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(acc.status, 201, JSON.stringify(acc.body));
  const full = await loadStore(db);
  const order = full.orders.find(o => o.id === acc.body.orderId);
  assert.equal(order.supplierSubtotalMinor, 3 * 4500);
  // Ready time counted from Sunday 10:00 Manila, NOT Monday 08:00 opening.
  assert.ok(Date.parse(order.readyBy) > Date.parse(SUN_10));
  assert.ok(Date.parse(order.readyBy) < Date.parse(manila(11, '12:00')), `expected Sunday readyBy, got ${order.readyBy}`);
});

test('S3 grouping at 3 knocks with mixed fulfilment and delivery knock accept', { skip }, async t => {
  const MON_10 = manila(5, '10:00');
  const { api, db, drafts, shopHeaders } = await setup(t, {
    http: true,
    clock: MON_10,
    mutate(store) {
      // Closed shop opens at 13:00 on Mondays, so at 10:00 it is closed by its weekly hours while GRIDGO delivery is open.
      const rep = store.supplierProfiles.find(p => p.userId === 'replacement');
      rep.schedule = { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 780, closesMinute: 1020 })) };
      store.users.push({
        id: 'third', clerkUserId: 'clerk_third', email: 'third@example.invalid', name: 'Third Client',
        role: 'client', accountType: 'individual', accountStatus: 'active', version: 1, createdAt: AT,
      });
      store.userRoleMemberships.push({ userId: 'third', role: 'client', createdAt: AT });
      store.clientProfiles.push({ userId: 'third', clientKind: 'personal', updatedAt: AT });
      store.files.push({
        fileId: 'art_third', ownerId: 'third', purpose: 'artwork', state: 'ready',
        objectKey: 'third/brief.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
        originalFilename: 'brief.pdf', size: 100, createdAt: AT, detected: { pageCount: 40 }, artworkCheck: { status: 'passed' }, references: [],
      });
    },
  });

  // Create a delivery draft for `third`.
  const d3 = await api('third', 'POST', '/express/drafts', {
    acceptFirst: true, supplierId: 'supplier', location: SHOP, fulfillmentMode: 'delivery',
    dropoff: { lat: 7.065, lng: 125.605, label: 'Office Gate' },
    files: [{ fileId: 'art_third', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }],
  });
  assert.equal(d3.status, 201, JSON.stringify(d3.body));

  assert.equal((await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' })).status, 201);
  assert.equal((await api('other', 'POST', '/express/knocks', { cartId: drafts.otherPlans.cartId, supplierId: 'replacement' })).status, 201);
  const k3 = await api('third', 'POST', '/express/knocks', { cartId: d3.body.cartId, supplierId: 'replacement' });
  assert.equal(k3.status, 201, JSON.stringify(k3.body));

  const thirdRow = (await db.query(
    `SELECT id, user_id, type, created_at, data FROM notifications WHERE type='express_knock' AND user_id='replacement' ORDER BY position DESC LIMIT 1`,
  )).rows[0];
  const msg3 = pushMessageFor({ id: thirdRow.id, userId: thirdRow.user_id, type: thirdRow.type, at: new Date(thirdRow.created_at).toISOString(), ...thirdRow.data }, {}, { at: MON_10 });
  assert.equal(msg3.title, '3 clients are knocking');
  assert.equal(msg3.body, 'Plans and documents, pick up and delivery. Open GRIDGO to see each job.');
  assert.equal(msg3.collapseKey, 'express-knock-replacement');
  assert.equal(msg3.category, undefined);

  const listThree = await api('replacement', 'GET', '/me/knocks', undefined, shopHeaders);
  assert.equal(listThree.status, 200);
  assert.equal(listThree.body.count, 3);
  assert.equal(listThree.body.knocks.length, 3);

  // Accepting the delivery knock works at its exact list price snapshot (40 * 300 = 12000 minor) and delivery fulfillmentMode.
  const accDelivery = await api('replacement', 'POST', `/me/knocks/${k3.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(accDelivery.status, 201, JSON.stringify(accDelivery.body));
  const full = await loadStore(db);
  const deliveryOrder = full.orders.find(o => o.id === accDelivery.body.orderId);
  assert.equal(deliveryOrder.fulfillmentMode, 'delivery');
  assert.equal(deliveryOrder.supplierSubtotalMinor, 12000);
  assert.ok(Date.parse(deliveryOrder.readyBy) < Date.parse(manila(5, '13:00')), `expected before 13:00 opening, got ${deliveryOrder.readyBy}`);
});

test('F3 delivery minimum, F4 missing pricing_snapshot refusal, and F7 grouped inbox-only admin expiry alert', { skip }, async t => {
  const MON_10 = manila(5, '10:00');
  const { api, db, drafts, shopHeaders } = await setup(t, {
    http: true,
    clock: MON_10,
    mutate(store) {
      // Open shop charges 500 minor/page (10 pages = 5000 >= 5000 delivery minimum);
      // closed shop `replacement` charges 300 minor/page (10 pages = 3000 < 5000 minimum) and opens at 13:00.
      const supItem = store.catalogItems.find(i => i.supplierId === 'supplier' && i.subcategoryCode === 'document_printing');
      supItem.basePriceMinor = 500;
      const rep = store.supplierProfiles.find(p => p.userId === 'replacement');
      rep.schedule = { utcOffsetMinutes: 480, closures: [], week: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 780, closesMinute: 1020 })) };
      store.files.push({
        fileId: 'art_ten', ownerId: 'client', purpose: 'artwork', state: 'ready',
        objectKey: 'client/ten.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
        originalFilename: 'ten.pdf', size: 100, createdAt: AT, detected: { pageCount: 10 }, artworkCheck: { status: 'passed' }, references: [],
      });
      // Register admin device token to confirm expiry sweep does NOT enqueue pushes for admins (F7).
      store.deviceTokens.push({ id: 'dev_ops_android', userId: 'ops', token: 'tok_ops_android', platform: 'android', appRole: 'ops_admin', createdAt: AT, updatedAt: AT });
    },
  });

  // F3: delivery draft passes open shop's 5000 minimum, but closed shop's 3000 list price is below minimum -> refused at knock time!
  const deliveryDraft = await api('client', 'POST', '/express/drafts', {
    acceptFirst: true, supplierId: 'supplier', location: SHOP, fulfillmentMode: 'delivery',
    dropoff: { lat: 7.065, lng: 125.605, label: 'Office Gate' },
    files: [{ fileId: 'art_ten', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }],
  });
  assert.equal(deliveryDraft.status, 201, JSON.stringify(deliveryDraft.body));
  const belowMin = await api('client', 'POST', '/express/knocks', { cartId: deliveryDraft.body.cartId, supplierId: 'replacement' });
  assert.equal(belowMin.status, 409);
  assert.equal(belowMin.body.error, 'express_delivery_minimum_not_met');
  assert.equal(belowMin.body.message, 'Delivery needs the minimum printing subtotal. Switch to pickup for no minimum.');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM express_knocks')).rows[0].n, 0);

  // F4: knock row missing pricing_snapshot refuses accept with 409 knock_price_changed (no invented fallback rate).
  const kMissingSnap = await api('client', 'POST', '/express/knocks', { cartId: drafts.client.cartId, supplierId: 'replacement' });
  assert.equal(kMissingSnap.status, 201);
  await db.query(`UPDATE express_knocks SET pricing_snapshot = NULL WHERE id = $1`, [kMissingSnap.body.knock.id]);
  const refusedAccept = await api('replacement', 'POST', `/me/knocks/${kMissingSnap.body.knock.id}/accept`, {}, shopHeaders);
  assert.equal(refusedAccept.status, 409);
  assert.equal(refusedAccept.body.error, 'knock_price_changed');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, 0);

  // F7: expiring 2 knocks in one sweep writes at most ONE grouped inbox-only row per admin (push: false, 0 admin outbox rows).
  const kSecond = await api('other', 'POST', '/express/knocks', { cartId: drafts.other.cartId, supplierId: 'replacement' });
  assert.equal(kSecond.status, 201);
  const end = manila(5, '10:15');
  assert.equal(await db.transaction(() => expireKnocks(db, end)), 2);
  const adminExpired = (await db.query(
    `SELECT user_id, data->>'title' AS title, (data->>'knockCount')::int AS count, (data->>'push')::boolean AS push
     FROM notifications WHERE type='ops_express_knock_expired' ORDER BY user_id`,
  )).rows;
  assert.deepEqual(adminExpired, [
    { user_id: 'admin', title: '2 knocks expired without answer', count: 2, push: false },
    { user_id: 'ops', title: '2 knocks expired without answer', count: 2, push: false },
  ]);
  const adminOutbox = (await db.query(
    `SELECT o.id FROM notification_push_outbox o JOIN notifications n ON n.id=o.notification_id WHERE n.type='ops_express_knock_expired'`,
  )).rows;
  assert.equal(adminOutbox.length, 0);
});

test('an active opted-in staff device enables Knock and the owner keeps Web Push and panel access', { skip }, async t => {
  const { api, db, drafts, shopHeaders } = await setup(t, { http: true, mutate: store => {
    for (const device of store.deviceTokens) {
      if (!['staff_off', 'staff_removed', 'client'].includes(device.userId)) device.capabilities = [];
    }
  } });
  const supplierId = 'replacement';
  await db.query(`INSERT INTO web_push_subscriptions (id, endpoint, p256dh, auth, user_id)
    VALUES ('web_owner', 'https://push.example.invalid/owner', 'key', 'auth', $1)`, [supplierId]);
  const body = { cartId: drafts.client.cartId, supplierId };
  const card = async () => {
    const res = await api('client', 'POST', '/express/shops', { location: SHOP, fulfillmentMode: 'pickup',
      acceptFirst: true, includeUnavailable: true, files: [{ fileId: 'art_client', copies: 1, colour: 'bw',
        paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
    assert.equal(res.status, 200);
    return res.body.shops.find(shop => shop.supplierId === supplierId).knock;
  };
  assert.equal((await card()).reason, 'shop_app_outdated');
  assert.equal((await api('client', 'POST', '/express/knocks', body)).body.error, 'shop_app_outdated');
  await db.query("UPDATE device_tokens SET capabilities=ARRAY['express_knock'] WHERE user_id='staff_on'");
  assert.equal((await card()).canKnock, true);
  const sent = await api('client', 'POST', '/express/knocks', body);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal((await api('replacement', 'GET', '/me/knocks', undefined, shopHeaders)).body.count, 1);
  const targets = () => db.query(`SELECT device_id, web_subscription_id, o.status FROM notification_push_outbox o
    JOIN notifications n ON n.id=o.notification_id WHERE n.type='express_knock'`);
  const { rows } = await targets();
  assert.deepEqual(rows.map(r => r.device_id).filter(Boolean), ['dev_staff_on_android']);
  assert.deepEqual(rows.map(r => r.web_subscription_id).filter(Boolean), ['web_owner']);
  await db.query("UPDATE device_tokens SET capabilities='{}' WHERE user_id='staff_on'");
  assert.equal((await card()).reason, 'shop_app_outdated');
  const delivered = [];
  await createOutboxWorker({ database: db, loadStore: loadPushDeliveryStore, clock: () => Date.parse(MON_19),
    delivery: { configured: true, async send(message) { delivered.push(message); return []; } } })();
  assert.deepEqual(delivered, []);
  assert.equal((await targets()).rows.find(row => row.device_id === 'dev_staff_on_android').status, 'suppressed');
});

test('legacy document knocks freeze 999 pages on acceptance and refuse 1000 before notifying', { skip }, async t => {
  const { db, store, api, drafts, shopHeaders } = await setup(t, { http: true, mutate(s) {
    s.settings.designPreview = { enabled: true };
    // This knock fixture runs at 19:00, after the default QR review window.
    s.settings.expressCheckout = { ...s.settings.expressCheckout, manualQrReviewCloses: '23:59' };
    s.files.find(f => f.fileId === 'art_client').detected.pageCount = 999;
    s.files.find(f => f.fileId === 'art_other').detected.pageCount = 1000;
  } });
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true),('other',true)");
  assert.equal(store.cartLines.find(l => l.cartId === drafts.client.cartId).expressPrint.productType, undefined);
  const knock = actor => api(actor, 'POST', '/express/knocks', { cartId: drafts[actor].cartId, supplierId: 'replacement' });
  const refused = await knock('other');
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'big_order_request_required');
  assert.equal(refused.body.triggers[0].orderedQuantity, 1000);
  assert.equal((await db.query('SELECT id FROM express_knocks')).rowCount, 0);
  const sent = await knock('client');
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const accepted = await api('replacement', 'POST', '/me/knocks/' + sent.body.knock.id + '/accept', {}, shopHeaders);
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const { bigOrderDecision } = (await loadStore(db)).orders.find(o => o.id === accepted.body.orderId);
  assert.equal(bigOrderDecision.isBigOrder, false);
  assert.equal(bigOrderDecision.products[0].orderedQuantity, 999);
  assert.equal(accepted.body.order.bigOrderDecision, undefined);
});
