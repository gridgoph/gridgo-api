import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { setupVerification } from './fixtures/supplier-verification.js';

test('rider map reads live regular and Express storefronts under rider visibility', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupVerification(db, store => {
    store.taxonomy = defaultTaxonomy();
    store.settings.supplierOnboarding = { autoApproveDocuments: true, unverifiedShopsEnabled: false };
    store.settings.expressAskPriceVisible = true;
    store.supplierSignups = [{ clerkUserId: 'clerk_supplier', supplierId: 'supplier', version: 1, updatedAt: AT,
      steps: { prints: { documents: { pricesMinor: { a4: { bw: 200 } } } }, finish: { at: AT } } }];
    store.files.push({ ...store.files[0], fileId: 'qr', purpose: 'supplier_payout_qr', objectKey: 'qr' });
    store.supplierPayoutAccounts.push({ supplierId: 'supplier', provider: 'gcash', accountName: 'Shop',
      accountNumber: '09171234567', qrFileId: 'qr', version: 1, updatedAt: AT });
    // The second storefront can receive an Express inquiry with no listing.
    store.catalogItems = store.catalogItems.filter(item => item.supplierId !== 'replacement');
    store.catalogItemPhotos = store.catalogItemPhotos.filter(photo => photo.catalogItemId !== 'item_replacement');
    store.approvalCases.find(row => row.userId === 'replacement').status = 'pending';
    store.supplierProfiles[1].mapVisibility = { clients: false, shops: false, riders: true, version: 1 };
  });
  const api = await apiForTest(t, domainClockEnv(AT));
  const path = '/catalog/shops?view=rider-map';
  const read = async () => {
    const res = await api('rider', 'GET', path);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.shops;
  };
  const ids = async () => (await read()).map(shop => shop.supplierId);
  const change = fn => db.transaction(async () => {
    const store = await loadStore(db);
    fn(store);
    await saveStore(db, store);
  });
  assert.equal((await api(null, 'GET', path)).status, 401);
  assert.equal((await api('client', 'GET', path)).status, 403);
  assert.deepEqual(await ids(), []);
  const approval = await api('admin', 'POST', '/users/replacement/verification', { status: 'approved' });
  assert.equal(approval.status, 200, JSON.stringify(approval.body));
  assert.deepEqual(await ids(), ['replacement']);
  assert.deepEqual((await api('rider', 'GET', '/catalog/shops')).body.shops, []);
  await change(s => { s.settings.supplierOnboarding.unverifiedShopsEnabled = true; });
  assert.deepEqual(await ids(), ['replacement', 'supplier']);
  assert.deepEqual((await read())[1], { supplierId: 'supplier', shopName: 'Fixture shop',
    shop: { lat: 7.06, lng: 125.6, label: 'Pickup' } });
  // An approved Express-only price remains eligible with price inquiries disabled.
  await change(s => {
    s.settings.expressAskPriceVisible = false;
    const service = s.supplierServices.find(row => row.supplierId === 'replacement');
    Object.assign(service, { categoryCode: 'document_publication', expressAskPriceOnly: true });
    s.catalogItems.push({ ...s.catalogItems[0], id: 'express_price', supplierId: 'replacement', supplierServiceId: service.id,
      name: 'Express documents', subcategoryCode: 'document_printing', pricingUnit: 'per_page', express: true,
      printLayouts: ['fit_to_paper'], templateData: { expressAskPrice: 'documents' } });
  });
  assert.deepEqual(await ids(), ['replacement', 'supplier']);
  assert.deepEqual((await api('rider', 'GET', '/catalog/shops')).body.shops.map(shop => shop.supplierId), ['supplier']);
  await change(s => { s.supplierProfiles.find(p => p.userId === 'replacement').isClosed = true; });
  assert.deepEqual(await ids(), ['supplier']);
  const removed = await api('admin', 'PATCH', '/users/supplier/account', { status: 'removed', reason: 'Shop retired' });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(await ids(), []);
  const restored = await api('admin', 'PATCH', '/users/supplier/account', { status: 'active', reason: 'Shop restored' });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  await change(s => { s.supplierProfiles.find(p => p.userId === 'supplier').mapVisibility =
    { clients: true, shops: true, riders: false, version: 1 }; });
  assert.deepEqual(await ids(), []);
  await change(s => {
    const profile = s.supplierProfiles.find(p => p.userId === 'replacement');
    profile.isClosed = false;
    profile.homePrinter = { startedAt: AT, barangay: 'Private district' };
  });
  assert.deepEqual(await read(), []);
});
