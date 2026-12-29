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

async function setup(t) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.designPreview = { enabled: true };
  store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  store.taxonomy = defaultTaxonomy();
  createSignupDocuments(store, 'supplier', { papers: ['a4'], colours: ['bw', 'colour'],
    pricesMinor: { a4: { bw: 200, light: 400, full: 600 } }, duplex: true, finishing: {} }, { id, at: AT });
  for (const [fileId, purpose] of [['qr', 'supplier_payout_qr'], ['logo', 'supplier_shop_image']]) {
    store.files.push({ ...store.files[0], fileId, purpose, objectKey: 'private/' + fileId });
  }
  store.supplierShopMedia.push({ supplierId: 'supplier', slot: 'logo', fileId: 'logo', updatedAt: AT });
  store.supplierPayoutAccounts.push({ supplierId: 'supplier', provider: 'other', accountName: 'Private', qrFileId: 'qr', updatedAt: AT });
  await db.transaction(() => saveStore(db, store));
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) SELECT id,true FROM users WHERE id <> 'replacement'");
  return { db, api: await apiForTest(t, domainClockEnv(AT)) };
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
