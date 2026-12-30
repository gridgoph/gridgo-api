import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { createSignupDocuments } from '../src/document-capabilities.js';
import { saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { fixture, AT, id } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;
const path = '/me/shop-setup';
const later = path + '/snooze';
const asOwner = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } };
const check = (response, expected = 200) => {
  assert.equal(response.status, expected, JSON.stringify(response.body));
  return response.body.setup;
};

async function setup(t, { legacy = false, approved = false, implicitRates = false, finishing = {} } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.designPreview = { enabled: true };
  store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  store.taxonomy = defaultTaxonomy();
  if (implicitRates) delete store.settings.expressRates;
  const documents = { papers: ['a4'], colours: ['bw', 'colour'], duplex: true, finishing };
  if (!legacy) documents.pricesMinor = { a4: { bw: 200, light: 400, full: 600 } };
  const [service] = createSignupDocuments(store, 'supplier', documents, { id, at: '2026-10-04T00:00:00.000Z' });
  const item = store.catalogItems.find(row => row.supplierServiceId === service.id);
  if (approved) {
    item.reviewStatus = 'approved';
    store.files.push({ ...store.files[0], fileId: 'document-photo', objectKey: 'private/document-photo' });
    store.catalogItemPhotos.push({ catalogItemId: item.id, fileId: 'document-photo', sortOrder: 0, createdAt: AT });
  }
  for (const [fileId, purpose] of [['qr', 'supplier_payout_qr'], ['logo', 'supplier_shop_image']]) {
    store.files.push({ ...store.files[0], fileId, purpose, objectKey: 'private/' + fileId });
  }
  store.supplierShopMedia.push({ supplierId: 'supplier', slot: 'logo', fileId: 'logo', updatedAt: AT });
  store.supplierPayoutAccounts.push({ supplierId: 'supplier', provider: 'other', accountName: 'Private', qrFileId: 'qr', updatedAt: AT });
  await db.transaction(() => saveStore(db, store));
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) SELECT id,true FROM users WHERE id <> 'replacement'");
  const photoPaper = store.catalogItems.find(row => row.supplierServiceId === service.id && !row.express && row.pricingUnit === 'per_page');
  return { db, item, photoPaper, api: await apiForTest(t, domainClockEnv(AT)) };
}

test('setup reflects saved facts, skips steps and never leaks payment or job data', { skip }, async t => {
  const { api, db } = await setup(t);
  const response = await api('supplier', 'GET', path);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const first = check(response);
  assert.deepEqual(first.steps, [{ key: 'hours', done: false }, { key: 'prices', done: true },
    { key: 'payoutQr', done: true }, { key: 'photo', done: false }]);
  assert.equal(first.current, 'hours');
  assert.equal(first.show, true);
  assert.doesNotMatch(JSON.stringify(first), /Private|fileId|orderId|accountName/);
  const { hours } = (await api('supplier', 'GET', '/me/shop-hours')).body;
  check(await api('supplier', 'PATCH', '/me/shop-hours', { expectedVersion: hours.version, schedule: hours.schedule }));
  assert.equal(check(await api('supplier', 'GET', path)).current, 'photo');
  await db.query("UPDATE supplier_shop_media SET slot='cover' WHERE supplier_id='supplier'");
  assert.equal(check(await api('supplier', 'GET', path)).complete, true);
  await db.query("UPDATE files SET data=data || jsonb_build_object('deleteRequestedAt',now()) WHERE file_id='qr'");
  assert.equal(check(await api('supplier', 'GET', path)).current, 'payoutQr');
  await db.query(`UPDATE orders SET state='supplier_assigned',
    data=data || '{"shopAcceptance":{"status":"pending"},"expressOrder":{"acceptFlow":2}}' WHERE id='order'`);
  const busy = check(await api('supplier', 'GET', path));
  assert.equal(busy.jobWaiting, true);
  assert.equal(busy.show, false);
});

test('temporary closures do not confirm a default week, even after reopening', { skip }, async t => {
  const { api } = await setup(t);
  const read = async () => (await api('supplier', 'GET', '/me/shop-hours')).body.hours;
  const update = async body => {
    const { version } = await read();
    check(await api('supplier', 'PATCH', '/me/shop-hours', { expectedVersion: version, ...body }));
    return check(await api('supplier', 'GET', path)).current;
  };
  const { schedule } = await read();
  assert.equal(await update({ temporarilyClosed: true }), 'hours');
  assert.equal((await read()).temporarilyClosed, true);
  const profile = await api('supplier', 'GET', '/me/supplier-profile');
  check(profile);
  assert.equal(Object.hasOwn(profile.body.profile, 'weekFromDefault'), false);
  const edit = await api('supplier', 'PATCH', '/me/supplier-profile', {
    expectedVersion: profile.body.profile.version, pickupAvailable: false,
  });
  check(edit);
  assert.equal(Object.hasOwn(edit.body.profile, 'weekFromDefault'), false);
  assert.equal(check(await api('supplier', 'GET', path)).current, 'hours');
  assert.equal(await update({ temporarilyClosed: false }), 'hours');
  assert.deepEqual((await read()).schedule, schedule);
  assert.equal(await update({ schedule }), 'photo');
  assert.equal(await update({ temporarilyClosed: true }), 'photo');
});

test('setup reads saved regular document colour, volume and speed prices and their removal', { skip }, async t => {
  const { api, item } = await setup(t, { legacy: true });
  const created = await api('supplier', 'POST', '/me/catalog-items', { supplierServiceId: item.supplierServiceId,
    subcategoryCode: 'document_printing', pricingUnit: 'per_page', name: 'Regular print', basePriceMinor: 0,
    printLayouts: ['fit_to_paper'] });
  check(created, 201);
  const listing = '/me/catalog-items/' + created.body.item.id;
  let version = created.body.item.version;
  const save = async (body, expected) => {
    const result = await api('supplier', 'PATCH', listing, { expectedVersion: version, ...body });
    check(result);
    version = result.body.item.version;
    assert.equal(result.body.item.basePriceMinor, 0);
    const setup = check(await api('supplier', 'GET', path));
    assert.equal(setup.steps.find(step => step.key === 'prices').done, expected, JSON.stringify(body));
  };
  const colourPricing = prices => ({ sizes: [{ paperSize: 'A4', tierSet: 'large_format', prices }] });
  await save({ pricedByColour: true, colourPricing: colourPricing({ none: 650 }) }, true);
  await save({ colourPricing: colourPricing({ none: 0 }) }, true);
  await save({ colourPricing: colourPricing({ none: null }) }, false);
  await save({ pricedByColour: false, priceTiers: [{ minQuantity: 1, unitPriceMinor: 550 }] }, true);
  await save({ priceTiers: [] }, false);
  const rush = { label: 'Rush', turnaroundMinutes: 30 };
  await save({ speedTiers: [{ ...rush, priceMinor: 850 }] }, true);
  await save({ speedTiers: [{ ...rush, surchargeMinor: 850 }] }, false);
  await save({ speedTiers: [] }, false);
});

test('setup reads owner rates on the original and additional legacy service listings', { skip }, async t => {
  const { api, item, db } = await setup(t, { legacy: true });
  const priced = async () => check(await api('supplier', 'GET', path)).steps.find(step => step.key === 'prices').done;
  assert.equal(await priced(), false);
  const { version } = (await api('admin', 'GET', '/settings')).body;
  check(await api('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Update platform rates',
    expressRates: { bwMinor: 400, colourMinor: 600 } }));
  assert.equal(await priced(), false);
  const extra = await api('supplier', 'POST', '/me/catalog-items', { supplierServiceId: item.supplierServiceId,
    subcategoryCode: 'document_printing', pricingUnit: 'per_page', name: 'Separate print', basePriceMinor: 786 });
  check(extra, 201);
  assert.equal(await priced(), true);
  const added = await api('supplier', 'POST', '/me/catalog-items/' + extra.body.item.id + '/option-groups', {
    expectedVersion: extra.body.item.version, name: 'Colour', kind: 'spec', required: true, options: [{ label: 'B&W' }],
  });
  check(added, 201);
  const { group } = added.body;
  check(await api('supplier', 'PATCH', '/me/catalog-items/' + extra.body.item.id,
    { expectedVersion: added.body.itemVersion, basePriceMinor: 0 }));
  assert.equal(await priced(), false);
  const option = '/me/catalog-option-groups/' + group.id + '/options/' + group.options[0].id;
  const pricedOption = await api('supplier', 'PATCH', option, { expectedVersion: group.version, priceModifierMinor: 987 });
  check(pricedOption);
  assert.equal(await priced(), true);
  const renamed = await api('supplier', 'PATCH', option,
    { expectedVersion: pricedOption.body.groupVersion, label: 'Custom ink' });
  check(renamed);
  assert.equal(await priced(), true);
  const { rows: [original] } = await db.query('SELECT base_price_minor FROM supplier_catalog_items WHERE id=$1', [item.id]);
  assert.equal(original.base_price_minor, 300);
  check(await api('supplier', 'DELETE', '/me/catalog-items/' + extra.body.item.id, { expectedVersion: renamed.body.itemVersion }));
  assert.equal(await priced(), false);
  check(await api('supplier', 'PATCH', '/me/catalog-items/' + item.id, { expectedVersion: item.version, basePriceMinor: 987 }));
  assert.equal(await priced(), true);
});

for (const unrelatedFirst of [false, true]) test('implicit signup rates survive a platform change and review, unrelated first ' +
  unrelatedFirst, { skip }, async t => {
  const { api, db, item } = await setup(t, { legacy: true, approved: true, implicitRates: true });
  const priced = async () => check(await api('supplier', 'GET', path)).steps.find(step => step.key === 'prices').done;
  const changeSettings = async body => {
    const { version } = (await api('admin', 'GET', '/settings')).body;
    check(await api('admin', 'PATCH', '/settings', { expectedVersion: version, reason: 'Update settings', ...body }));
  };
  assert.equal(await priced(), false);
  if (unrelatedFirst) await changeSettings({ issueWindowHours: 48 });
  await changeSettings({ expressRates: { bwMinor: 400, colourMinor: 600 } });
  const { rows: [event] } = await db.query(`
    SELECT data->'before' AS previous FROM audit_log WHERE action='settings.operational_update' ORDER BY position LIMIT 1`);
  assert.equal(Object.hasOwn(event.previous, 'expressRates'), false);
  assert.equal(await priced(), false);
  const { body: { item: original } } = await api('supplier', 'GET', '/me/catalog-items/' + item.id);
  const group = original.optionGroups.find(row => row.name === 'Colour');
  const rename = await api('supplier', 'PATCH', '/me/catalog-option-groups/' + group.id + '/options/' + group.options[0].id,
    { expectedVersion: group.version, label: 'Custom ink' });
  check(rename);
  assert.equal(await priced(), false);
  check(await api('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision',
    { expectedVersion: rename.body.itemVersion, status: 'approved', photosUnbranded: true }));
  const { rows: [row] } = await db.query('SELECT shop_base_price_set FROM supplier_catalog_items WHERE id=$1', [item.id]);
  assert.equal(row.shop_base_price_set, false);
  assert.equal(await priced(), false);
});

test('signup photo paper persists as a shop price only while the listing remains', { skip }, async t => {
  const { api, db, photoPaper } = await setup(t, { legacy: true, finishing: { photo_paper: 500 } });
  const priced = async () => check(await api('supplier', 'GET', path)).steps.find(step => step.key === 'prices').done;
  const { rows: [row] } = await db.query('SELECT shop_base_price_set FROM supplier_catalog_items WHERE id=$1', [photoPaper.id]);
  assert.equal(row.shop_base_price_set, true);
  assert.equal(await priced(), true);
  // Simulate a listing from before the marker existed.
  await db.query('UPDATE supplier_catalog_items SET shop_base_price_set=false WHERE id=$1', [photoPaper.id]);
  assert.equal(await priced(), true);
  const listing = '/me/catalog-items/' + photoPaper.id;
  const { body: { item } } = await api('supplier', 'GET', listing);
  const [group] = item.optionGroups;
  const removed = await api('supplier', 'DELETE', listing + '/option-groups/' + group.id, { expectedVersion: group.version });
  check(removed);
  assert.equal(await priced(), true);
  check(await api('supplier', 'DELETE', listing, { expectedVersion: removed.body.itemVersion }));
  assert.equal(await priced(), false);
});

for (const olderSave of [false, true]) test('setup remembers a saved base price after colour removal and review ' +
  (olderSave ? 'for a pre-migration edit' : 'for a new edit'), { skip }, async t => {
  const { api, item, db } = await setup(t, { legacy: true, approved: true });
  const listing = '/me/catalog-items/' + item.id;
  const priced = async () => check(await api('supplier', 'GET', path)).steps.find(step => step.key === 'prices').done;
  const original = await api('supplier', 'GET', listing);
  check(original);
  const group = original.body.item.optionGroups.find(row => row.name === 'Colour');
  const removed = await api('supplier', 'DELETE', listing + '/option-groups/' + group.id, { expectedVersion: group.version });
  check(removed);
  assert.equal(await priced(), false);
  const edit = await api('supplier', 'PATCH', listing, { expectedVersion: removed.body.itemVersion, basePriceMinor: 500 });
  check(edit);
  assert.equal(edit.body.item.reviewStatus, 'pending');
  assert.equal(Object.hasOwn(edit.body.item, 'shopBasePriceSet'), false);
  assert.equal(await priced(), true);
  const { rows: [row] } = await db.query(`
    SELECT base_price_minor, shop_base_price_set, approved_snapshot FROM supplier_catalog_items WHERE id=$1`, [item.id]);
  assert.equal(row.base_price_minor, 500);
  assert.equal(row.shop_base_price_set, true);
  assert.equal(row.approved_snapshot.item.basePriceMinor, 300);
  if (olderSave) {
    // This revision was pending when the column was added with its default.
    await db.query('UPDATE supplier_catalog_items SET shop_base_price_set=false WHERE id=$1', [item.id]);
    assert.equal(await priced(), true);
  }
  // Approval clears the snapshot, so this read needs the persisted edit.
  check(await api('ops', 'POST', '/ops/catalog-reviews/' + item.id + '/decision',
    { expectedVersion: edit.body.item.version, status: 'approved', photosUnbranded: true }));
  assert.equal(await priced(), true);
  const { rows: [approved] } = await db.query(
    'SELECT base_price_minor, shop_base_price_set, approved_snapshot FROM supplier_catalog_items WHERE id=$1', [item.id]);
  assert.deepEqual(approved, { base_price_minor: 500, shop_base_price_set: true, approved_snapshot: null });
});

test('active shop requests take precedence before an assigned order exists', { skip }, async t => {
  const { api, db } = await setup(t);
  const progress = async waiting => {
    const setup = check(await api('supplier', 'GET', path));
    assert.equal(setup.jobWaiting, waiting);
    assert.equal(setup.show, !waiting);
  };
  const starts = AT;
  const ends = new Date(Date.parse(AT) + 60_000).toISOString();
  await db.query(`UPDATE platform_settings SET settings=settings || '{"oneOrderFlow":{"enabled":true}}'`);
  await db.query(`INSERT INTO order_flow_requests(id, client_id, supplier_id, version, status, created_at, updated_at, data)
    VALUES ('request', 'client', 'supplier', 1, 'waiting', $1, $1, $2)`, [AT, {
    oneOrderFlow: true, mode: 'now', reviewData: false, acceptStartsAt: starts, expiresAt: ends, events: [],
  }]);
  await progress(true);
  const change = (data, status = 'waiting') => db.query(
    "UPDATE order_flow_requests SET data=data || $1::jsonb, status=$2 WHERE id='request'", [data, status]);
  await change({ mode: 'dated', acceptStartsAt: ends });
  await progress(false);
  await change({ acceptStartsAt: starts }, 'discussing');
  await progress(true);
  await change({ events: [{ status: 'open' }] }, 'discussing');
  await progress(false);
  await change({ events: [], expiresAt: AT });
  await progress(false);
  await change({ expiresAt: ends, reviewData: true });
  await progress(false);
  await change({ reviewData: false }, 'agreed');
  await progress(false);
  await change({ oneOrderFlow: false });
  await progress(false);
  await db.query(`UPDATE platform_settings SET settings=settings || '{"newOrderFlow":{"enabled":true}}'`);
  await progress(true);
  await db.query("UPDATE users SET review_data=true WHERE id='client'");
  await progress(false);
});

test('only an active enrolled owner can snooze, once per Manila day across sessions', { skip }, async t => {
  const { api, db } = await setup(t);
  check(await api(null, 'GET', path), 401);
  check(await api('client', 'GET', path), 403);
  check(await api('other', 'POST', later, {}, asOwner), 403);
  check(await api('replacement', 'POST', later, {}), 404);
  check(await api('supplier', 'POST', later, { shopId: 'replacement' }), 400);
  const answers = await Promise.all([api('supplier', 'POST', later, {}), api('supplier', 'POST', later, {})]);
  for (const answer of answers) assert.equal(check(answer).snoozedUntil, '2026-10-05T16:00:00.000Z');
  assert.equal(check(await api('supplier', 'GET', path)).show, false);
  assert.equal((await db.query("SELECT FROM audit_log WHERE action='shop_setup.snoozed'")).rowCount, 1);
  await db.query("UPDATE shop_setup_reminders SET snoozed_until=$1", [AT]);
  assert.equal(check(await api('supplier', 'GET', path)).show, true);
  await db.query("UPDATE shop_memberships SET role='staff' WHERE user_id='supplier'");
  await db.query("UPDATE shop_memberships SET role='owner' WHERE user_id='other'");
  check(await api('supplier', 'GET', path), 403);
  assert.equal(check(await api('other', 'GET', path, null, asOwner)).shopId, 'supplier');
  await db.query("UPDATE platform_settings SET settings=jsonb_set(settings,'{designPreview,enabled}','false')");
  check(await api('other', 'POST', later, {}, asOwner), 404);
});
