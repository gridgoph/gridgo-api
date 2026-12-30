import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { at, legacyPaperListing, legacyPlanRequest, location, paperFixture } from './fixtures/paper-prices.js';

const trial = { headers: { 'X-GRIDGO-Paper-Preview': '1' } };
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};

for (const preview of [true, false]) test('group pricing stays with the ' + (preview ? 'trial' : 'released') +
  ' host across guest changes and reload', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE');
  const store = paperFixture();
  legacyPaperListing(store, 'documents');
  const { colourAnalyses, ...file } = store.files.find(row => row.fileId === 'pages');
  store.files.push({ ...file, fileId: 'guest', ownerId: 'other', objectKey: 'private/guest.pdf' },
    { ...file, fileId: 'proof', purpose: 'payment_proof', objectKey: 'private/proof.pdf' });
  await db.transaction(() => saveStore(db, store));
  await db.query('INSERT INTO design_preview_accounts(user_id,enabled) VALUES ($1,true)', [preview ? 'client' : 'other']);
  const api = await apiForTest(t, domainClockEnv(at));
  const host = preview ? trial : {}, guest = preview ? {} : trial;
  const root = '/express/groups';
  const { group, inviteToken } = ok(await api('client', 'POST', root, {
    location, fulfillmentMode: 'pickup', paperPreview: !preview,
  }, host), 201);
  const path = root + '/' + group.id;
  const print = fileId => ({ ...legacyPlanRequest.files[0], fileId, paper: 'long' });
  const read = async () => (await loadStore(db)).expressGroups[0];
  ok(await api('client', 'PUT', path + '/files', { files: [print('pages')] }, host));
  const first = await read();
  assert.equal(first.paperPreview, preview);
  ok(await api('other', 'POST', root + '/invites/' + inviteToken + '/join', {}, guest));
  assert.equal((await read()).totalMinor, first.totalMinor);
  ok(await api('other', 'PUT', path + '/files', { files: [print('guest')] }, guest));
  const combined = (await read()).totalMinor;
  ok(await api('other', 'PUT', path + '/files', { files: [print('guest')] }));
  assert.equal((await read()).totalMinor, combined);
  ok(await api('client', 'POST', path + '/close', {}, host));
  const prepare = options => api('client', 'POST', path + '/prepare', { supplierId: 'supplier' }, options);
  const denied = await prepare(guest);
  assert.equal(denied.status, preview ? 409 : 404);
  const prepared = ok(await prepare(host));
  assert.equal(prepared.quote.totalMinor, combined);
  const saved = await loadStore(db);
  const lines = saved.cartLines.filter(line => line.cartId === prepared.cartId);
  assert.deepEqual(lines.map(line => line.expressPrint.rateMinor), preview ? [500, 500] : [300, 300]);
  assert.ok(lines.every(line => Boolean(line.expressPrint.paperPreview) === preview));
  ok(await api('client', 'POST', path + '/checkout', { looksRight: true, expressConfirmation: prepared.confirmation,
    payment: { method: 'qr_manual', reference: 'GROUP-PAPER', proofFileId: 'proof' } }, host), 201);
  const [order] = (await loadStore(db)).orders;
  assert.equal(Boolean(order.expressOrder.paperPreview), preview);
  assert.equal(order.totalMinor, combined);
});
