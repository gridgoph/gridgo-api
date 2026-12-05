import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { listingSnapshot } from '../src/catalog-review-state.js';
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
  assert.deepEqual(await ids(), [], 'Approval alone does not publish a listing');
  assert.deepEqual((await api('rider', 'GET', '/catalog/shops')).body.shops, []);
  await change(s => { s.settings.supplierOnboarding.unverifiedShopsEnabled = true; });
  assert.deepEqual(await ids(), [], 'Onboarding switches do not grant rider map approval');
  const regular = await api('admin', 'POST', '/users/supplier/verification', { status: 'approved' });
  assert.equal(regular.status, 200, JSON.stringify(regular.body));
  assert.deepEqual(await ids(), ['supplier']);
  assert.deepEqual((await read())[0], { supplierId: 'supplier', shopName: 'Fixture shop',
    shop: { lat: 7.06, lng: 125.6, label: 'Pickup' } });
  // An approved Express-only price remains eligible with price inquiries disabled.
  await change(s => {
    s.settings.expressAskPriceVisible = false;
    const service = s.supplierServices.find(row => row.supplierId === 'replacement');
    Object.assign(service, { categoryCode: 'document_publication', expressAskPriceOnly: true });
    s.catalogItems.push({ ...s.catalogItems[0], id: 'express_price', supplierId: 'replacement', supplierServiceId: service.id,
      name: 'Express documents', subcategoryCode: 'document_printing', pricingUnit: 'per_page', express: true,
      expressPricing: { a4: { bw: 200, light: 400, full: 600 } }, printLayouts: ['fit_to_paper'], templateData: { expressAskPrice: 'documents' } });
  });
  assert.deepEqual(await ids(), ['replacement', 'supplier']);
  assert.deepEqual((await api('rider', 'GET', '/catalog/shops')).body.shops.map(shop => shop.supplierId), ['supplier']);
  await change(s => { s.supplierProfiles.find(p => p.userId === 'replacement').expressEnabled = false; });
  assert.deepEqual(await ids(), ['supplier'], 'Express-only listing with delivery unavailable');
  await change(s => {
    s.supplierProfiles.find(p => p.userId === 'replacement').expressEnabled = true;
    s.catalogItems.find(item => item.id === 'express_price').reviewStatus = 'pending';
  });
  assert.deepEqual(await ids(), ['supplier'], 'An unpublished first listing is insufficient');
  await change(s => {
    s.catalogItems.find(item => item.id === 'express_price').reviewStatus = 'approved';
    const regular = s.catalogItems.find(item => item.id === 'item_supplier');
    regular.approvedSnapshot = listingSnapshot(s, regular);
    regular.reviewStatus = 'pending';
  });
  assert.deepEqual(await ids(), ['replacement', 'supplier'], 'Approved revision remains published');
  await change(s => { s.supplierProfiles.find(p => p.userId === 'replacement').isClosed = true; });
  assert.deepEqual(await ids(), ['supplier']);
  // A different signed-in rider receives an ID-free hint and re-reads the pins.
  for (const status of ['suspended', 'active', 'removed', 'active']) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const stream = await api('rider', 'GET', '/notifications/stream?role=rider', null, { stream: true, signal: controller.signal });
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader();
      const update = await api('admin', 'PATCH', '/users/supplier/account', { status, reason: 'Shop standing changed' });
      assert.equal(update.status, 200, JSON.stringify(update.body));
      let frames = '';
      while (!frames.includes('event: invalidate\ndata: {"resource":"catalog"}\n\n')) {
        const { done, value } = await reader.read();
        assert.equal(done, false, frames);
        frames += new TextDecoder().decode(value);
      }
      assert.deepEqual(await ids(), status === 'active' ? ['supplier'] : []);
    } finally { clearTimeout(timeout); controller.abort(); }
  }
  await change(s => { s.shopMoneyEvents.push({ id: 'map_debt', key: 'map-debt', kind: 'pay_request', supplierId: 'supplier',
    at: AT, data: { amountMinor: 200, deadlineAt: AT } }); });
  assert.deepEqual(await ids(), [], 'Overdue payment survives both filtered catalog and approved revision views');
  await change(s => { s.shopMoneyEvents.push({ id: 'map_paid', key: 'map-paid', kind: 'pay_confirmed', supplierId: 'supplier',
    at: AT, data: { requestId: 'map_debt' } }); });
  assert.deepEqual(await ids(), ['supplier']);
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

test('rider map pages keep supplier ID order across ineligible candidate windows', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const expected = [];
  await setupVerification(db, s => {
    // Copy complete storefronts; a whole SQL window passes the cheap checks but lacks a live service.
    for (let i = 0; i < 45; i++) {
      const id = 'map_' + String(i).padStart(2, '0');
      const eligible = i < 19 || i >= 41;
      if (eligible) expected.push(id);
      const user = s.users.find(u => u.id === 'replacement');
      s.users.push({ ...user, id, clerkUserId: 'clerk_' + id, email: id + '@example.invalid' });
      s.userRoleMemberships.push({ userId: id, role: 'supplier', createdAt: AT });
      s.approvalCases.push({ ...s.approvalCases.find(r => r.userId === 'replacement'), id: 'case_' + id, userId: id });
      s.supplierProfiles.push({ ...s.supplierProfiles[1], userId: id });
      s.supplierServices.push({ ...s.supplierServices[1], id: 'service_' + id, supplierId: id, state: eligible ? 'live' : 'suspended' });
      s.supplierServiceFileFormats.push({ supplierServiceId: 'service_' + id, formatCode: 'pdf' });
      s.catalogItems.push({ ...s.catalogItems[1], id: 'item_' + id, supplierId: id, supplierServiceId: 'service_' + id });
      s.files.push({ ...s.files[1], fileId: 'photo_' + id, ownerId: id, objectKey: 'private/' + id });
      s.catalogItemPhotos.push({ catalogItemId: 'item_' + id, fileId: 'photo_' + id, sortOrder: 0, createdAt: AT });
    }
  });
  expected.push('replacement');
  const api = await apiForTest(t, domainClockEnv(AT));
  const path = '/catalog/shops?view=rider-map';
  const first = await api('rider', 'GET', path);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.shops.length, 20);
  assert.ok(first.body.nextCursor);
  const second = await api('rider', 'GET', path + '&cursor=' + encodeURIComponent(first.body.nextCursor));
  assert.equal(second.status, 200);
  assert.equal(second.body.nextCursor, null);
  assert.deepEqual([...first.body.shops, ...second.body.shops].map(shop => shop.supplierId), expected);
});
