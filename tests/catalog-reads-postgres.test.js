import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadHotReadStore, loadStore, listOwnCatalogItems, saveStore, isHotReadPath } from '../src/postgres-store.js';
import { instrument } from './fixtures/order-reads.js';
import { publicSupplierShops } from '../src/supplier-catalog.js';
import { listingSnapshot } from '../src/catalog-review-state.js';
import { AT } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;
const roles = [null, 'client', 'supplier', 'replacement', 'rider', 'ops', 'admin', 'staff', 'test_ops', 'review_client', 'dual', 'suspended'];
import { parityApiForTest, setupReadParity, readParityColourPricing } from './fixtures/read-parity.js';

async function setup(database) {
  const store = await setupReadParity(database);
  const item = store.catalogItems.find(row => row.id === 'item_supplier');
  // A private draft has a different price and photograph from its approved view.
  item.approvedSnapshot = listingSnapshot(store, item);
  item.reviewStatus = 'pending';
  item.basePriceMinor = 99999;
  store.catalogItemPhotos = store.catalogItemPhotos.filter(row => row.catalogItemId !== item.id);
  store.files.find(row => row.fileId === 'photo_supplier').references = [{ type: 'supplier_catalog_item', id: item.id, field: 'photos' }];
  const profile = store.supplierProfiles.find(row => row.userId === 'supplier');
  store.supplierProfiles.push({ ...structuredClone(profile), userId: 'review_supplier', shopName: 'Review shop' });
  store.supplierServices.push({ ...structuredClone(store.supplierServices[0]), id: 'review_service', supplierId: 'review_supplier' });
  store.supplierServiceFileFormats.push({ supplierServiceId: 'review_service', formatCode: 'pdf' });
  store.catalogItems.push({ ...structuredClone(store.catalogItems.find(row => row.id === 'item_replacement')), id: 'review_item', supplierId: 'review_supplier', supplierServiceId: 'review_service' });
  store.files.push({ ...structuredClone(store.files.find(row => row.fileId === 'photo_supplier')), fileId: 'shop_image', objectKey: 'private/shop_image', purpose: 'supplier_shop_image', references: [] });
  store.supplierShopMedia.push({ supplierId: 'supplier', slot: 'cover', fileId: 'shop_image', updatedAt: AT });
  await database.transaction(() => saveStore(database, store));
  for (let i = 0; i < 5; i++) await database.query(`INSERT INTO shop_reviews (id,order_id,supplier_id,client_id,quality_stars,speed_stars,value_stars,created_at)
    VALUES ($1,$2,'supplier','client',5,4,5,$3)`, [`extra_review_${i}`, ['order','a_active','m_offer','held_offer','review'][i], AT]);
}

test('catalogue HTTP bodies and signed photo fields equal the full-store route for every role', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setup(database);
  const at = Date.now() + 120000;
  const baseline = await parityApiForTest(t, true, at);
  const targeted = await parityApiForTest(t, false, at);
  const paths = ['/accepted-file-formats?q=pdf', '/catalog/shops', '/catalog/shops?categoryCode=bad',
    '/catalog/shops/supplier', '/catalog/shops/replacement', '/catalog/shops/review_supplier', '/catalog/shops/missing', '/catalog/shops/%zz', '/catalog/items/%00',
    '/catalog/items/item_supplier', '/catalog/items/item_colour', '/catalog/items/review_item', '/catalog/items/missing',
    '/catalog/media/photo_supplier', '/catalog/media/shop_image', '/catalog/media/missing',
    '/ops/catalog/shops', '/ops/catalog/shops/supplier', '/ops/catalog/items/item_supplier', '/me/catalog-preview'];
  for (const who of roles) for (const path of paths) for (const suffix of ['', path.includes('?') ? '&includeReviewData=1' : '?includeReviewData=1']) {
    const old = await baseline(who, 'GET', path + suffix, null, { raw: true });
    const current = await targeted(who, 'GET', path + suffix, null, { raw: true });
    assert.equal(current.status, old.status, `${who} ${path}`);
    assert.deepEqual(JSON.parse(current.body), JSON.parse(old.body), `${who} ${path}`);
    assert.equal(current.body, old.body, `${who} ${path}: byte-for-byte body`);
  }
});

test('catalogue graphs avoid unrelated history and use a fixed query budget', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setup(database);
  assert.ok(isHotReadPath('/catalog/items/item_supplier'));
  assert.equal(isHotReadPath('/catalog/items/item_supplier/something'), false);
  const sample = async () => {
    const { db, queries } = instrument(database);
    const store = await loadHotReadStore(db, 'clerk_client', '/catalog/items/item_supplier');
    assert.equal(store.catalogItems.length, 1);
    assert.ok(queries.length <= 32, `queries=${queries.length}`);
    assert.ok(!queries.some(q => /FROM (audit_log|notifications|location_pings|notification_push_outbox|order_payments)\b/.test(q.sql)));
    await assert.rejects(database.transaction(() => saveStore(database, store)), /read-only/);
    return queries;
  };
  for (const path of ['/accepted-file-formats', '/catalog/shops', '/catalog/shops/supplier', '/catalog/items/item_supplier',
    '/catalog/media/photo_supplier', '/ops/catalog/shops', '/ops/catalog/shops/supplier', '/ops/catalog/items/item_supplier', '/me/catalog-preview']) {
    const { db, queries } = instrument(database);
    await loadHotReadStore(db,'clerk_supplier',path);
    assert.ok(isHotReadPath(path),path);
    assert.ok(queries.length <= (path.includes('/media/') ? 34 : 32),`${path}: ${queries.length} queries`);
    assert.ok(!queries.some(q => /FROM (audit_log|notifications|location_pings|notification_push_outbox|order_payments)\b/.test(q.sql)),path);
  }
  const before = await sample();
  t.diagnostic('/catalog/items/item_supplier: ' + before.length + ' queries, ' + before.reduce((sum, q) => sum + q.rows, 0) + ' rows');
  await database.query(`INSERT INTO orders (id,client_id,state,created_at,updated_at,position)
    SELECT 'growth_'||i,'other','draft',$1,$1,1000+i FROM generate_series(1,1000) i`, [AT]);
  assert.deepEqual(await sample(), before);
});

// Removing canonical size/tier ordering must fail even when the SQL
// planner happens to choose heap scans for both HTTP servers.
test('colour listing reads use numeric dimensions and declared tiers without changing rates or omissions', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupReadParity(database);
  const full = (await loadStore(database)).catalogItems.find(row => row.id === 'item_colour');
  const targeted = (await loadHotReadStore(database, 'clerk_client', '/catalog/items/item_colour')).catalogItems[0];
  const own = (await listOwnCatalogItems(database, { supplierId: 'replacement' })).items.find(row => row.id === 'item_colour');
  for (const item of [full, targeted, own]) {
    assert.deepEqual(item.colourPricing.sizes.map(size => size.paperSize), ['2x3.5 in', 'A4', 'A3', '20x30', '8x2 ft', '36x48', '4x8 ft']);
    assert.deepEqual(item.colourPricing.sizes.map(size => Object.entries(size.prices)), [
      [['none', 10], ['above_50', 20]],
      [['none', 0], ['above_50', 500]],
      [['monochrome', 0], ['full_colour', 2500]],
      [['none', 1000], ['up_to_25', 2000], ['up_to_50', 3000], ['above_50', 4000]],
      [['none', 600], ['above_50', 800]],
      [['none', 3000], ['up_to_25', 6000], ['up_to_50', 10000], ['above_50', 20000]],
      [['none', 200], ['above_50', 400]],
    ]);
  }
});


test('unchanged colour PATCH in shop entry order stays approved without a review notice', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupReadParity(database);
  const before = await loadStore(database);
  const notices = before.notifications.filter(row => row.type === 'catalog_review_pending').map(row => row.id);
  const api = await parityApiForTest(t, false, Date.now() + 120000);
  const result = await api('replacement', 'PATCH', '/me/catalog-items/item_colour', {
    expectedVersion: 1, description: 'Same rates, updated text', colourPricing: readParityColourPricing(),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.item.reviewStatus, 'approved');
  assert.deepEqual(result.body.item.colourPricing.sizes.map(size => size.paperSize),
    ['2x3.5 in', 'A4', 'A3', '20x30', '8x2 ft', '36x48', '4x8 ft']);
  const after = await loadStore(database);
  const item = after.catalogItems.find(row => row.id === 'item_colour');
  assert.equal(item.reviewStatus, 'approved');
  assert.equal(item.approvedSnapshot, null);
  assert.deepEqual(after.notifications.filter(row => row.type === 'catalog_review_pending').map(row => row.id), notices);
  assert.equal((await api('replacement', 'GET', '/me/catalog-items/item_colour')).body.item.reviewStatus, 'approved');
  const changedRates = readParityColourPricing();
  changedRates.sizes.find(size => size.paperSize === '20x30').prices.none = 1001;
  const changed = await api('replacement', 'PATCH', '/me/catalog-items/item_colour', {
    expectedVersion: result.body.item.version, colourPricing: changedRates,
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.item.reviewStatus, 'pending', 'a real price change must still require review');
  const revised = await loadStore(database);
  const revision = revised.catalogItems.find(row => row.id === item.id);
  assert.equal(revision.colourPricing.sizes.find(size => size.paperSize === '20x30').prices.none, 1001);
  assert.equal(revision.approvedSnapshot.item.colourPricing.sizes.find(size => size.paperSize === '20x30').prices.none, 1000);
  assert.ok(revised.notifications.filter(row => row.type === 'catalog_review_pending').length > notices.length);
});

test('pending colour revision projects legacy approved JSONB sizes and tiers canonically', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  const store = await setupReadParity(database);
  const item = store.catalogItems.find(row => row.id === 'item_colour');
  item.approvedSnapshot = listingSnapshot(store, item);
  // Old snapshots kept the shop's order; JSONB also reorders price keys.
  const sizes = item.approvedSnapshot.item.colourPricing.sizes;
  item.approvedSnapshot.item.colourPricing.sizes = readParityColourPricing().sizes
    .map(({ paperSize }) => sizes.find(size => size.paperSize === paperSize));
  item.reviewStatus = 'pending';
  item.colourPricing.sizes.find(size => size.paperSize === '20x30').prices.none = 99999;
  await database.transaction(() => saveStore(database, store));
  const snapshot = (await loadStore(database)).catalogItems.find(row => row.id === item.id).approvedSnapshot;
  const at = Date.now() + 120000;
  for (const full of [true, false]) {
    const api = await parityApiForTest(t, full, at);
    const client = await api('client', 'GET', '/catalog/items/item_colour');
    assert.equal(client.status, 200);
    assert.deepEqual(client.body.item.colourPricing.sizes.map(size => size.paperSize),
      ['2x3.5 in', 'A4', 'A3', '20x30', '8x2 ft', '36x48', '4x8 ft']);
    assert.deepEqual(client.body.item.colourPricing.sizes.find(size => size.paperSize === '20x30').offeredTiers,
      ['none', 'up_to_25', 'up_to_50', 'above_50']);
    assert.deepEqual(client.body.item.colourPricing.sizes.find(size => size.paperSize === 'A3').offeredTiers,
      ['monochrome', 'full_colour']);
    assert.ok(client.body.item.colourPricing.sizes.every(size => !Object.hasOwn(size, 'prices')));
    const own = await api('replacement', 'GET', '/me/catalog-items/item_colour');
    assert.equal(own.body.item.reviewStatus, 'pending');
    assert.equal(own.body.item.colourPricing.sizes.find(size => size.paperSize === '20x30').prices.none, 99999);
  }
  assert.deepEqual((await loadStore(database)).catalogItems.find(row => row.id === item.id).approvedSnapshot, snapshot,
    'projection must not rewrite historical snapshots');
});

test('category Browse returns the same priced boards, signed photos and approved revisions in one read', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await setup(db);
  // A personal client may also work at a shop. The index and board must use
  // the same personal visibility and pricing without loading the entire store.
  await db.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
    VALUES('supplier','client','staff','active',$1,$1)`, [AT]);
  const api = await parityApiForTest(t, false, Date.now() + 120000, { stableFixture: true, rejectFullLoad: true });
  const base = '/catalog/shops?categoryCode=marketing_collateral';
  const summaries = await api('client','GET',base);
  const included = await api('client','GET',base + '&includeBoards=true');
  assert.equal(included.status, 200);
  assert.ok(included.body.shops.length);
  assert.deepEqual(included.body.shops.map(({ services, ...summary }) => summary), summaries.body.shops);
  for (const shop of included.body.shops) {
    const board = await api('client','GET','/catalog/shops/' + shop.supplierId);
    assert.deepEqual(shop.services, board.body.shop.services);
    const items = shop.services.flatMap(service => service.items);
    assert.equal(items.length, shop.itemCount);
    assert.ok(items.every(item => item.photos.some(photo => photo.downloadUrl)));
    assert.ok(items.every(item => item.basePriceMinor !== 99999));
  }
  const store = await loadStore(db);
  const firstPage = publicSupplierShops(store, { includeBoards: true, limit: 1 });
  assert.equal(firstPage.shops.length, 1);
  assert.equal(firstPage.nextCursor, firstPage.shops[0].supplierId);
  const nextPage = publicSupplierShops(store, { includeBoards: true, limit: 1, cursor: firstPage.nextCursor });
  assert.ok(nextPage.shops[0].supplierId > firstPage.nextCursor);
  assert.ok(nextPage.shops[0].services[0].items.length);
  const filtered = await loadHotReadStore(db, 'clerk_client', '/catalog/shops', { searchParams: new URLSearchParams({ categoryCode: 'unknown' }) });
  assert.equal(filtered.catalogItems.length, 0);
  assert.ok(filtered.supplierProfiles.length, 'privacy and standing facts survive listing filtering');
});
