import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { DEFAULT_SERVICE_FEE_SCHEDULE, serviceFeeMoney } from '../src/service-fee.js';
import {
  calculateScanCopyPrice,
  scanCopySweepDue,
  sweepScanCopyLifecycle,
  widthFitsScanner,
} from '../src/scan-copy.js';
import { createPayoutMilestones } from '../src/operational-model.js';
import { fixture, AT, id } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import { resetDatabase } from './fixtures/reset-database.js';

const skip = !process.env.DATABASE_URL;
const ok = (response, expected = 200) => {
  assert.equal(response.status, expected, JSON.stringify(response.body));
  return response.body;
};

async function setup(t, configure = () => {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  store.settings.serviceFeeSchedule = structuredClone(DEFAULT_SERVICE_FEE_SCHEDULE);
  store.settings.scanAndCopy = { enabled: false, minimumScanFeeMinor: 500 };
  for (const key of ['orders', 'orderJobs', 'orderLineItems', 'orderLineItemOptions', 'orderInvoices']) store[key] = [];

  // Seed two Add products services (documents + plans) with Scan & Copy OFF initially
  store.addProductsServices = [
    { id: 'svc_docs', subcategoryCode: 'document_printing', active: true, status: 'open', name: 'Documents', sortOrder: 1, version: 1, scanAndCopyEnabled: false },
    { id: 'svc_plans', subcategoryCode: 'blueprint_cad_plotting', active: true, status: 'open', name: 'Plans', sortOrder: 2, version: 1, scanAndCopyEnabled: false },
  ];

  // Ensure both shops have open schedules, live services, and live approved listings for documents and plans
  const fullWeek = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 0, closesMinute: 1440 }));
  for (const shopId of ['supplier', 'replacement']) {
    const profile = store.supplierProfiles.find((p) => p.userId === shopId);
    profile.schedule = { utcOffsetMinutes: 480, week: fullWeek, closures: [] };
    profile.isClosed = false;
    profile.shopName = shopId === 'supplier' ? 'Wide Format Print Hub' : 'Small Desk Copy Shop';
    profile.shop = shopId === 'supplier'
      ? { lat: 7.0644, lng: 125.6078, label: 'Ground floor, Sample St., Davao City' }
      : { lat: 7.0650, lng: 125.6080, label: '2nd floor, Small St., Davao City' };

    const docServiceId = `svc_${shopId}_docs`;
    const planServiceId = `svc_${shopId}_plans`;
    store.supplierServices.push(
      { id: docServiceId, supplierId: shopId, categoryCode: 'document_publication', state: 'live', referenceRateMinor: 300, turnaroundHours: 2, turnaroundMinutes: 120, pricingBasis: 'per_page', version: 1, createdAt: AT, updatedAt: AT },
      { id: planServiceId, supplierId: shopId, categoryCode: 'specialized_prototyping', state: 'live', referenceRateMinor: 2500, turnaroundHours: 2, turnaroundMinutes: 120, pricingBasis: 'per_unit', version: 1, createdAt: AT, updatedAt: AT },
    );
    store.supplierServiceFileFormats.push(
      { supplierServiceId: docServiceId, formatCode: 'pdf' },
      { supplierServiceId: planServiceId, formatCode: 'pdf' },
    );
    store.catalogItems.push(
      {
        id: `item_${shopId}_doc`, supplierId: shopId, supplierServiceId: docServiceId, subcategoryCode: 'document_printing',
        name: 'Document printing', description: 'Docs', basePriceMinor: 300, pricingUnit: 'per_page', turnaroundMode: 'override', turnaroundHours: 2, turnaroundMinutes: 120,
        active: true, reviewStatus: 'approved', express: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT,
        expressPricing: { a4: { bw: 300, light: 500, full: 700 }, a3: { bw: 600, light: 900, full: 1200 } },
      },
      {
        id: `item_${shopId}_plan`, supplierId: shopId, supplierServiceId: planServiceId, subcategoryCode: 'blueprint_cad_plotting',
        name: 'Plan plotting', description: 'Plans', basePriceMinor: 4000, pricingUnit: 'per_unit', turnaroundMode: 'override', turnaroundHours: 2, turnaroundMinutes: 120,
        active: true, reviewStatus: 'approved', express: true, sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT,
        expressPricing: { plans: { whiteprint: { a1: { bw: 4000, colour: 6000 }, '20x30': { bw: 3500, colour: 5500 }, '24x36': { bw: 4500, colour: 6500 } } } },
      },
    );
    for (const suffix of ['doc', 'plan']) {
      const pid = `photo_${shopId}_${suffix}`;
      store.files.push({
        fileId: pid, ownerId: shopId, purpose: 'catalog_item_photo',
        originalFilename: `${suffix}.png`, declaredContentType: 'image/png', detectedContentType: 'image/png',
        size: 1024, state: 'ready', objectKey: `private/${pid}.png`, createdAt: AT, references: [],
      });
      store.catalogItemPhotos.push({ catalogItemId: `item_${shopId}_${suffix}`, fileId: pid, sortOrder: 0, createdAt: AT });
    }
  }

  // Add a staff member to `supplier` to test shop-team permissions
  store.users.push({ id: 'shop_staff', clerkUserId: 'clerk_shop_staff', role: 'supplier', name: 'Counter Staff', email: 'staff@shop.test', accountStatus: 'active', verificationStatus: 'approved', createdAt: AT });
  store.userRoleMemberships.push({ userId: 'shop_staff', role: 'supplier', status: 'active', createdAt: AT, updatedAt: AT });
  store.shopMemberships.push(
    { shopId: 'supplier', userId: 'supplier', role: 'owner', status: 'active', createdAt: AT, updatedAt: AT },
    { shopId: 'supplier', userId: 'shop_staff', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT },
  );

  // Ready payment proof files owned by client
  for (let i = 1; i <= 5; i += 1) {
    store.files.push({
      fileId: `file_pay_${i}`, ownerId: 'client', purpose: 'payment_proof',
      originalFilename: `receipt_${i}.png`, declaredContentType: 'image/png', detectedContentType: 'image/png',
      size: 1024, state: 'ready', objectKey: `private/pay_${i}.png`, createdAt: AT, references: [],
    });
  }
  // Delivery photo & acknowledgement signature for rider delivery tests
  store.files.push(
    { fileId: 'file_delivery_1', ownerId: 'rider', purpose: 'delivery_photo', originalFilename: 'deliv.jpg', declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', size: 1024, state: 'ready', objectKey: 'private/deliv.jpg', createdAt: AT, references: [] },
    { fileId: 'file_scan_1', ownerId: 'supplier', purpose: 'scan_copy_scan', originalFilename: 'scan.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', size: 2048, state: 'ready', objectKey: 'private/scan.pdf', createdAt: AT, references: [] },
    { fileId: 'file_refund_qr', ownerId: 'client', purpose: 'refund_qr', originalFilename: 'qr.png', declaredContentType: 'image/png', detectedContentType: 'image/png', size: 1024, state: 'ready', objectKey: 'private/qr.png', createdAt: AT, references: [] },
  );

  configure(store);
  await db.transaction(() => saveStore(db, store));
  return { db, api: await apiForTest(t) };
}

test('pure price formula and width fit rules', () => {
  assert.equal(widthFitsScanner(210, 'a4'), true);
  assert.equal(widthFitsScanner(210, 'a3'), false);
  assert.equal(widthFitsScanner(297, 'a3'), true);
  assert.equal(widthFitsScanner(297, 'a1'), false);
  assert.equal(widthFitsScanner(594, 'a1'), true);
  assert.equal(widthFitsScanner(594, '24x36'), false);
  assert.equal(widthFitsScanner(610, '24x36'), true);
  assert.equal(widthFitsScanner(610, 'other', 500), true);
  assert.equal(widthFitsScanner(610, 'other', 700), false);

  // 3 sheets A1 @ PHP 20 scan/sheet (2000), 2 copies @ PHP 40 print/sheet (4000)
  // scan = 6000, prints = 6 * 4000 = 24000, shop subtotal = 30000
  // usual GRIDGO fee (v2 brackets, 45% on first PHP 2,000) = 13500
  const priced = calculateScanCopyPrice({
    scanFeePerSheetMinor: 2000,
    printUnitPriceMinor: 4000,
    sheets: 3,
    copies: 2,
    settings: { serviceFeeSchedule: DEFAULT_SERVICE_FEE_SCHEDULE },
    at: AT,
    deliveryFeeMinor: 8900,
  });
  assert.equal(priced.totalPrints, 6);
  assert.equal(priced.scanTotalMinor, 6000);
  assert.equal(priced.printTotalMinor, 24000);
  assert.equal(priced.supplierSubtotalMinor, 30000);
  assert.equal(priced.serviceFeeMinor, serviceFeeMoney(30000, DEFAULT_SERVICE_FEE_SCHEDULE).grossServiceFeeMinor);
  assert.equal(priced.serviceFeeMinor, 13500);
  assert.equal(priced.serviceFeeSchedule.version, 2);
  assert.equal(priced.clientItemSubtotalMinor, 43500);
  assert.equal(priced.totalMinor, 52400);
});

test('paper configuration requires current membership even with no role header and the switch off', { skip }, async (t) => {
  const { api } = await setup(t, store => {
    for (const row of store.userRoleMemberships) {
      if (['ops', 'admin'].includes(row.userId)) row.role = 'client';
      if (row.userId === 'other') row.role = 'rider';
    }
    store.users.find(row => row.id === 'rider').role = 'supplier';
  });
  const path = '/ops/scan-copy/services';
  for (const actor of ['ops', 'admin']) {
    for (const resource of [path, '/ops/scan-copy/orders', '/ops/shops/supplier/scan-copy-services']) {
      ok(await api(actor, 'GET', resource), 403);
    }
    ok(await api(actor, 'PATCH', path + '/svc_docs', {
      expectedVersion: 1, scanAndCopyEnabled: true, reason: 'Check service membership',
    }), 403);
  }
  ok(await api('rider', 'GET', '/me/scan-copy-services'), 403);
  ok(await api('rider', 'PUT', '/me/scan-copy-services/svc_replacement_docs', {}), 403);
  ok(await api('other', 'POST', '/scan-copy/shops', {}), 403);
  ok(await api('other', 'POST', '/scan-copy/orders', {}), 403);
  ok(await api('supplier', 'GET', '/me/scan-copy-services'));
});

test('switch off leaves client routes 404, admin/shop config enforces minimum scan fee & width filter', { skip }, async (t) => {
  const { api } = await setup(t);

  // Switch defaults to OFF
  const settings0 = ok(await api('client', 'GET', '/settings'));
  assert.deepEqual(settings0.settings.scanAndCopy, { enabled: false, minimumScanFeeMinor: 500 });

  // Client routes return 404 while switch is off
  assert.equal((await api('client', 'POST', '/scan-copy/shops', {
    originalSize: 'a1', sheets: 3, copies: 1, location: { lat: 7.064, lng: 125.607 },
  })).status, 404);
  assert.equal((await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 3, copies: 1, location: { lat: 7.064, lng: 125.607 },
  })).status, 404);

  // Non-super-admin cannot change settings.scanAndCopy
  assert.equal((await api('ops', 'PATCH', '/settings', {
    expectedVersion: settings0.version, reason: 'try enable', scanAndCopy: { enabled: true },
  })).status, 403);

  // Super Admin raises minimumScanFeeMinor to 1000 (PHP 10) and enables scanAndCopy
  const updatedSettings = ok(await api('admin', 'PATCH', '/settings', {
    expectedVersion: settings0.version,
    reason: 'Enable Scan and copy with PHP 10 min scan fee',
    scanAndCopy: { enabled: true, minimumScanFeeMinor: 1000 },
  }));
  assert.deepEqual(updatedSettings.settings.scanAndCopy, { enabled: true, minimumScanFeeMinor: 1000 });

  // Admin enables Scan & Copy on Documents & Plans services
  const opsServices = ok(await api('ops', 'GET', '/ops/scan-copy/services'));
  assert.equal(opsServices.services.length, 2);
  assert.equal(opsServices.services[0].scanAndCopyEnabled, false);
  ok(await api('admin', 'PATCH', '/ops/scan-copy/services/svc_docs', {
    expectedVersion: 1, scanAndCopyEnabled: true, reason: 'Allow documents scan & copy',
  }));
  ok(await api('admin', 'PATCH', '/ops/scan-copy/services/svc_plans', {
    expectedVersion: 1, scanAndCopyEnabled: true, reason: 'Allow plans scan & copy',
  }));

  // Shop staff cannot edit Scan & Copy service settings (owner/manager only)
  assert.equal((await api('shop_staff', 'PUT', '/me/scan-copy-services/svc_supplier_plans', {
    enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 2000 },
  }, { headers: { 'x-gridgo-shop-id': 'supplier' } })).status, 403);

  // Below minimum scan fee refused
  const lowFee = await api('supplier', 'PUT', '/me/scan-copy-services/svc_supplier_plans', {
    enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 900 },
  });
  assert.equal(lowFee.status, 400);
  assert.equal(lowFee.body.error, 'scan_fee_below_minimum');

  // Fee for size wider than maxScanWidthMm refused
  const tooWide = await api('replacement', 'PUT', '/me/scan-copy-services/svc_replacement_docs', {
    enabled: true, maxScanWidthMm: 210, scanFeesMinor: { a4: 1000, a3: 1500 },
  });
  assert.equal(tooWide.status, 400);
  assert.equal(tooWide.body.error, 'scan_fee_exceeds_max_width');

  // Wide shop configures A4/A3 (297mm) on docs and A1/20x30/24x36 (610mm) on plans
  ok(await api('supplier', 'PUT', '/me/scan-copy-services/svc_supplier_docs', {
    enabled: true, maxScanWidthMm: 297, scanFeesMinor: { a4: 1000, a3: 1500, other: 1200 },
  }));
  ok(await api('supplier', 'PUT', '/me/scan-copy-services/svc_supplier_plans', {
    enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 2000, '20x30': 1800, '24x36': 2500 },
  }));

  // Small shop configures A4-only (210mm)
  ok(await api('replacement', 'PUT', '/me/scan-copy-services/svc_replacement_docs', {
    enabled: true, maxScanWidthMm: 210, scanFeesMinor: { a4: 1000 },
  }));

  // Client searches for A4 -> both shops match
  const a4Shops = ok(await api('client', 'POST', '/scan-copy/shops', {
    originalSize: 'a4', sheets: 5, copies: 2, printPaper: 'a4', colour: 'bw',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
  }));
  assert.equal(a4Shops.shops.length, 2);
  assert.equal(a4Shops.badge, 'DROP-OFF');
  // Client card never leaks raw shop payout / scan fee
  assert.equal(a4Shops.shops[0].quote.scanFeePerSheetMinor, undefined);
  assert.equal(a4Shops.shops[0].quote.supplierSubtotalMinor, undefined);
  // 5 sheets * 1000 + 10 prints * 300 = 8000; + 45% fee (3600) = 11600
  assert.equal(a4Shops.shops[0].quote.totalMinor, 11600);

  // Client searches for A1 -> ONLY Wide Format shop (610mm) matches
  const a1Shops = ok(await api('client', 'POST', '/scan-copy/shops', {
    originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1', colour: 'bw',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
  }));
  assert.equal(a1Shops.shops.length, 1);
  assert.equal(a1Shops.shops[0].supplierId, 'supplier');
  // 3 * 2000 + 3 * 4000 = 18000; + 45% (8100) = 26100
  assert.equal(a1Shops.shops[0].quote.totalMinor, 26100);

  // Disabling Admin per-service switch removes plan shops immediately
  ok(await api('admin', 'PATCH', '/ops/scan-copy/services/svc_plans', {
    expectedVersion: 2, scanAndCopyEnabled: false, reason: 'Pause plans scan & copy',
  }));
  const a1AfterOff = ok(await api('client', 'POST', '/scan-copy/shops', {
    originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1', colour: 'bw',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
  }));
  assert.equal(a1AfterOff.shops.length, 0);
});

test('full pickup lifecycle: booking (never Express), drop-off code privacy, Original received, Original returned gate, scan deletion & admin filter', { skip }, async (t) => {
  const { db, api } = await setup(t, (store) => {
    store.settings.scanAndCopy = { enabled: true, minimumScanFeeMinor: 500 };
    store.addProductsServices.forEach((s) => { s.scanAndCopyEnabled = true; });
    store.supplierScanCopyServices = [{
      id: 'scsvc_1', supplierId: 'supplier', supplierServiceId: 'svc_supplier_plans',
      enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 2000, '20x30': 1800, '24x36': 2500 },
      version: 1, createdAt: AT, updatedAt: AT,
    }];
  });

  // Cash payment is refused
  const cashAttempt = await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    payment: { method: 'cash' },
  });
  assert.equal(cashAttempt.status, 409);
  assert.equal(cashAttempt.body.error, 'scan_copy_online_payment_required');

  // Stale expectedTotalMinor is refused
  const staleQuote = await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    expectedTotalMinor: 99999,
    payment: { method: 'qr_manual', reference: 'GCASH-1001', proofFileId: 'file_pay_1', walletProvider: 'GCash' },
  });
  assert.equal(staleQuote.status, 409);
  assert.equal(staleQuote.body.error, 'scan_copy_price_changed');

  // Valid order creation with Idempotency-Key
  const payload = {
    supplierId: 'supplier', originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    expectedTotalMinor: 26100,
    payment: { method: 'qr_manual', reference: 'GCASH-1001', proofFileId: 'file_pay_1', walletProvider: 'GCash' },
  };
  const created = ok(await api('client', 'POST', '/scan-copy/orders', payload, { key: 'idem-sc-1' }), 201);
  const replay = ok(await api('client', 'POST', '/scan-copy/orders', payload, { key: 'idem-sc-1' }), 201);
  assert.equal(replay.order.id, created.order.id);
  // A different request cannot use that order's receipt file or reference.
  for (const [proofFileId, reference, code] of [['file_pay_1', 'GCASH-1002', 'payment_proof_already_used'],
    ['file_pay_2', 'gcash-1001', 'payment_reference_already_used']]) {
    const reused = await api('client', 'POST', '/scan-copy/orders', { ...payload, payment: { ...payload.payment, proofFileId, reference } });
    assert.equal(reused.status, 409);
    assert.equal(reused.body.error, code);
  }
  const orderId = created.order.id;

  // Never Express, no drop-off code until payment confirmed
  assert.equal(created.order.orderType, 'scan_copy');
  assert.equal(created.order.expressOrder, undefined);
  assert.equal(created.order.shopAcceptance, undefined);
  assert.equal(created.order.scanCopy.status, 'awaiting_payment');
  assert.equal(created.order.scanCopy.dropOffCode, null);

  // Operations confirms initial payment -> 4-digit code issued, moves to payment_authorized
  const confirmed = ok(await api('ops', 'POST', `/orders/${orderId}/payments/initial/confirm`, { note: 'Verified' }));
  assert.equal(confirmed.order.state, 'payment_authorized');
  assert.equal(confirmed.order.scanCopy.status, 'awaiting_dropoff');
  assert.match(confirmed.order.scanCopy.dropOffCode, /^\d{4}$/);
  const code = confirmed.order.scanCopy.dropOffCode;

  // Client sees 4-digit code and shop address/hours/location (not GRIDGO Office!)
  const clientView = ok(await api('client', 'GET', `/orders/${orderId}`)).order;
  assert.equal(clientView.scanCopy.dropOffCode, code);
  assert.equal(clientView.scanCopy.shop.name, 'Wide Format Print Hub');
  assert.equal(clientView.pickup.label, 'Ground floor, Sample St., Davao City');
  assert.equal(clientView.scanCopy.steps[0].status, 'done');
  assert.equal(clientView.scanCopy.steps[1].status, 'current');

  // Shop sees PAPER ORIGINAL ticket label, NEVER sees unverified dropOffCode!
  const shopView = ok(await api('supplier', 'GET', `/orders/${orderId}`)).order;
  assert.equal(shopView.scanCopy.ticketLabel, 'PAPER ORIGINAL');
  assert.equal(shopView.scanCopy.dropOffCode, undefined);

  // Shop cannot transition to production before entering drop-off code
  assert.equal((await api('supplier', 'POST', `/orders/${orderId}/transition`, { state: 'production' })).body.error, 'scan_copy_original_not_received');

  // Wrong drop-off code fails (and 5 wrong attempts locks!)
  const wrongCode = code === '0000' ? '1111' : '0000';
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await api('shop_staff', 'POST', `/orders/${orderId}/scan-copy/original-received`,
      { dropOffCode: wrongCode }, { headers: { 'x-gridgo-shop-id': 'supplier' } })).status, 409);
  }
  const fifth = await api('shop_staff', 'POST', `/orders/${orderId}/scan-copy/original-received`,
    { dropOffCode: wrongCode }, { headers: { 'x-gridgo-shop-id': 'supplier' } });
  assert.equal(fifth.status, 409);
  assert.ok(fifth.body.retryAfter);
  const locked = await api('shop_staff', 'POST', `/orders/${orderId}/scan-copy/original-received`,
    { dropOffCode: code }, { headers: { 'x-gridgo-shop-id': 'supplier' } });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error, 'scan_copy_dropoff_code_locked');

  // Clear cooldown in DB to test successful Original received with ready time starting from drop-off
  await db.transaction(async () => {
    const s = await loadStore(db);
    const o = s.orders.find((row) => row.id === orderId);
    delete o.scanCopy.dropOffCodeRetryAfter;
    o.scanCopy.dropOffCodeFailedAttempts = 0;
    // Attach a shop scan file to verify deletion on close
    const scanFile = s.files.find((f) => f.fileId === 'file_scan_1');
    scanFile.references.push({ type: 'order', id: orderId, field: 'scan_copy_scan' });
    await saveStore(db, s);
  });

  // Staff enters correct code and sets readyInMinutes: 90 -> starts ready time & production
  const received = ok(await api('shop_staff', 'POST', `/orders/${orderId}/scan-copy/original-received`,
    { dropOffCode: code, readyInMinutes: 90 }, { headers: { 'x-gridgo-shop-id': 'supplier' } }));
  assert.equal(received.order.state, 'production');
  assert.equal(received.order.scanCopy.status, 'scanning_and_printing');
  assert.ok(received.order.scanCopy.originalReceivedAt);
  assert.ok(received.order.readyBy);

  // Shop marks ready for pickup
  const ready = ok(await api('shop_staff', 'POST', `/orders/${orderId}/scan-copy/ready`, {}, { headers: { 'x-gridgo-shop-id': 'supplier' } }));
  assert.equal(ready.order.state, 'ready_for_dispatch');
  assert.equal(ready.order.scanCopy.status, 'ready_for_pickup');

  // Handover WITHOUT Original returned ticked is REFUSED
  const noReturn = await api('shop_staff', 'POST', `/orders/${orderId}/scan-copy/handover`,
    { originalReturned: false }, { headers: { 'x-gridgo-shop-id': 'supplier' } });
  assert.equal(noReturn.status, 409);
  assert.equal(noReturn.body.error, 'scan_copy_original_return_required');

  // Handover WITH Original returned ticked succeeds
  const handed = ok(await api('shop_staff', 'POST', `/orders/${orderId}/scan-copy/handover`,
    { originalReturned: true }, { headers: { 'x-gridgo-shop-id': 'supplier' } }));
  assert.equal(handed.order.state, 'issue_window_open');
  assert.equal(handed.order.scanCopy.originalReturned, true);
  assert.equal(handed.order.scanCopy.originalReturnMethod, 'counter');

  // Client confirms -> order closes -> scan automatically marked deleted & scan file queued delete_pending
  const closed = ok(await api('client', 'POST', `/orders/${orderId}/confirm`, {}));
  assert.equal(closed.order.state, 'completed');
  assert.ok(closed.order.scanCopy.scanDeletedAt);

  // Shop confirms local scan deletion
  const scanConfirmed = ok(await api('supplier', 'POST', `/orders/${orderId}/scan-copy/confirm-scan-deleted`, {}));
  assert.ok(scanConfirmed.order.scanCopy.shopConfirmedScanDeletedAt);

  const saved = await loadStore(db);
  assert.equal(saved.files.find((f) => f.fileId === 'file_scan_1').state, 'delete_pending');
  assert.ok(saved.notifications.some((n) => n.orderId === orderId && n.type === 'scan_copy_delete_scan' && n.userId === 'supplier'));

  // Admin paperOriginal filter
  const onlyPaper = ok(await api('ops', 'GET', '/orders?paperOriginal=true'));
  assert.equal(onlyPaper.orders.length, 1);
  assert.equal(onlyPaper.orders[0].id, orderId);
  const nonPaper = ok(await api('ops', 'GET', '/orders?paperOriginal=false'));
  assert.equal(nonPaper.orders.length, 0);
  const opsIndex = ok(await api('ops', 'GET', '/ops/scan-copy/orders'));
  assert.equal(opsIndex.orders.length, 1);
});

test('counter size/sheet correction: price UP requires client approval + top-up payment before scanning; price DOWN reserves refund credit', { skip }, async (t) => {
  const { api } = await setup(t, (store) => {
    store.settings.scanAndCopy = { enabled: true, minimumScanFeeMinor: 500 };
    store.addProductsServices.forEach((s) => { s.scanAndCopyEnabled = true; });
    store.supplierScanCopyServices = [{
      id: 'scsvc_1', supplierId: 'supplier', supplierServiceId: 'svc_supplier_plans',
      enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 2000, '20x30': 1800, '24x36': 2500 },
      version: 1, createdAt: AT, updatedAt: AT,
    }];
  });

  // --- Case 1: Price UP (3 A1 sheets -> 5 A1 sheets) ---
  const o1 = ok(await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    payment: { method: 'qr_manual', reference: 'GCASH-UP-1', proofFileId: 'file_pay_1' },
  }), 201).order;
  const conf1 = ok(await api('ops', 'POST', `/orders/${o1.id}/payments/initial/confirm`, {})).order;
  const code1 = conf1.scanCopy.dropOffCode;

  // Shop proposes 5 sheets at counter
  const propUp = ok(await api('supplier', 'POST', `/orders/${o1.id}/scan-copy/correction`, {
    dropOffCode: code1, originalSize: 'a1', sheets: 5, reason: 'Counted 5 physical sheets at counter',
  }), 201);
  assert.equal(propUp.correction.direction, 'up');
  assert.equal(propUp.correction.oldTotalMinor, 26100);
  // 5 * 2000 + 5 * 4000 = 30000; + 45% (13500) = 43500; diff = +17400
  assert.equal(propUp.correction.newTotalMinor, 43500);
  assert.equal(propUp.correction.differenceMinor, 17400);

  // Scanning/production is BLOCKED until client approves and pays difference
  assert.equal((await api('supplier', 'POST', `/orders/${o1.id}/scan-copy/original-received`, { dropOffCode: code1 })).body.error, 'scan_copy_correction_pending');
  assert.equal((await api('supplier', 'POST', `/orders/${o1.id}/transition`, { state: 'production' })).body.error, 'scan_copy_correction_pending');

  // Client approves -> opens changeRequest top-up payment
  const approvedUp = ok(await api('client', 'POST', `/orders/${o1.id}/scan-copy/correction/respond`, {
    correctionId: propUp.correction.id, expectedVersion: 1, decision: 'approve',
  }));
  assert.ok(approvedUp.changeRequestId);
  assert.equal(approvedUp.differenceMinor, 17400);

  // Still blocked until top-up payment confirmed
  assert.equal((await api('supplier', 'POST', `/orders/${o1.id}/scan-copy/original-received`, { dropOffCode: code1 })).body.error, 'scan_copy_correction_pending');

  // Client submits top-up proof and Ops confirms -> scanning starts!
  ok(await api('client', 'POST', `/orders/${o1.id}/change-requests/${approvedUp.changeRequestId}/payment`, {
    expectedVersion: 1, proofFileId: 'file_pay_2', reference: 'GCASH-TOPUP-1',
  }, { key: 'topup-pay-1' }));
  ok(await api('ops', 'POST', `/orders/${o1.id}/change-requests/${approvedUp.changeRequestId}/payment/confirm`, {
    expectedVersion: 2, amountMinor: 17400, reason: 'Top-up verified',
  }, { key: 'topup-confirm-1' }));

  const afterUp = ok(await api('client', 'GET', `/orders/${o1.id}`)).order;
  assert.equal(afterUp.state, 'production');
  assert.equal(afterUp.scanCopy.status, 'scanning_and_printing');
  assert.equal(afterUp.scanCopy.sheets, 5);
  assert.equal(afterUp.scanCopy.pricing.clientTotalMinor, 43500);

  // --- Case 2: Price DOWN (5 A1 sheets -> 2 A1 sheets) ---
  const o2 = ok(await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 5, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    payment: { method: 'qr_manual', reference: 'GCASH-DN-1', proofFileId: 'file_pay_3' },
  }), 201).order;
  const conf2 = ok(await api('ops', 'POST', `/orders/${o2.id}/payments/initial/confirm`, {})).order;
  const code2 = conf2.scanCopy.dropOffCode;

  const propDown = ok(await api('supplier', 'POST', `/orders/${o2.id}/scan-copy/correction`, {
    dropOffCode: code2, originalSize: 'a1', sheets: 2, reason: 'Only 2 sheets in roll',
  }), 201);
  assert.equal(propDown.correction.direction, 'down');
  // 2 * 2000 + 2 * 4000 = 12000; + 45% (5400) = 17400; diff = 17400 - 43500 = -26100
  assert.equal(propDown.correction.differenceMinor, -26100);

  const approvedDown = ok(await api('client', 'POST', `/orders/${o2.id}/scan-copy/correction/respond`, {
    correctionId: propDown.correction.id, expectedVersion: 1, decision: 'approve',
    destination: { qrFileId: 'file_refund_qr', provider: 'gcash', accountName: 'Test Client', ownershipConfirmed: true },
  }));
  assert.ok(approvedDown.refundRequestId);
  assert.equal(approvedDown.refundMinor, 26100);
  // Non-stopping credit: scanning starts immediately!
  assert.equal(approvedDown.order.state, 'production');
  assert.equal(approvedDown.order.scanCopy.sheets, 2);
  assert.equal(approvedDown.order.refundHold, false);

  const refund = ok(await api('ops', 'GET', `/refund-requests/${approvedDown.refundRequestId}`)).refund;
  assert.equal(refund.kind, 'scan_copy_correction');
  assert.equal(refund.settlement.disposition, 'price_adjustment');
  assert.equal(refund.settlement.totalMinor, 26100);
});

test('delivery returns original in same package and enforces originalReturned at delivery', { skip }, async (t) => {
  const { db, api } = await setup(t, (store) => {
    store.settings.scanAndCopy = { enabled: true, minimumScanFeeMinor: 500 };
    store.addProductsServices.forEach((s) => { s.scanAndCopyEnabled = true; });
    store.supplierScanCopyServices = [{
      id: 'scsvc_1', supplierId: 'supplier', supplierServiceId: 'svc_supplier_plans',
      enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 2000 },
      version: 1, createdAt: AT, updatedAt: AT,
    }];
  });

  // The API takes today or a later date by the real clock.
  const scheduledDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  const o = ok(await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 2, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'delivery',
    location: { lat: 7.064, lng: 125.607 },
    dropoff: { lat: 7.070, lng: 125.610, label: 'Client Office, Davao City' },
    scheduledDate,
    payment: { method: 'qr_manual', reference: 'GCASH-DEL-1', proofFileId: 'file_pay_1' },
  }), 201).order;
  assert.equal(o.scanCopy.timingMode, 'scheduled');
  assert.equal(o.scanCopy.scheduledDate, scheduledDate);
  assert.equal(o.scanCopy.returnInSamePackage, true);

  const conf = ok(await api('ops', 'POST', `/orders/${o.id}/payments/initial/confirm`, {})).order;
  ok(await api('supplier', 'POST', `/orders/${o.id}/scan-copy/original-received`, { dropOffCode: conf.scanCopy.dropOffCode }));
  ok(await api('supplier', 'POST', `/orders/${o.id}/scan-copy/ready`, {}));

  // Put order in out_for_delivery with rider assigned and delivery photo attached
  await db.transaction(async () => {
    const s = await loadStore(db);
    const order = s.orders.find((row) => row.id === o.id);
    order.riderId = 'rider';
    order.state = 'out_for_delivery';
    const photo = s.files.find((f) => f.fileId === 'file_delivery_1');
    photo.references.push({ type: 'order', id: o.id, field: 'delivery_photo' });
    await saveStore(db, s);
  });

  // Rider sees returnInSamePackage flag, never dropOffCode
  const riderView = ok(await api('rider', 'GET', `/orders/${o.id}`)).order;
  assert.equal(riderView.scanCopy.returnInSamePackage, true);
  assert.equal(riderView.scanCopy.dropOffCode, undefined);

  // Delivery WITHOUT originalReturned: true is REFUSED
  const missingOriginal = await api('rider', 'POST', `/dispatch/${o.id}/delivery`, {
    evidenceType: 'photo', evidenceFileId: 'file_delivery_1',
  });
  assert.equal(missingOriginal.status, 409);
  assert.equal(missingOriginal.body.error, 'scan_copy_original_return_required');

  // Delivery WITH originalReturned: true succeeds
  const delivered = ok(await api('rider', 'POST', `/dispatch/${o.id}/delivery`, {
    evidenceType: 'photo', evidenceFileId: 'file_delivery_1', originalReturned: true,
  }));
  assert.equal(delivered.order.state, 'issue_window_open');
  assert.equal(delivered.order.scanCopy.originalReturned, true);
  assert.equal(delivered.order.scanCopy.originalReturnMethod, 'same_package_delivery');
});

test('3-day no-drop-off reminders (day 1, day 2) & auto-cancel full refund; 30-day unclaimed reminders (day 7, day 21, day 30)', { skip }, async (t) => {
  const { db, api } = await setup(t, (store) => {
    store.settings.scanAndCopy = { enabled: true, minimumScanFeeMinor: 500 };
    store.addProductsServices.forEach((s) => { s.scanAndCopyEnabled = true; });
    store.supplierScanCopyServices = [{
      id: 'scsvc_1', supplierId: 'supplier', supplierServiceId: 'svc_supplier_plans',
      enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 2000 },
      version: 1, createdAt: AT, updatedAt: AT,
    }];
  });

  // Order A: paid, never dropped off -> day 1, day 2 reminders, day 3 auto-cancel with full refund
  const orderA = ok(await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    payment: { method: 'qr_manual', reference: 'GCASH-NODROP-1', proofFileId: 'file_pay_1' },
  }), 201).order;
  const confA = ok(await api('ops', 'POST', `/orders/${orderA.id}/payments/initial/confirm`, {})).order;
  const paidMs = Date.parse(confA.scanCopy.paidAt);

  const plusDays = (baseMs, days) => new Date(baseMs + days * 86_400_000 + 60_000).toISOString();
  assert.equal(await scanCopySweepDue(db, new Date(paidMs + 60_000).toISOString()), false);

  // Day 1 reminder
  assert.equal(await scanCopySweepDue(db, plusDays(paidMs, 1)), true);
  await db.transaction(async () => {
    const s = await loadStore(db);
    assert.equal(sweepScanCopyLifecycle(s, { at: plusDays(paidMs, 1), id, audit: () => {} }), true);
    // Idempotent second run at same time
    assert.equal(sweepScanCopyLifecycle(s, { at: plusDays(paidMs, 1), id, audit: () => {} }), false);
    await saveStore(db, s);
  });

  // Day 2 reminder
  assert.equal(await scanCopySweepDue(db, plusDays(paidMs, 2)), true);
  await db.transaction(async () => {
    const s = await loadStore(db);
    assert.equal(sweepScanCopyLifecycle(s, { at: plusDays(paidMs, 2), id, audit: () => {} }), true);
    await saveStore(db, s);
  });

  // Day 3 auto-cancel + full refund request
  assert.equal(await scanCopySweepDue(db, plusDays(paidMs, 3)), true);
  await db.transaction(async () => {
    const s = await loadStore(db);
    assert.equal(sweepScanCopyLifecycle(s, { at: plusDays(paidMs, 3), id, audit: () => {} }), true);
    await saveStore(db, s);
  });
  const cancelledA = ok(await api('ops', 'GET', `/orders/${orderA.id}`)).order;
  assert.equal(cancelledA.state, 'cancelled');
  assert.ok(cancelledA.scanCopy.noDropOff.reminder1SentAt);
  assert.ok(cancelledA.scanCopy.noDropOff.reminder2SentAt);
  assert.ok(cancelledA.scanCopy.noDropOff.autoCancelledAt);
  assert.ok(cancelledA.scanCopy.noDropOff.refundRequestId);
  assert.ok(cancelledA.scanCopy.scanDeletedAt);

  // Refund cannot be rejected and settles for the exact full amount with 0 shop/rider entitlement
  const refundId = cancelledA.scanCopy.noDropOff.refundRequestId;
  assert.equal((await api('ops', 'POST', `/refund-requests/${refundId}/reject`, {
    expectedVersion: 1, reason: 'try reject',
  }, { key: 'rej-nodrop' })).body.error, 'scan_copy_no_dropoff_full_refund_required');

  ok(await api('client', 'PATCH', `/refund-requests/${refundId}/destination`, {
    expectedVersion: 1, qrFileId: 'file_refund_qr', provider: 'gcash', accountName: 'Client', ownershipConfirmed: true,
  }, { key: 'dest-nodrop' }));
  ok(await api('ops', 'POST', `/refund-requests/${refundId}/review`, {
    expectedVersion: 2, destinationVerified: true, reason: 'Verified QR',
  }, { key: 'rev-nodrop' }));
  // Non-zero shop entitlement refused
  assert.equal((await api('ops', 'POST', `/refund-requests/${refundId}/settle`, {
    expectedVersion: 3, workStopped: true, shopAgreement: 'none', deliveryEvidence: 'none',
    shopEntitlementMinor: 1000, riderEntitlementMinor: 0, totalMinor: 25100, reason: 'try partial',
  }, { key: 'settle-bad' })).body.error, 'scan_copy_no_dropoff_full_refund_required');
  // Full refund settles cleanly
  const settled = ok(await api('ops', 'POST', `/refund-requests/${refundId}/settle`, {
    expectedVersion: 3, workStopped: true, shopAgreement: 'Shop did no work', deliveryEvidence: 'No delivery',
    shopEntitlementMinor: 0, riderEntitlementMinor: 0, totalMinor: 26100, reason: '3-day no-drop-off full refund',
  }, { key: 'settle-ok' }));
  assert.equal(settled.refund.status, 'approved');
  assert.equal(settled.refund.settlement.totalMinor, 26100);

  // Order B: ready for pickup, unclaimed -> day 7, day 21, day 30 reminders
  const orderB = ok(await api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 1, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    payment: { method: 'qr_manual', reference: 'GCASH-UNCL-1', proofFileId: 'file_pay_2' },
  }), 201).order;
  const confB = ok(await api('ops', 'POST', `/orders/${orderB.id}/payments/initial/confirm`, {})).order;
  ok(await api('supplier', 'POST', `/orders/${orderB.id}/scan-copy/original-received`, { dropOffCode: confB.scanCopy.dropOffCode }));
  const readyB = ok(await api('supplier', 'POST', `/orders/${orderB.id}/scan-copy/ready`, {})).order;
  const readyMs = Date.parse(readyB.scanCopy.readyAt);

  for (const day of [7, 21, 30]) {
    assert.equal(await scanCopySweepDue(db, plusDays(readyMs, day)), true);
    await db.transaction(async () => {
      const s = await loadStore(db);
      assert.equal(sweepScanCopyLifecycle(s, { at: plusDays(readyMs, day), id, audit: () => {} }), true);
      await saveStore(db, s);
    });
  }
  const afterUnclaimed = ok(await api('client', 'GET', `/orders/${orderB.id}`)).order;
  assert.equal(afterUnclaimed.state, 'ready_for_dispatch'); // never forfeited
  assert.ok(afterUnclaimed.scanCopy.unclaimed.reminder7SentAt);
  assert.ok(afterUnclaimed.scanCopy.unclaimed.reminder21SentAt);
  assert.ok(afterUnclaimed.scanCopy.unclaimed.retentionEndedNotifiedAt);
});

test('a reference is stored as sent and compared as Express compares it, accented letters included', { skip }, async (t) => {
  const { db, api } = await setup(t, (store) => {
    store.settings.scanAndCopy = { enabled: true, minimumScanFeeMinor: 500 };
    store.addProductsServices.forEach((s) => { s.scanAndCopyEnabled = true; });
    store.supplierScanCopyServices = [{
      id: 'scsvc_1', supplierId: 'supplier', supplierServiceId: 'svc_supplier_plans',
      enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 2000, '20x30': 1800, '24x36': 2500 },
      version: 1, createdAt: AT, updatedAt: AT,
    }];
    const express = { ...structuredClone(fixture().orders[0]), id: 'express', orderType: 'express',
      expressOrder: { version: 1, originalSupplierId: 'supplier', pickupCode: '123456', events: [] } };
    Object.assign(express.payments.initial, { method: 'qr_manual', reference: 'REF-12345678ß' });
    express.payoutMilestones = createPayoutMilestones(express, { version: 2 });
    store.orders.push(express);
  });
  const book = (reference, proofFileId) => api('client', 'POST', '/scan-copy/orders', {
    supplierId: 'supplier', originalSize: 'a1', sheets: 3, copies: 1, printPaper: 'a1',
    fulfillmentMode: 'pickup', location: { lat: 7.064, lng: 125.607 },
    payment: { method: 'qr_manual', reference, proofFileId },
  });
  for (const same of ['REF-12345678ß', ' ref-12345678ß ']) {
    const refused = await book(same, 'file_pay_1');
    assert.deepEqual([refused.status, refused.body.error], [409, 'payment_reference_already_used']);
  }
  // "SS" is another reference, not the capital form of "ß".
  ok(await book('REF-12345678SS', 'file_pay_1'), 201);
  const { order } = ok(await book(' Ref-Añoß-1 ', 'file_pay_2'), 201);
  assert.equal((await loadStore(db)).orders.find((row) => row.id === order.id).payments.initial.reference, 'Ref-Añoß-1');
  const again = await book('ref-añoß-1', 'file_pay_3');
  assert.deepEqual([again.status, again.body.error], [409, 'payment_reference_already_used']);
});
