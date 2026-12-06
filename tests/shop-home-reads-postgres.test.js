import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createDatabase } from '../src/database.js';
import { loadHotReadStore, saveStore, loadStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { HOME_FILE_AGREEMENT, HOME_PIN_CONSENT, homePrinterStatus } from '../src/home-printers.js';
import { myShopStatus } from '../src/shop-status.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT, actors, id } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const NOW = '2026-10-05T03:00:00.000Z';
const later = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const PATHS = ['/me/shop-status', '/me/home-printer', '/me/shop-chats', '/me/shop-chats?filter=needs_reply',
  '/me/shop-chats?filter=mine&limit=1', '/me/shop-chats?limit=1&offset=1', '/me/shop-chats?filter=nope'];

/** A shop with Express offers in every outcome, chats, a money hold and home-printer evidence. */
async function seedShop(db) {
  await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture({ additionalSuppliers: ['unrelated'] });
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) Object.assign(item, { subcategoryCode: 'document_printing', express: true,
    pricingUnit: 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor: 300 });
  store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  store.users.find(u => u.id === 'client').name = 'Clara Client';
  store.files.push({ fileId: 'art', ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'client/art.pdf',
    declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'art.pdf', size: 100,
    createdAt: AT, detected: { pageCount: 2 }, artworkCheck: { status: 'passed' }, references: [] });
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: actors.client, readBody: async () => body, id, now: () => AT });
  const place = async supplierId => {
    const draft = await call('/express/drafts', { acceptFirst: true, supplierId, location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
      files: [{ fileId: 'art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    return store.orders.find(order => order.id === placed.body.order.id);
  };
  const accepted = await place('supplier'), declined = await place('supplier'), missed = await place('supplier');
  const elsewhere = await place('unrelated');
  Object.assign(accepted.shopAcceptance, { status: 'accepted', acceptedAt: later(20), acceptedBy: 'supplier' });
  accepted.expressOrder.events.push({ state: 'accepted', at: later(20), supplierId: 'supplier' });
  // A declined offer counts for the shop it was offered to, after the order moved on.
  Object.assign(declined.shopAcceptance, { status: 'declined' });
  declined.expressOrder.events.push({ state: 'declined', at: later(30), supplierId: 'supplier' });
  declined.supplierId = 'replacement';
  Object.assign(elsewhere.shopAcceptance, { status: 'accepted', acceptedAt: later(10), acceptedBy: 'unrelated' });
  elsewhere.expressOrder.events.push({ state: 'accepted', at: later(10), supplierId: 'unrelated' });
  void missed; // still pending past its deadline: a timed-out offer
  const profile = store.supplierProfiles.find(p => p.userId === 'supplier');
  Object.assign(profile, { version: 3, availability: { nightJobs: 'until_21', printerDemandPings: false },
    homePrinter: { barangay: 'Test barangay', street: 'Private street', propertyType: 'boarding_house', landmark: 'Landmark',
      startedAt: AT, pinChangedAt: AT, starterApprovedAt: AT, online: true, location: { lat: 7.06, lng: 125.6, at: AT },
      privacyAgreement: { accepted: true, wording: HOME_FILE_AGREEMENT, at: AT }, pinConsent: { accepted: true, wording: HOME_PIN_CONSENT, at: AT } } });
  for (const type of ['tin', 'business_permit']) store.files.push({ fileId: `doc_${type}`, ownerId: 'supplier', purpose: 'verification_document',
    state: 'ready', objectKey: `private/${type}`, declaredContentType: 'image/png', detectedContentType: 'image/png', originalFilename: 'doc.png',
    size: 100, createdAt: AT, verificationDocumentType: type, references: [{ type: 'user', id: 'supplier', field: 'verificationDocumentFileIds', documentType: type }] });
  store.files.push({ fileId: 'chat_photo', ownerId: 'client', purpose: 'client_shop_chat_attachment', state: 'ready', objectKey: 'chat/photo.png',
    declaredContentType: 'image/png', detectedContentType: 'image/png', originalFilename: 'photo.png', size: 100, createdAt: AT, references: [] });
  store.shopMoneyEvents.push(
    { id: 'pay_open', key: 'pay_open', supplierId: 'supplier', kind: 'pay_request', at: AT, data: { amountMinor: 500, deadlineAt: later(3600) } },
    { id: 'pay_done', key: 'pay_done', supplierId: 'supplier', kind: 'pay_request', at: AT, data: { amountMinor: 700, deadlineAt: later(60) } },
    { id: 'pay_done_confirmed', key: 'pay_done_confirmed', supplierId: 'supplier', kind: 'pay_confirmed', at: AT, data: { requestId: 'pay_done' } });
  // Unrelated volume that a targeted read must never load.
  for (let n = 0; n < 40; n++) store.notifications.push({ id: `ntf_bulk_${n}`, userId: 'client', type: 'order_status', title: 'Update', body: 'Moved', at: AT });
  await db.transaction(() => saveStore(db, store));
  await db.query(`INSERT INTO client_shop_chat_threads(order_id,created_at,updated_at,owner_worker_key,owner_first_name)
    VALUES ($1,$3,$3,'user:supplier','supplier'),($2,$3,$3,NULL,NULL)`, [accepted.id, missed.id, AT]);
  await db.query(`INSERT INTO client_shop_chat_messages(order_id,supplier_id,sender_user_id,sender_role,original_body,masked_body,created_at,attachment_file_ids)
    VALUES ($1,'supplier','client','client','Is it ready?','Is it ready?',$3,'{}'),
      ($1,'supplier','supplier','supplier','Printing now','Printing now',$4,'{}'),
      ($1,'supplier','client','client','Here is a photo','Here is a photo',$5,'{chat_photo}'),
      ($2,'supplier','client','client','Hello?','Hello?',$4,'{}')`, [accepted.id, missed.id, later(60), later(90), later(120)]);
  return { accepted, declined, missed, elsewhere };
}

test('shop Home reads answer byte for byte what the complete graph answers', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await seedShop(db);
  const env = { NODE_OPTIONS: `--import=${new URL('./fixtures/shop-home-hook.mjs', import.meta.url).href}`, GRIDGO_TEST_SHOP_HOME_TIME: String(Date.parse(NOW)) };
  const clock = api => (key, method, path, body, opts = {}) => api(key, method, path, body, { ...opts,
    claims: { iat: Math.floor(Date.parse(NOW) / 1000) - 5, nbf: Math.floor(Date.parse(NOW) / 1000) - 5, exp: Math.floor(Date.parse(NOW) / 1000) + 300 } });
  const full = clock(await apiForTest(t, { ...env, GRIDGO_TEST_SHOP_HOME_FULL: '1' }));
  const targeted = clock(await apiForTest(t, env));
  const shop = { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' };
  let compared = 0;
  for (const path of PATHS) {
    for (const [key, headers] of [['supplier', shop], ['supplier', {}], ['other', shop], ['replacement', { 'x-gridgo-role': 'supplier' }],
      ['unrelated', {}], ['client', {}], ['client', { 'x-gridgo-role': 'supplier' }], [null, {}]]) {
      const a = await full(key, 'GET', path, undefined, { headers });
      const b = await targeted(key, 'GET', path, undefined, { headers });
      assert.deepEqual({ status: b.status, body: b.body }, { status: a.status, body: a.body }, `${key} ${path} ${JSON.stringify(headers)}`);
      assert.equal(b.headers.get('cache-control'), a.headers.get('cache-control'));
      compared++;
    }
  }
  // Boot upkeep (offer timeouts, money netting) has run in both processes; the
  // home evidence and chats still reach the targeted graph.
  const home = await targeted('supplier', 'GET', '/me/home-printer', undefined, { headers: shop });
  assert.equal(home.body.homePrinter.verified, true);
  const chats = await targeted('supplier', 'GET', '/me/shop-chats', undefined, { headers: shop });
  assert.ok(chats.body.threads.length >= 1);
  assert.equal(chats.body.threads[0].lastMessage.attachments[0].fileId, 'chat_photo');
  assert.equal(chats.body.threads[0].needsReply, true);
  assert.ok(chats.body.threads.every(thread => thread.clientFirstName === 'Clara'));
  assert.equal(compared, PATHS.length * 8);
});

test('the shop Home graph reads a fixed set of queries and none of the unrelated store', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await seedShop(db);
  let queries = 0;
  const counted = { ...db, query: (...args) => { queries++; return db.query(...args); } };
  const read = async pathname => {
    queries = 0;
    const store = await loadHotReadStore(counted, 'clerk_supplier', pathname, { at: NOW, role: 'supplier' });
    return { store, queries };
  };
  // Without boot upkeep, the seeded facts stand: a money hold, all three offer
  // outcomes (one on an order that moved to another shop), a verified home.
  const full = await loadStore(db), hot = (await read('/me/shop-status')).store;
  const profileOf = store => store.supplierProfiles.find(p => p.userId === 'supplier');
  const status = myShopStatus(hot, profileOf(hot), NOW);
  assert.deepEqual(status, myShopStatus(full, profileOf(full), NOW));
  assert.equal(status.moneyPaused, true);
  assert.deepEqual(status.performance.acceptance, { offered: 3, accepted: 1, declined: 1, timedOut: 1, rate: 0.3333 });
  const home = homePrinterStatus(hot, profileOf(hot), NOW);
  assert.deepEqual(home, homePrinterStatus(full, profileOf(full), NOW));
  assert.equal(home.verified, true);
  assert.equal(home.weeklyJobs, 1);
  const before = {};
  for (const pathname of ['/me/shop-status', '/me/home-printer', '/me/shop-chats']) {
    const { store, queries: count } = await read(pathname);
    before[pathname] = count;
    assert.deepEqual(store.notifications, [], pathname);
    assert.deepEqual(store.auditLog, [], pathname);
    assert.ok(!store.orders.some(order => order.supplierId === 'unrelated' || order.shopAcceptance?.supplierId === 'unrelated'), pathname);
    assert.equal(store.orders.length, 3, pathname);
  }
  // More unrelated orders, notifications and audit leave the query count alone.
  const store = await loadStore(db);
  const template = store.orders.find(order => order.supplierId === 'supplier');
  for (let n = 0; n < 25; n++) {
    store.orders.push({ ...structuredClone(template), id: `ord_more_${n}`, supplierId: 'unrelated',
      shopAcceptance: { ...template.shopAcceptance, supplierId: 'unrelated' },
      expressOrder: { ...template.expressOrder, events: [{ state: 'sending', at: AT, supplierId: 'unrelated' }] } });
    store.notifications.push({ id: `ntf_more_${n}`, userId: 'supplier', type: 'order_status', title: 'Update', body: 'Moved', at: AT });
  }
  await db.transaction(() => saveStore(db, store));
  for (const pathname of Object.keys(before)) {
    const { store: graph, queries: count } = await read(pathname);
    assert.equal(count, before[pathname], pathname);
    assert.equal(graph.orders.length, 3, pathname);
    assert.deepEqual(graph.notifications, [], pathname);
  }
});

test('a device bound after the preflight and before the graph snapshot gets the original full reader\'s answer', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await seedShop(db);
  const seconds = Math.floor(Date.parse(NOW) / 1000);
  const start = async full => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-home-pause-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const raw = await apiForTest(t, { NODE_OPTIONS: `--import=${new URL('./fixtures/shop-home-hook.mjs', import.meta.url).href}`,
      GRIDGO_TEST_SHOP_HOME_TIME: String(Date.parse(NOW)), GRIDGO_TEST_SHOP_HOME_PAUSE_DIR: dir, ...(full ? { GRIDGO_TEST_SHOP_HOME_FULL: '1' } : {}) });
    const get = pathname => raw('supplier', 'GET', pathname, undefined, { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' },
      claims: { iat: seconds - 5, nbf: seconds - 5, exp: seconds + 300 } });
    /** Binds this device while the read waits between its preflight and its graph. */
    return async pathname => {
      await db.query('DELETE FROM shop_worker_sessions');
      assert.equal((await get(pathname)).status, 200, pathname);
      fs.writeFileSync(path.join(dir, 'arm'), '');
      const pending = get(pathname);
      for (let n = 0; n < 800 && !fs.existsSync(path.join(dir, 'paused')); n++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(fs.existsSync(path.join(dir, 'paused')), `${pathname} reached the pause`);
      fs.rmSync(path.join(dir, 'paused'));
      await db.query(`INSERT INTO shop_worker_sessions(shop_id,user_id,session_hash,failed_attempts,expires_at,updated_at)
        VALUES ('supplier','supplier',$1,0,$2,$2)`, [createHash('sha256').update('session_supplier').digest('hex'), NOW]);
      fs.writeFileSync(path.join(dir, 'release'), '');
      const response = await pending;
      return { status: response.status, body: response.body };
    };
  };
  const original = await start(true), targeted = await start(false);
  for (const pathname of ['/me/shop-status', '/me/home-printer', '/me/shop-chats']) {
    const expected = await original(pathname);
    assert.notEqual(expected.status, 200, pathname);
    assert.deepEqual(await targeted(pathname), expected, pathname);
  }
});
