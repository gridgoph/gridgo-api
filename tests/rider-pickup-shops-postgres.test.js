import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, readRiderPickupPage, saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { listingSnapshot } from '../src/catalog-review-state.js';
import { instrument } from './fixtures/order-reads.js';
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
  const ids = async () => (await read()).map(shop => shop.supplierId).sort();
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
  async function patchAndObserve(resource, change, expected) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const stream = await api('rider', 'GET', '/notifications/stream?role=rider', null, { stream: true, signal: controller.signal });
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader();
      const update = await api('admin', 'PATCH', '/users/supplier/' + resource, change);
      assert.equal(update.status, 200, JSON.stringify(update.body));
      let frames = '';
      while (!frames.includes('event: invalidate\ndata: {"resource":"catalog"}\n\n')) {
        const { done, value } = await reader.read();
        assert.equal(done, false, frames);
        frames += new TextDecoder().decode(value);
      }
      assert.deepEqual(await ids(), expected);
    } finally { clearTimeout(timeout); controller.abort(); }
  }
  for (const status of ['suspended', 'active', 'removed', 'active']) {
    await patchAndObserve('account', { status, reason: 'Shop standing changed' }, status === 'active' ? ['supplier'] : []);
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
  await change(s => { s.supplierProfiles.find(p => p.userId === 'supplier').mapVisibility.riders = true; });
  assert.deepEqual(await ids(), ['supplier']);
  await patchAndObserve('role', { role: 'client' }, []);
  // A stale legacy primary role selects "rider" implicitly even after membership removal.
  await db.query("DELETE FROM user_role_memberships WHERE user_id='rider' AND role='rider'");
  for (const headers of [{}, { 'X-GRIDGO-Role': 'rider' }]) {
    assert.equal((await api('rider', 'GET', path, null, { headers })).status, 403);
  }
});

test('Express-only rider pins require an orderable paper price and time to finish and dispatch', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupVerification(db, s => {
    s.taxonomy = defaultTaxonomy();
    s.settings.operatingHours.schedule.week = [{ weekday: 1, opensMinute: 480, closesMinute: 22 * 60 }];
    const profile = s.supplierProfiles.find(p => p.userId === 'replacement');
    profile.availability = { nightJobs: 'until_23' };
    const service = s.supplierServices.find(row => row.supplierId === 'replacement');
    Object.assign(service, { categoryCode: 'document_publication', expressAskPriceOnly: true });
    const item = s.catalogItems.find(row => row.supplierId === 'replacement');
    Object.assign(item, { subcategoryCode: 'document_printing', pricingUnit: 'per_page', express: true,
      basePriceMinor: 0, printLayouts: ['fit_to_paper'], templateData: { expressAskPrice: 'documents' } });
  });
  const pins = async time => {
    const measured = instrument(db);
    const result = await readRiderPickupPage(measured.db, { id: 'rider', role: 'rider' }, null, '2026-10-05T' + time + ':00+08:00');
    assert.ok(measured.queries.length <= 35, 'Queue facts stay inside the per-page query budget');
    return result.shops.map(shop => shop.supplierId);
  };
  assert.deepEqual(await pins('19:00'), [], 'Published, but no standard paper has an orderable price');
  await db.query("UPDATE supplier_catalog_items SET base_price_minor=100 WHERE id='item_replacement'");
  assert.deepEqual(await pins('19:00'), ['replacement'], 'Two hours of work finish at 21:00 before both cutoffs');
  assert.deepEqual(await pins('20:15'), [], 'The shop can finish by 23:00, but riders stop at 22:00');
  await db.query("UPDATE supplier_profiles SET availability=jsonb_build_object('nightJobs','until_21') WHERE user_id='replacement'");
  assert.deepEqual(await pins('19:15'), [], 'Riders are available, but the job would finish after the shop closes');
  await db.query("UPDATE supplier_profiles SET availability=jsonb_build_object('nightJobs','until_23') WHERE user_id='replacement'");
  await db.query("UPDATE order_jobs SET supplier_id='replacement' WHERE id='job'");
  assert.deepEqual(await pins('19:00'), [], 'Work assigned to this shop through a job consumes the remaining rider window');
  await db.query("UPDATE order_jobs SET supplier_id='supplier' WHERE id='job'");
  assert.deepEqual(await pins('19:00'), ['replacement'], 'Moving the queued work restores this pin');
});

test('sparse rider map pages keep excluded IDs private and use one fixed query budget', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const expected = [];
  await setupVerification(db, s => {
    // Copy complete storefronts; a whole SQL window passes the cheap checks but lacks a live service.
    for (let i = 0; i < 45; i++) {
      const id = 'map_' + String(i).padStart(2, '0');
      const eligible = i === 44;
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
  // Make sparsity deterministic while retaining the production UUID keyset.
  await db.query(`UPDATE supplier_profiles SET rider_map_key =
    ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
    FROM (SELECT user_id, row_number() OVER (ORDER BY user_id COLLATE "C") n FROM supplier_profiles) ranks
    WHERE supplier_profiles.user_id=ranks.user_id`);
  expected.push('replacement');
  const api = await apiForTest(t, domainClockEnv(AT));
  const path = '/catalog/shops?view=rider-map';
  const found = [];
  const continuations = [];
  let cursor = null;
  for (let page = 0; page < 3; page++) {
    const response = await api('rider', 'GET', path + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const measured = instrument(db);
    const rawCursor = cursor && Buffer.from(cursor, 'base64url').toString();
    const result = await readRiderPickupPage(measured.db, { id: 'rider', role: 'rider' }, rawCursor, AT);
    assert.deepEqual(result.shops, response.body.shops);
    assert.ok(measured.queries.length <= 35, `queries per request: ${measured.queries.length}`);
    const windows = measured.queries.filter(q => q.sql.includes('ORDER BY rider_map_key LIMIT'));
    assert.equal(windows.length, 1);
    assert.ok(windows[0].rows <= 21, 'At most 20 candidates and one lookahead');
    found.push(...response.body.shops.map(shop => shop.supplierId));
    cursor = response.body.nextCursor;
    if (page < 2) {
      continuations.push(cursor);
      assert.deepEqual(response.body.shops, []);
      assert.match(Buffer.from(cursor, 'base64url').toString(), /^[0-9a-f-]{36}$/);
    }
  }
  assert.equal(cursor, null);
  assert.deepEqual(found, expected);
  const invalid = Buffer.from('map_19').toString('base64url');
  assert.equal((await api('rider', 'GET', path + '&cursor=' + invalid)).status, 400);
  await db.query("DELETE FROM user_role_memberships WHERE user_id='rider' AND role='rider'");
  const resumed = await api('rider', 'GET', path + '&cursor=' + encodeURIComponent(continuations[0]));
  assert.equal(resumed.status, 403, 'A continuation does not retain revoked access');
});
