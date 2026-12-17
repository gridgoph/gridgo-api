import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { ensureExpressPreview } from '../src/express-print.js';
import { saveStore } from '../src/postgres-store.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { AT, fixture } from './fixtures/reschedule.js';

const input = { fileId: 'document', paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper' };
const paths = ['/me', '/me/home-summary', '/me/promotions/home', '/featured-prints', '/me/express-guide', '/express/preview'];
const hash = text => createHash('sha256').update(text).digest('hex');

async function setup(db) {
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.featuredPrints = { version: 1, catalogItemIds: ['item_supplier'] };
  store.foundingTesters.push({ clientId: 'client', addedAt: AT });
  store.testerTracking.push({ clientId: 'client', orderId: 'order', createdAt: AT });
  store.users.push({ id: 'staff', role: 'staff', name: 'Staff', email: 'staff@example.invalid', clerkUserId: 'clerk_staff', createdAt: AT });
  store.userRoleMemberships.push({ userId: 'staff', role: 'staff', createdAt: AT }, { userId: 'client', role: 'rider', createdAt: AT });
  for (const userId of ['client', 'staff']) store.shopMemberships.push({
    shopId: 'supplier', userId, role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  store.shopPinStaff.push({ id: 'worker', shopId: 'supplier', name: 'Worker', role: 'staff', status: 'active',
    pinHash: 'fixture', pinVersion: 1, failedAttempts: 0, jobAlerts: true, createdAt: AT, updatedAt: AT });
  store.shopWorkerSessions.push({ shopId: 'supplier', userId: 'client', sessionHash: hash('shared'),
    pinStaffId: 'worker', pinVersion: 1, tokenHash: hash('worker-token'), expiresAt: '2026-10-05T00:30:00.000Z',
    failedAttempts: 0, updatedAt: AT });
  const file = { fileId: input.fileId, ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'private/doc',
    size: 100, originalFilename: 'doc.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', createdAt: AT };
  const { analysis } = ensureExpressPreview(store, file, input, 'documents', AT);
  Object.assign(analysis, { status: 'ready', completedAt: AT, outputFileId: 'output', pages: [{ page: 1, strongColourBps: 0 }] });
  store.files.push(file, { ...store.files[0], fileId: 'logo', purpose: 'promotion_logo', ownerId: 'ops', objectKey: 'private/logo' });
  await db.transaction(() => saveStore(db, store));
  await db.query(`INSERT INTO home_promotions(id,name,logo_file_id,description,tag,link_text,link_url,style,color,starts_at,enabled,created_at,updated_at)
    VALUES ('partner','Partner','logo','Welcome','partner','Visit','https://example.org','light','#FFFFFF',$1,true,$1,$1)`, [AT]);
}

test('Home and prepared preview match complete responses across roles, devices and commits', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  const at = Date.parse(AT);
  const baseline = await parityApiForTest(t, true, at, { stableFixture: true });
  let output = '';
  const current = await parityApiForTest(t, false, at, { stableFixture: true, rejectFullLoad: true,
    onOutput: chunk => { output += chunk; } });
  async function compare(actor, path, headers = {}, sid) {
    const preview = path === '/express/preview';
    const args = [actor, preview ? 'POST' : 'GET', path, preview ? { files: [input] } : null,
      { headers, claims: sid ? { sid } : {}, raw: true, signal: AbortSignal.timeout(10000) }];
    const expected = await baseline(...args);
    const result = await current(...args);
    const label = JSON.stringify([actor, path, headers, sid]);
    assert.ok(expected.status < 500, label);
    assert.equal(result.status, expected.status, label);
    assert.equal(result.body, expected.body, label);
    assert.equal(result.headers.get('cache-control'), expected.headers.get('cache-control'), label);
    return JSON.parse(result.body);
  }
  const client = { 'x-gridgo-role': 'client' };
  for (const path of paths) {
    for (const actor of [null, 'missing', 'client', 'other', 'supplier', 'rider', 'staff', 'ops', 'admin']) await compare(actor, path);
    await compare('client', path, { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' });
    await compare('client', path, client, 'shared');
    await compare('client', path, {}, 'shared');
    await compare('client', path, { 'x-gridgo-worker-token': 'worker-token' }, 'shared');
  }
  const read = () => Promise.all(paths.map(path => compare('client', path, client)));
  const before = await read();
  assert.equal(before[0].user.id, 'client');
  assert.equal(before[1].activeOrder.state, 'production');
  assert.equal(before[2].promotions[0].logo.fileId, 'logo');
  assert.ok(before[3].items[0].clientFromPriceMinor > 0);
  assert.equal(before[4].guide.missions.tracked, true);
  assert.equal(before[5].files[0].status, 'ready');
  // Both HTTP readers must finish while the writer holds the domain lock.
  await db.transaction(async () => {
    await db.query(`UPDATE users SET name='Changed' WHERE id='client';
      UPDATE orders SET state='supplier_self_qc' WHERE id='order';
      UPDATE order_payments SET status='pending_confirmation' WHERE order_id='order' AND code='initial';
      UPDATE home_promotions SET enabled=false WHERE id='partner';
      UPDATE supplier_catalog_items SET base_price_minor=2200 WHERE id='item_supplier';
      UPDATE files SET data=jsonb_set(data,'{colourAnalyses,0,pages,0,strongColourBps}','9000') WHERE file_id='document'`);
    assert.deepEqual(await read(), before);
  });
  const after = await read();
  assert.equal(after[0].user.name, 'Changed');
  assert.equal(after[1].activeOrder.state, 'supplier_self_qc');
  assert.deepEqual(after[2].promotions, []);
  assert.ok(after[3].items[0].clientFromPriceMinor > before[3].items[0].clientFromPriceMinor);
  assert.equal(after[4].guide.missions.tracked, false);
  assert.equal(after[5].files[0].pages[0].strongColourBps, 9000);
  assert.doesNotMatch(output, / full=/);
});
