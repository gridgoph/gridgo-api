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

async function setup(t, { legacy = false } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.designPreview = { enabled: true };
  store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  store.taxonomy = defaultTaxonomy();
  const documents = { papers: ['a4'], colours: ['bw', 'colour'], duplex: true, finishing: {} };
  if (!legacy) documents.pricesMinor = { a4: { bw: 200, light: 400, full: 600 } };
  const [service] = createSignupDocuments(store, 'supplier', documents, { id, at: '2026-10-04T00:00:00.000Z' });
  const item = store.catalogItems.find(row => row.supplierServiceId === service.id);
  for (const [fileId, purpose] of [['qr', 'supplier_payout_qr'], ['logo', 'supplier_shop_image']]) {
    store.files.push({ ...store.files[0], fileId, purpose, objectKey: 'private/' + fileId });
  }
  store.supplierShopMedia.push({ supplierId: 'supplier', slot: 'logo', fileId: 'logo', updatedAt: AT });
  store.supplierPayoutAccounts.push({ supplierId: 'supplier', provider: 'other', accountName: 'Private', qrFileId: 'qr', updatedAt: AT });
  await db.transaction(() => saveStore(db, store));
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) SELECT id,true FROM users WHERE id <> 'replacement'");
  return { db, item, api: await apiForTest(t, domainClockEnv(AT)) };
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
  const { rows: [original] } = await db.query('SELECT base_price_minor FROM supplier_catalog_items WHERE id=$1', [item.id]);
  assert.equal(original.base_price_minor, 300);
  check(await api('supplier', 'DELETE', '/me/catalog-items/' + extra.body.item.id, { expectedVersion: extra.body.item.version }));
  assert.equal(await priced(), false);
  check(await api('supplier', 'PATCH', '/me/catalog-items/' + item.id, { expectedVersion: item.version, basePriceMinor: 987 }));
  assert.equal(await priced(), true);
});

test('assigned Express discussions hide setup only before the shop sends its price or time runs out', { skip }, async t => {
  const { api, db } = await setup(t);
  const future = new Date(Date.parse(AT) + 60_000).toISOString();
  const checkDiscussion = async (status, deadlineAt, waiting) => {
    await db.query(`UPDATE orders SET state='supplier_assigned', data=data || $1::jsonb WHERE id='order'`, [{
      shopAcceptance: { status: 'discussing', supplierId: 'supplier', deadlineAt: AT },
      expressOrder: { acceptFlow: 2, priceDiscussion: { supplierId: 'supplier', status, deadlineAt } },
    }]);
    const result = check(await api('supplier', 'GET', path));
    assert.equal(result.jobWaiting, waiting);
    assert.equal(result.show, !waiting);
  };
  await checkDiscussion('discussing', future, true);
  await checkDiscussion('price_sent', future, false);
  await checkDiscussion('discussing', AT, false);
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
