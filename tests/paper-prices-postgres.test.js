import test from 'node:test';
import assert from 'node:assert/strict';
import { formatNotificationEvent, notificationVisible } from '../src/notifications.js';
import { deviceAcceptsNotification } from '../src/push-outbox.js';
import { pushMessageFor } from '../src/push.js';
import { listingSnapshot } from '../src/catalog-review-state.js';
import { createDatabase } from '../src/database.js';
import { loadPushDeliveryStore, loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import {
  paperFixture,
  assertFrozenLayout,
  preparePaperFile,
  at,
  request,
  plan,
  document,
  location,
  legacyPaperListing,
  compatibleLegacyDocuments,
  splitLegacyColours,
  legacyPlanRequest,
} from './fixtures/paper-prices.js';

const skip = !process.env.DATABASE_URL;
const mine = '/me/paper-prices',
  ops = '/ops/shops/supplier/paper-prices';
const trial = { headers: { 'X-GRIDGO-Paper-Preview': '1' } };
const team = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } };
function ok(response, status = 200) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
}
async function setup(t, configure) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(
    db,
    'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE',
  );
  const store = paperFixture();
  configure?.(store);
  store.shopMemberships.push({
    shopId: 'supplier',
    userId: 'other',
    role: 'staff',
    status: 'active',
    createdAt: at,
    updatedAt: at,
  });
  store.shopTeamMemberSettings.push({ shopId: 'supplier', userId: 'other', manager: false, jobAlerts: true });
  await db.transaction(() => saveStore(db, store));
  await db.query(
    "INSERT INTO design_preview_accounts(user_id,enabled) SELECT id,true FROM users WHERE id <> 'rider'",
  );
  const api = await apiForTest(t, domainClockEnv(at));
  const read = async () => ok(await api('supplier', 'GET', mine)).paperPrices;
  const patch = async (body) =>
    ok(await api('supplier', 'PATCH', mine, { expectedVersion: (await read()).version, ...body })).paperPrices;
  const persisted = () => db.transaction(() => loadStore(db));
  return { db, api, read, patch, persisted };
}

test(
  'enrollment follows the signed-in actor, staff see only switches and Operations changes require reasons',
  { skip },
  async (t) => {
    const { db, api, read, persisted } = await setup(t);
    ok(await api(null, 'GET', mine), 401);
    ok(await api('client', 'GET', mine), 403);
    ok(await api('supplier', 'GET', ops), 403);
    ok(await api('supplier', 'GET', mine, null, { headers: { 'X-GRIDGO-Shop-Id': 'replacement' } }), 403);
    ok(await api('rider', 'GET', mine, null, trial), 404);
    assert.deepEqual(ok(await api('ops', 'GET', ops)).paperPrices, await read());
    const staff = ok(await api('other', 'GET', mine, null, team)).paperPrices;
    assert.deepEqual(Object.keys(staff).sort(), ['canEdit', 'services', 'shopId', 'version']);
    assert.equal(staff.canEdit, false);
    ok(await api('other', 'PATCH', mine, { expectedVersion: staff.version, printerWidthInches: 24 }, team), 403);
    const saved = ok(
      await api('other', 'PATCH', mine, { expectedVersion: staff.version, services: { plans: false } }, team),
    ).paperPrices;
    assert.equal(saved.services.plans, false);
    assert.equal(saved.listings, undefined);
    await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='other'");
    ok(await api('other', 'GET', mine, null, team), 404);
    await db.query("UPDATE shop_team_member_settings SET manager=true WHERE user_id='other'");
    await db.query("UPDATE design_preview_accounts SET enabled=true WHERE user_id='other'");
    const manager = ok(
      await api('other', 'PATCH', mine, { expectedVersion: saved.version, trueScale: false }, team),
    ).paperPrices;
    assert.equal(manager.canEdit, true);
    assert.equal(manager.trueScale, false);
    const body = { expectedVersion: manager.version, printerWidthInches: 24 };
    ok(await api('ops', 'PATCH', ops, body), 400);
    const after = ok(await api('admin', 'PATCH', ops, { ...body, reason: 'Confirmed printer width' })).paperPrices;
    assert.deepEqual(await read(), after);
    const dbStore = await persisted();
    const audit = dbStore.auditLog.filter((row) => row.action === 'shop.paper_prices_updated');
    assert.deepEqual(
      audit.map((row) => row.actorId),
      ['other', 'other', 'admin'],
    );
    assert.ok(audit.every((row) => row.entityId === 'supplier'));
    assert.equal(audit.at(-1).reason, 'Confirmed printer width');
    assert.equal(audit.at(-1).after.printerWidthInches, 24);
    assert.equal(dbStore.paperPreferences.replacement, undefined);
    await db.query("UPDATE platform_settings SET settings=jsonb_set(settings,'{designPreview,enabled}','false')");
    ok(await api('supplier', 'GET', mine), 404);
    ok(await api('client', 'POST', '/express/shops', request(plan), trial), 404);
  },
);

test('active shop roles cannot read or write across review audiences', { skip }, async (t) => {
  const { db, api, read, persisted } = await setup(t);
  const expectedVersion = (await read()).version;
  for (const role of ['staff', 'manager', 'owner']) {
    await db.query("UPDATE shop_memberships SET role=$1 WHERE user_id='other' AND shop_id='supplier'",
      [role === 'owner' ? 'owner' : 'staff']);
    await db.query("UPDATE shop_team_member_settings SET manager=$1 WHERE user_id='other'", [role === 'manager']);
    for (const review of [true, false]) {
      await db.query("UPDATE users SET review_data=$1 WHERE id IN ('supplier','other')", [review]);
      assert.equal(ok(await api('other', 'GET', mine, null, team)).paperPrices.canEdit, role !== 'staff');
      await db.query("UPDATE users SET review_data=$1 WHERE id='other'", [!review]);
      const body = { expectedVersion, services: { documents: false } };
      for (const method of ['GET', 'PATCH']) {
        const response = await api('other', method, mine, method === 'PATCH' ? body : null, team);
        assert.equal(ok(response, 404).error, 'shop_not_found');
      }
    }
  }
  assert.equal((await read()).services.documents, true);
  assert.ok(!(await persisted()).auditLog.some((row) => row.action === 'shop.paper_prices_updated'));
});

test(
  'one writer wins, multi-field validation rolls back and the existing SQL matrix remains the only price list',
  { skip },
  async (t) => {
    const { db, api, read, patch, persisted } = await setup(t);
    const before = await read();
    assert.equal(before.printerWidthInches, null);
    const races = await Promise.all(
      [24, 36].map((printerWidthInches) =>
        api('supplier', 'PATCH', mine, { expectedVersion: before.version, printerWidthInches }),
      ),
    );
    assert.deepEqual(races.map((r) => r.status).sort(), [200, 409]);
    assert.equal(races.find((r) => r.status === 409).body.error, 'paper_prices_stale');
    const current = await read();
    const itemId = current.listings.find((l) => l.productType === 'documents').itemId;
    const listings = [{ itemId, expressPricing: { a4: { light: 1100 } } }];
    const scanners = [
      { supplierServiceId: 'documents', enabled: true, maxScanWidthMm: 297, scanFeesMinor: { a4: 755 } },
    ];
    ok(
      await api('supplier', 'PATCH', mine, {
        expectedVersion: current.version,
        listings,
        scanners: [{ ...scanners[0], supplierServiceId: 'service_replacement' }],
      }),
      400,
    );
    assert.deepEqual(await read(), current);
    const updated = await patch({ listings, scanners });
    assert.deepEqual(updated, await read());
    const doc = updated.listings.find((l) => l.itemId === itemId);
    assert.equal(doc.reviewStatus, 'pending');
    assert.deepEqual(doc.approvedExpressPricing.a4, { bw: 300, light: 800, full: 1500 });
    const prices = await db.query(
      "SELECT tier_code,price_minor FROM supplier_catalog_express_prices WHERE catalog_item_id=$1 AND paper_size='a4'",
      [itemId],
    );
    assert.deepEqual(Object.fromEntries(prices.rows.map((row) => [row.tier_code, Number(row.price_minor)])), {
      bw: 300,
      light: 1100,
      full: 1500,
    });
    const stored = await persisted();
    assert.equal(
      stored.supplierScanCopyServices.find((s) => s.supplierServiceId === 'documents').scanFeesMinor.a4,
      755,
    );
    assert.deepEqual(Object.keys(stored.paperPreferences.supplier).sort(), ['printerWidthInches', 'version']);
    assert.equal(stored.auditLog.filter((row) => row.action === 'shop.paper_prices_updated').length, 2);
  },
);

test(
  'scoped location and file reads, sign services, checkout and acceptance honor the same preview gates',
  { skip },
  async (t) => {
    const { db, api, patch, persisted } = await setup(t);
    const code = ok(await api('supplier', 'GET', '/me/shop-code')).shopCode.code;
    const sign = async () =>
      ok(await api('client', 'GET', '/shop-codes/' + code, null, trial)).shop.services.map((s) => s.serviceKey);
    assert.ok((await sign()).includes('blueprint_cad_plotting'));
    const path = '/express/shops/locations?productType=plans&paper=a0';
    assert.equal(ok(await api('client', 'GET', path, null, trial)).shops.length, 1);
    await patch({ printerWidthInches: 24 });
    for (const result of [
      await api('client', 'GET', path, null, trial),
      await api('client', 'POST', '/express/shops', request(plan), trial),
    ]) {
      const body = ok(result);
      assert.deepEqual(body.shops, []);
      assert.deepEqual(body.paperHidden, [{ reason: 'printer_width', count: 1 }]);
    }
    assert.equal(
      ok(await api('client', 'POST', '/express/shops', { ...request(plan), paperPreview: true })).shops.length,
      1,
    );
    const draft = async (file) =>
      api('client', 'POST', '/express/drafts', { ...request(file), supplierId: 'supplier' }, trial);
    ok(await draft(plan), 409);
    await patch({ services: { plans: false } });
    assert.ok(!(await sign()).includes('blueprint_cad_plotting'));
    const d = ok(await draft(document), 201);
    const send = (opts) =>
      api(
        'client',
        'POST',
        '/me/carts/' + d.cartId + '/checkout',
        { looksRight: true, expressConfirmation: d.confirmation },
        opts,
      );
    ok(await send(), 409);
    await patch({ services: { documents: false } });
    assert.equal(ok(await send(trial), 409).error, 'paper_unavailable');
    await patch({ services: { documents: true } });
    const order = ok(await send(trial), 201).order;
    assert.equal((await persisted()).orders.find((o) => o.id === order.id).expressOrder.paperPreview, true);
    await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='client'");
    ok(await api('client', 'POST', '/express/shops', request(document), trial), 404);
    await patch({ services: { documents: false } });
    const accept = () => api('supplier', 'POST', '/orders/' + order.id + '/express/accept', {});
    const denied = ok(await accept(), 409);
    assert.equal(denied.error, 'paper_unavailable');
    assert.equal(denied.message, 'paper_unavailable');
    await assertFrozenLayout(db, order.id);
    await patch({ services: { documents: true } });
    ok(await accept());
  },
);

test('paper copies need both a priced scan and a compatible output before order creation', { skip }, async (t) => {
  const { api, patch, persisted } = await setup(t);
  const body = { originalSize: 'a0', printPaper: 'a1', location, sheets: 1, supplierId: 'supplier' };
  const shops = () => api('client', 'POST', '/scan-copy/shops', body, trial);
  await patch({
    services: { scanCopy: true },
    scanners: [{ supplierServiceId: 'plans', enabled: true, maxScanWidthMm: 914, scanFeesMinor: { a0: 4550 } }],
  });
  const quote = ok(await shops()).shops[0].quote;
  await patch({ sizes: { plans: { a1: false } } });
  assert.deepEqual(ok(await shops()).paperHidden, [{ reason: 'size_off', count: 1 }]);
  ok(await api('client', 'POST', '/scan-copy/orders', body, trial), 409);
  await patch({ sizes: { plans: { a1: true } } });
  const order = ok(
    await api('client', 'POST', '/scan-copy/orders', { ...body, expectedTotalMinor: quote.totalMinor }, trial),
    201,
  ).order;
  const frozen = (await persisted()).orders.find((row) => row.id === order.id).scanCopy;
  assert.equal(frozen.paperPreview, true);
  assert.equal(frozen.scanFeePerSheetMinor, 4550);
  assert.equal(frozen.printUnitPriceMinor, 3000);
});

test(
  'legacy whiteprint uses the approved size rate in preview and the original rate without the preview header',
  { skip },
  async (t) => {
    const { api, persisted } = await setup(t, (store) => legacyPaperListing(store, 'plans'));
    const preview = ok(await api('client', 'POST', '/express/shops', legacyPlanRequest, trial)).shops[0];
    const draft = ok(await api('client', 'POST', '/express/drafts', legacyPlanRequest, trial), 201);
    assert.equal(preview.quote.totalMinor, draft.quote.totalMinor);
    const released = ok(
      await api('client', 'POST', '/express/drafts', { ...legacyPlanRequest, paperPreview: true }),
      201,
    );
    const { cartLines } = await persisted();
    assert.equal(cartLines.find((line) => line.cartId === draft.cartId).expressPrint.rateMinor, 7500);
    assert.equal(cartLines.find((line) => line.cartId === released.cartId).expressPrint.rateMinor, 3000);
  },
);

test(
  'a conflicting first matrix cannot replace released Long or scan prices after a sparse A4 edit',
  { skip },
  async (t) => {
    const { api, read, patch, persisted } = await setup(t, (store) => {
      legacyPaperListing(store, 'documents');
      store.settings.scanAndCopy.minimumScanFeeMinor = 0;
    });
    await patch({
      scanners: [{ supplierServiceId: 'documents', enabled: true, maxScanWidthMm: 297, scanFeesMinor: { a4: 0 } }],
    });
    const settings = await read();
    assert.equal(settings.scanners.find((row) => row.supplierServiceId === 'documents').scanFeesMinor.a4, 0);
    const { itemId } = settings.listings.find((row) => row.productType === 'documents');
    const scan = {
      originalSize: 'a4',
      printPaper: 'a4',
      colour: 'colour',
      location,
      sheets: 2,
      copies: 5,
      supplierId: 'supplier',
    };
    const quote = async (printPaper) =>
      ok(await api('client', 'POST', '/scan-copy/shops', { ...scan, printPaper }, trial));
    const before = (await quote('a4')).shops[0].quote;
    const long = (await quote('long')).shops[0].quote;
    const order = ok(
      await api('client', 'POST', '/scan-copy/orders', { ...scan, expectedTotalMinor: before.totalMinor }, trial),
      201,
    ).order;
    const frozen = (await persisted()).orders.find((row) => row.id === order.id).scanCopy;
    assert.equal(frozen.scanTotalMinor, 0);
    assert.equal(frozen.printUnitPriceMinor, 1000);
    assert.equal(frozen.printTotalMinor, 10000);
    const rate = async options => {
      const file = { ...legacyPlanRequest.files[0], fileId: document.fileId, paper: 'long' };
      const body = { ...request(file), acceptFirst: false, supplierId: 'supplier' };
      const draft = ok(await api('client', 'POST', '/express/drafts', body, options), 201);
      return (await persisted()).cartLines.find(line => line.cartId === draft.cartId).expressPrint.rateMinor;
    };
    assert.equal(await rate({}), 300);
    assert.equal(await rate(trial), 500);
    assert.equal(settings.listings.find(row => row.itemId === itemId).editable, false);
    const reply = await api('supplier', 'PATCH', mine, { expectedVersion: settings.version,
      services: { documents: false }, listings: [{ itemId, expressPricing: { a4: { bw: 600 } } }] });
    assert.equal(ok(reply, 409).error, 'paper_listing_read_only');
    assert.deepEqual(await read(), settings);
    assert.equal(await rate({}), 300);
    assert.equal(await rate(trial), 500);
    assert.equal((await quote('a4')).shops[0].quote.totalMinor, before.totalMinor);
    assert.equal((await quote('long')).shops[0].quote.totalMinor, long.totalMinor);
    assert.deepEqual((await quote('short')).shops, []);
  },
);

test('compatible first matrix approval and a second sparse edit preserve untouched released rates', { skip }, async t => {
  const { api, read, patch, persisted } = await setup(t, compatibleLegacyDocuments);
  const itemId = (await read()).listings.find(row => row.productType === 'documents').itemId;
  const released = async () => {
    const file = { ...legacyPlanRequest.files[0], fileId: document.fileId, paper: 'long' };
    const body = { ...request(file), acceptFirst: false, supplierId: 'supplier' };
    const draft = ok(await api('client', 'POST', '/express/drafts', body), 201);
    return (await persisted()).cartLines.find(line => line.cartId === draft.cartId).expressPrint.rateMinor;
  };
  assert.equal(await released(), 300);
  const approve = async expressPricing => {
    await patch({ listings: [{ itemId, expressPricing }] });
    const pending = (await persisted()).catalogItems.find(item => item.id === itemId);
    assert.equal(pending.reviewStatus, 'pending');
    assert.equal(await released(), 300);
    ok(await api('ops', 'POST', '/ops/catalog-reviews/' + itemId + '/decision', {
      status: 'approved', expectedVersion: pending.version, photosUnbranded: true,
    }));
    assert.equal(await released(), 300);
  };
  await approve({ a4: { bw: 600 } });
  await approve({ long: { light: 800 } });
  assert.deepEqual((await read()).listings.find(row => row.itemId === itemId).approvedExpressPricing, {
    a4: { bw: 600, light: 500, full: 500 },
    long: { bw: 300, light: 800, full: 500 },
  });
});

test('a sparse legacy Light rate survives the approved listing and draft round trips', { skip }, async (t) => {
  const { api, persisted } = await setup(t, (store) => {
    const item = legacyPaperListing(store, 'documents');
    item.expressPricing = { a4: { light: 800 } };
    const analysis = store.files.find((file) => file.fileId === document.fileId).colourAnalyses[0];
    for (const page of analysis.pages) Object.assign(page, { strongColourBps: 1000, printColour: 'colour' });
  });
  const directory = '/express/shops/locations?productType=documents&paper=a4';
  const released = ok(await api('client', 'GET', directory));
  assert.ok(!released.shops.some(shop => shop.supplierId === 'supplier' && shop.availability === 'open'));
  const enrolled = ok(await api('client', 'GET', directory, null, trial));
  assert.ok(enrolled.shops.some(shop => shop.supplierId === 'supplier' && shop.availability === 'open'));
  const body = { ...request(document), supplierId: 'supplier' };
  const card = ok(await api('client', 'POST', '/express/shops', request(document), trial)).shops[0];
  const draft = ok(await api('client', 'POST', '/express/drafts', body, trial), 201);
  assert.equal(card.quote.printingMinor, 2400);
  assert.equal(draft.quote.totalMinor, card.quote.totalMinor);
  const print = (await persisted()).cartLines.find((line) => line.cartId === draft.cartId).expressPrint;
  assert.equal(print.rateMinor, 800);
  assert.deepEqual(print.pagePricing.pages.map((p) => [p.tier, p.priceMinor]), Array(3).fill(['light', 800]));
});

test('the pending preview map counts a B&W-only printer once and only hides it on a real refusal', { skip }, async t => {
  const { api, patch } = await setup(t, store => {
    store.files.find(file => file.fileId === document.fileId).colourAnalyses = [];
    store.supplierServices.find(service => service.id === 'documents').documentCapabilities =
      { papers: ['a4'], colours: ['bw'], duplex: false };
  });
  const body = { ...request(document), includeUnavailable: true, allowPendingPreviews: true };
  const map = async () => ok(await api('client', 'POST', '/express/shops', body, trial));
  const result = await map();
  assert.deepEqual(result.shops.map(shop => [shop.supplierId, shop.pricePending]), [['supplier', true]]);
  assert.deepEqual(result.paperHidden, []);
  await patch({ services: { documents: false } });
  const disabled = await map();
  assert.deepEqual(disabled.shops, []);
  assert.deepEqual(disabled.paperHidden, [{ reason: 'service_off', count: 1 }]);
});

test('only the trusted preview header changes the stored mixed-file sibling price for an enrolled buyer', { skip }, async t => {
  const { api, persisted } = await setup(t, store => {
    const { sibling } = splitLegacyColours(store);
    sibling.name = 'Black and white documents';
    sibling.expressPricing = { a4: { bw: 800 } };
  });
  for (const [options, bwMinor] of [[{}, 500], [trial, 800]]) {
    const body = { ...request(document), paperPreview: true };
    const map = ok(await api('client', 'POST', '/express/shops', body, options));
    assert.equal(map.shops[0].quote.printingMinor, bwMinor + 2000);
    const draft = ok(await api('client', 'POST', '/express/drafts', { ...body, supplierId: 'supplier' }, options), 201);
    assert.equal(draft.quote.printingMinor, bwMinor + 2000);
    const print = (await persisted()).cartLines.find(line => line.cartId === draft.cartId).expressPrint;
    assert.equal(print.paperPreview === true, options === trial);
    assert.deepEqual(print.pagePricing.pages.map(page => page.priceMinor), [bwMinor, 1000, 1000]);
  }
});

test('an actual-size-only Plans printer cannot book a fitted preview copy', { skip }, async t => {
  const { api, patch, persisted } = await setup(t, store => {
    store.catalogItems.find(item => item.supplierServiceId === 'plans').printLayouts = ['actual_size_centered'];
  });
  await patch({ scanners: [{ supplierServiceId: 'plans', enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 1500 } }] });
  const body = { originalSize: 'a1', printPaper: 'a1', location, sheets: 1, supplierId: 'supplier' };
  const shops = (patch, options = trial) => api('client', 'POST', '/scan-copy/shops', { ...body, ...patch }, options);
  assert.equal(ok(await shops({ trueScale: false }, {})).shops.length, 1);
  for (const choice of [{ trueScale: false }, { layout: 'fit_to_paper' }]) {
    const hidden = ok(await shops(choice));
    assert.deepEqual(hidden.shops, []);
    assert.deepEqual(hidden.paperHidden, [{ reason: 'true_scale', count: 1 }]);
    assert.equal(ok(await api('client', 'POST', '/scan-copy/orders', { ...body, ...choice }, trial), 409).error,
      'scan_copy_shop_unavailable');
  }
  for (const choice of [{ trueScale: true, layout: 'fit_to_paper' }, { trueScale: false, layout: 'actual_size_centered' }])
    assert.equal(ok(await shops(choice), 400).error, 'invalid_scan_copy_request');
  assert.equal((await persisted()).orders.length, 0);
  const layout = 'actual_size_centered';
  const quote = ok(await shops({ layout })).shops[0].quote;
  ok(await api('client', 'POST', '/scan-copy/orders', { ...body, layout, expectedTotalMinor: quote.totalMinor }, trial), 201);
  const [order] = (await persisted()).orders;
  assert.equal(order.scanCopy.trueScale, true);
  assert.equal(order.scanCopy.layout, layout);
});

test('regular-only shop defaults agree across owner, staff, Operations and actual catalogue quotes', { skip }, async t => {
  const { api, patch, read, persisted } = await setup(t, store => {
    for (const type of ['documents', 'plans']) {
      const item = legacyPaperListing(store, type);
      item.express = false;
      delete item.expressPricing;
    }
  });
  const before = await read();
  assert.equal(before.needsPrinterWidth, true);
  assert.deepEqual(before.services, { documents: true, plans: true, scanCopy: false });
  assert.deepEqual(ok(await api('ops', 'GET', ops)).paperPrices, before);
  const staff = ok(await api('other', 'GET', mine, null, team)).paperPrices;
  assert.deepEqual(staff.services, before.services);
  assert.equal(staff.listings, undefined);
  const store = await persisted();
  const plans = store.catalogItems.find(row => row.supplierServiceId === 'plans');
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === plans.id);
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  const body = { catalogItemId: plans.id, optionIds: [option.id], quantity: 1, artworkFileId: 'plan', printLayout: 'fit_to_paper' };
  const quote = (options = trial) => api('client', 'POST', '/me/catalog-quotes', body, options);
  const released = ok(await quote({}));
  assert.deepEqual(ok(await quote()), released);
  const off = await patch({ services: { plans: false } });
  assert.equal(off.needsPrinterWidth, false);
  assert.equal(ok(await quote(), 409).error, 'paper_unavailable');
  assert.deepEqual(ok(await quote({})), released);
  const on = await patch({ services: { plans: true }, printerWidthInches: 24 });
  assert.equal(on.needsPrinterWidth, false);
  assert.deepEqual(ok(await quote()), released);
  const stored = (await persisted()).catalogItems.find(row => row.id === plans.id);
  assert.equal(stored.express, false);
  assert.equal(stored.expressPricing, undefined);
});

const longBw = { ...document, fileId: 'prepared_long', paper: 'long', colourMode: 'all_bw' };
const a4Prices = { bw: 400, light: 700, full: 900 };
function partialMatrix(store, compatible) {
  const item = compatible ? compatibleLegacyDocuments(store) : legacyPaperListing(store, 'documents');
  item.expressPricing = { a4: { ...a4Prices } };
  preparePaperFile(store, [longBw], [0]);
  return item;
}

async function releasedLongRate(api, persisted) {
  const body = { ...request(longBw), supplierId: 'supplier' };
  const draft = ok(await api('client', 'POST', '/express/drafts', body), 201);
  const print = (await persisted()).cartLines.find(line => line.cartId === draft.cartId).expressPrint;
  assert.equal(print.paperPreview, undefined);
  assert.equal(print.renderStatus, 'ready');
  return print.pagePricing.pages[0].priceMinor;
}

test('a partial matrix protects a conflicting released Long rate while A4 remains editable', { skip }, async t => {
  const { api, read, patch, persisted } = await setup(t, store => partialMatrix(store, false));
  const before = await read();
  const listing = before.listings.find(row => row.productType === 'documents');
  const { itemId } = listing;
  assert.equal(listing.readOnlySizes.long, 'legacy_option_price_conflict');
  assert.equal(await releasedLongRate(api, persisted), 500);
  for (const [paper, rates, reason] of [
    ['long', { light: 800 }, 'legacy_option_price_conflict'],
    ['a4', { full: null }, 'legacy_fallback_change'],
    ['a4', { bw: null, full: null, light: null }, 'legacy_fallback_change'],
  ]) {
    const response = ok(await api('supplier', 'PATCH', mine, { expectedVersion: before.version,
      twoSided: false, listings: [{ itemId, expressPricing: { [paper]: rates } }] }), 409);
    assert.deepEqual([response.error, response.reason, response.paper], ['paper_listing_read_only', reason, paper]);
    assert.deepEqual(await read(), before);
  }
  await patch({ listings: [{ itemId, expressPricing: { a4: { light: 800 } } }] });
  const pending = (await persisted()).catalogItems.find(row => row.id === itemId);
  assert.deepEqual(pending.expressPricing, { a4: { ...a4Prices, light: 800 } });
  ok(await api('ops', 'POST', '/ops/catalog-reviews/' + itemId + '/decision', {
    status: 'approved', expectedVersion: pending.version, photosUnbranded: true,
  }));
  assert.equal(await releasedLongRate(api, persisted), 500);
});

test('a compatible first Long row carries its displayed fallback rates through two pending edits and review', { skip }, async t => {
  const { api, read, patch, persisted } = await setup(t, store => partialMatrix(store, true));
  const row = (await read()).listings.find(item => item.productType === 'documents');
  const { itemId } = row;
  assert.deepEqual(row.conversionPrices, { long: { bw: 300, light: 500, full: 500 } });
  assert.deepEqual(row.expressPricing, { a4: a4Prices });
  const edit = light => patch({ listings: [{ itemId, expressPricing: { long: { light } } }] });
  await edit(500);
  assert.equal((await persisted()).catalogItems.find(item => item.id === itemId).reviewStatus, 'approved');
  for (const amount of [800, 900]) {
    await edit(amount);
    assert.equal(await releasedLongRate(api, persisted), 300);
  }
  const pending = (await persisted()).catalogItems.find(item => item.id === itemId);
  assert.deepEqual(pending.expressPricing, { a4: a4Prices, long: { bw: 300, light: 900, full: 500 } });
  ok(await api('ops', 'POST', '/ops/catalog-reviews/' + itemId + '/decision', {
    status: 'approved', expectedVersion: pending.version, photosUnbranded: true,
  }));
  assert.equal(await releasedLongRate(api, persisted), 300);
});

for (const oldDraft of [false, true]) {
  test('review protects the released fallback from ' + (oldDraft ? 'an older sparse pending row' : 'a scanner enabled after conversion'),
    { skip }, async t => {
      const { api, read, patch, persisted } = await setup(t, store => {
        const item = partialMatrix(store, true);
        if (oldDraft) {
          item.approvedSnapshot = listingSnapshot(store, item);
          item.reviewStatus = 'pending';
          item.expressPricing.long = { light: 800 };
        }
      });
      const { itemId } = (await read()).listings.find(row => row.productType === 'documents');
      if (!oldDraft) {
        await patch({ listings: [{ itemId, expressPricing: { long: { light: 800 } } }] });
        await patch({ scanners: [{ supplierServiceId: 'documents', enabled: true, maxScanWidthMm: 297,
          scanFeesMinor: { a4: 500 } }] });
      }
      const pending = (await persisted()).catalogItems.find(item => item.id === itemId);
      const decide = body => api('ops', 'POST', '/ops/catalog-reviews/' + itemId + '/decision',
        { expectedVersion: pending.version, ...body });
      const error = ok(await decide({ status: 'approved', photosUnbranded: true }), 409);
      assert.deepEqual([error.error, error.reason, error.paper], ['paper_listing_read_only', 'legacy_conversion_changed', 'long']);
      assert.equal(await releasedLongRate(api, persisted), 300);
      ok(await decide({ status: 'needs_revision', reason: 'Check the original Long rates' }));
      assert.equal(await releasedLongRate(api, persisted), 300);
    });
}

test('scan tickets and finalized production lines distinguish both actual-size placements, fit and scale alone',
  { skip }, async t => {
    const layouts = ['actual_size_centered', 'actual_size_original_position', 'fit_to_paper'];
    const { api, patch, persisted } = await setup(t, store => {
      store.catalogItems.find(item => item.supplierServiceId === 'plans').printLayouts = layouts;
      for (let i = 0; i < 5; i++) {
        const fileId = 'scan_proof_' + i;
        store.files.push({ fileId, ownerId: 'client', purpose: 'payment_proof', state: 'ready',
          objectKey: 'private/' + fileId, originalFilename: 'proof.png', declaredContentType: 'image/png',
          detectedContentType: 'image/png', size: 100, createdAt: at, references: [] });
      }
    });
    await patch({ scanners: [{ supplierServiceId: 'plans', enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 1500 } }] });
    const body = { supplierId: 'supplier', originalSize: 'a1', printPaper: 'a1', location, sheets: 1 };
    const choices = [...layouts.map(layout => ({ layout })), { trueScale: true }, { layout: layouts[1], paperPreview: true }];
    for (const [i, choice] of choices.entries()) {
      const released = i === 4;
      const options = released ? {} : trial;
      const expectedLayout = released ? undefined : choice.layout;
      const expectedScale = released ? undefined : choice.layout !== 'fit_to_paper';
      const input = { ...body, ...choice };
      const quote = ok(await api('client', 'POST', '/scan-copy/shops', input, options)).shops[0].quote;
      const booked = ok(await api('client', 'POST', '/scan-copy/orders', { ...input,
        expectedTotalMinor: quote.totalMinor, payment: { method: 'qr_manual', reference: 'SCAN-LAYOUT-' + i,
          proofFileId: 'scan_proof_' + i } }, options), 201).order;
      assert.equal(booked.scanCopy.layout, expectedLayout);
      const path = '/orders/' + booked.id;
      ok(await api('ops', 'POST', path + '/payments/initial/confirm', { note: 'Verified' }));
      const line = (await persisted()).orderLineItems.find(entry => entry.orderId === booked.id);
      assert.equal(line.printLayout?.code, expectedLayout);
      assert.equal(line.structuredSpecSnapshot.layout, expectedLayout);
      assert.equal(line.structuredSpecSnapshot.trueScale, expectedScale);
      for (const role of ['client', 'supplier', 'ops']) {
        const view = ok(await api(role, 'GET', path)).order;
        assert.equal(view.scanCopy.layout, expectedLayout);
        assert.equal(view.scanCopy.trueScale, expectedScale);
        assert.equal(view.productionItems[0].printLayout, expectedLayout ?? null);
        assert.equal(view.productionItems[0].structuredSpec.layout, expectedLayout);
        assert.equal(view.productionItems[0].structuredSpec.trueScale, expectedScale);
        if (role === 'supplier') assert.equal(view.scanCopy.dropOffCode, undefined);
      }
    }
  });

const copyHoldMessage = 'The shop can no longer make this copy. Operations will review the order.';

async function copyHandoff(t, { released = false, simulated = false } = {}) {
  const context = await setup(t, store => {
    if (simulated) {
      for (const user of store.users) if (['client', 'supplier'].includes(user.id)) user.reviewData = true;
    }
    const listing = store.catalogItems.find(item => item.supplierServiceId === 'plans');
    listing.printLayouts = ['actual_size_centered', 'actual_size_original_position', 'fit_to_paper'];
    for (const fileId of ['paper_transfer', 'paper_difference', 'paper_refund']) {
      store.files.push({ fileId, ownerId: 'client', purpose: fileId === 'paper_refund' ? 'refund_qr' : 'payment_proof',
        state: 'ready', objectKey: 'private/' + fileId, originalFilename: 'proof.png',
        declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, createdAt: at, references: [] });
    }
  });
  const { api, db, patch } = context;
  await patch({ scanners: [{ supplierServiceId: 'plans', enabled: true, maxScanWidthMm: 914,
    scanFeesMinor: { a1: 1500, a0: 2500 } }] });
  const booking = { originalSize: 'a1', printPaper: 'a1', location, sheets: 1, supplierId: 'supplier',
    layout: 'actual_size_original_position', paperPreview: true,
    payment: { method: 'qr_manual', reference: 'COPY-TRANSFER', proofFileId: 'paper_transfer' } };
  if (released) {
    await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='client'");
    assert.equal(ok(await api('client', 'POST', '/scan-copy/orders', booking, trial), 404).error, 'not_found');
  }
  const booked = ok(await api('client', 'POST', '/scan-copy/orders', booking, released ? {} : trial), 201).order;
  const path = '/orders/' + booked.id;
  const confirm = () => api('ops', 'POST', path + '/payments/initial/confirm', { note: 'Verified' });
  const receive = (role, dropOffCode) => api(role, 'POST', path + '/scan-copy/original-received', { dropOffCode });
  const layoutLost = () => db.query('UPDATE supplier_catalog_items SET print_layouts=$1 WHERE supplier_service_id=$2',
    [['actual_size_centered', 'fit_to_paper'], 'plans']);
  return { ...context, booked, path, confirm, receive, layoutLost };
}

async function checkCopyHold(context, trigger, extra = 0) {
  const { booked, path, api, persisted } = context;
  const snapshot = await persisted();
  const [order] = snapshot.orders;
  assert.equal(order.totalMinor, booked.totalMinor);
  assert.equal(order.payments.initial.amountMinor, booked.totalMinor);
  assert.equal(order.payments.initial.status, 'confirmed');
  assert.equal(order.scanCopy.status, 'ops_review');
  await assertFrozenLayout(context.db, order.id);
  assert.equal(order.scanCopy.dropOffCode, null);
  assert.equal(order.scanCopy.dropOffDeadlineAt, null);
  assert.equal(order.scanCopy.noDropOff, null);
  assert.ok(!order.scanCopy.originalReceivedAt);
  assert.ok(!order.timeline.some(row => row.state === 'production'));
  assert.equal(order.shopRecovery.status, 'refund_requested');
  assert.equal(order.shopRecovery.holdReason, 'paper_unavailable');
  assert.equal(snapshot.orderJobs[0].state, 'needs_qa');
  assert.deepEqual(snapshot.refundRequests.map(row => [row.id, row.status, row.beforeProduction]),
    [[order.shopRecovery.refundRequestId, 'requested', true]]);
  assert.equal(snapshot.refundPayments.length, 0);
  assert.deepEqual(snapshot.orderChangePayments.map(row => row.amountMinor), extra ? [extra] : []);
  assert.deepEqual(snapshot.auditLog.filter(row => row.action === 'scan_copy.paper_unavailable').map(row => row.detail.trigger), [trigger]);
  assert.deepEqual(snapshot.notifications.filter(row => row.type === 'scan_copy_paper_unavailable' &&
    row.userId === 'client').map(row => row.body), [copyHoldMessage]);
  assert.ok(!snapshot.notifications.some(row => ['scan_copy_original_received', 'scan_copy_correction_applied',
    'shop_job_in_production'].includes(row.type)));
  const client = ok(await api('client', 'GET', path)).order;
  assert.equal(client.scanCopy.dropOffCode, null);
  assert.ok(!client.scanCopy.steps.some(step => step.status === 'current'));
  assert.ok(!ok(await api('supplier', 'GET', '/jobs')).jobs.some(job => job.id === order.id || job.orderId === order.id));
  const retry = ok(await context.confirm(), 409);
  assert.equal(retry.error, 'shop_recovery_pending');
  assert.equal(retry.message, 'Resolve the shop replacement or refund before continuing.');
  const refund = '/refund-requests/' + order.shopRecovery.refundRequestId;
  const denied = ok(await api('ops', 'POST', refund + '/reject', { expectedVersion: 1, reason: 'Attempt to close' }), 409);
  assert.equal(denied.error, 'shop_recovery_full_refund_required');
  assert.equal(denied.message, 'This shop failure requires a full refund.');
  ok(await api('client', 'PATCH', refund + '/destination', { expectedVersion: 1, qrFileId: 'paper_refund',
    provider: 'other', accountName: 'Test client', ownershipConfirmed: true }));
  ok(await api('ops', 'POST', refund + '/review', { expectedVersion: 2, destinationVerified: true, reason: 'Checked destination' }));
  const settlement = ok(await api('ops', 'POST', refund + '/settle', { expectedVersion: 3, workStopped: true,
    shopAgreement: 'No work started', deliveryEvidence: 'No delivery', shopEntitlementMinor: 0, riderEntitlementMinor: 0,
    totalMinor: booked.totalMinor + extra, reason: 'Return the verified collection' })).refund.settlement;
  assert.equal(settlement.totalMinor, booked.totalMinor + extra);
  const settled = await persisted();
  assert.equal(settled.refundRequests.length, 1);
  assert.equal(settled.orders[0].scanCopy.status, 'cancelled');
  assert.equal(settled.orderJobs[0].state, 'cancelled');
  assert.equal(settled.orders[0].totalMinor, booked.totalMinor);
  assert.ok(!settled.notifications.some(row => row.userId === 'supplier' && row.type === 'order_change_applied'));
}

for (const loss of ['service', 'layout']) {
  test('copy payment verifies once without releasing work after loss of ' + loss, { skip }, async t => {
    const context = await copyHandoff(t);
    if (loss === 'service') await context.patch({ services: { plans: false } });
    else await context.layoutLost();
    await context.db.query('UPDATE design_preview_accounts SET enabled=false');
    const confirmed = ok(await context.confirm()).order;
    assert.equal(confirmed.scanCopy.dropOffCode, null);
    assert.equal(confirmed.scanCopy.status, 'ops_review');
    const snapshot = await context.persisted();
    assert.ok(!snapshot.notifications.some(row => ['scan_copy_paid_dropoff', 'scan_copy_awaiting_dropoff',
      'ops_scan_copy_awaiting_dropoff', 'shop_job_may_start'].includes(row.type)));
    assert.ok(!snapshot.auditLog.some(row => row.action === 'scan_copy.paid_dropoff_issued'));
    await checkCopyHold(context, 'initial_payment');
  });
}

for (const role of ['supplier', 'ops']) {
  test('copy receipt by ' + role + ' rechecks layout and revokes a stale code without taking custody', { skip }, async t => {
    const context = await copyHandoff(t);
    const { dropOffCode } = ok(await context.confirm()).order.scanCopy;
    assert.match(dropOffCode, /^\d{4}$/);
    await context.layoutLost();
    const wrong = ok(await context.receive('supplier', dropOffCode === '0000' ? '1111' : '0000'), 409);
    assert.equal(wrong.error, 'scan_copy_dropoff_code_mismatch');
    assert.equal(wrong.message, 'The 4-digit drop-off code does not match.');
    assert.equal((await context.persisted()).refundRequests.length, 0);
    const blocked = ok(await context.receive(role, role === 'ops' ? undefined : dropOffCode), 409);
    assert.equal(blocked.error, 'paper_unavailable');
    assert.equal(blocked.message, copyHoldMessage);
    await checkCopyHold(context, 'original_received');
  });
}

test('a verified copy correction uses the corrected width and refunds the difference once', { skip }, async t => {
  const context = await copyHandoff(t);
  const { api, path, patch, confirm } = context;
  const { dropOffCode } = ok(await confirm()).order.scanCopy;
  const correction = ok(await api('supplier', 'POST', path + '/scan-copy/correction',
    { dropOffCode, originalSize: 'a0', sheets: 2, reason: 'Wider originals' }), 201).correction;
  const change = ok(await api('client', 'POST', path + '/scan-copy/correction/respond',
    { correctionId: correction.id, expectedVersion: correction.version, decision: 'approve' }));
  const payPath = path + '/change-requests/' + change.changeRequestId + '/payment';
  const payment = ok(await api('client', 'POST', payPath, { expectedVersion: 1, proofFileId: 'paper_difference',
    reference: 'COPY-DIFFERENCE' })).changeRequest;
  await patch({ scanners: [{ supplierServiceId: 'plans', maxScanWidthMm: 610 }] });
  const verify = () => api('ops', 'POST', payPath + '/confirm', { expectedVersion: payment.version,
    amountMinor: change.differenceMinor, reason: 'Checked transfer' }, { key: 'verify-copy-difference' });
  const verified = ok(await verify());
  assert.equal(verified.changeRequest.status, 'applied');
  assert.deepEqual(ok(await verify()), verified);
  await checkCopyHold(context, 'correction_payment', change.differenceMinor);
});

test('released copy orders ignore forged preview terms and retain their existing paid handoff', { skip }, async t => {
  const context = await copyHandoff(t, { released: true });
  await context.patch({ services: { plans: false, scanCopy: false } });
  await context.layoutLost();
  const paid = ok(await context.confirm()).order;
  assert.equal(paid.scanCopy.status, 'awaiting_dropoff');
  const received = ok(await context.receive('supplier', paid.scanCopy.dropOffCode)).order;
  assert.equal(received.state, 'production');
  const store = await context.persisted();
  assert.ok(!store.orders[0].scanCopy.paperPreview);
  assert.equal(store.refundRequests.length, 0);
});

test('a simulated preview copy with no scanner does not enter the real refund ledger', { skip }, async t => {
  const context = await copyHandoff(t, { simulated: true });
  await context.patch({ services: { scanCopy: false } });
  ok(await context.confirm());
  const saved = await context.persisted();
  assert.equal(saved.orders[0].state, 'cancelled');
  assert.equal(saved.orders[0].shopFailureRefund.simulated, true);
  assert.ok(!saved.notifications.some(row => row.type === 'scan_copy_paper_unavailable'));
  assert.equal(saved.orders[0].scanCopy.dropOffCode, null);
  assert.equal(saved.refundRequests.length, 0);
  assert.equal(saved.refundPayments.length, 0);
});

for (const started of [false, true]) {
  test('copy approval cannot start incompatible work or erase custody, started=' + started, { skip }, async t => {
    const context = await copyHandoff(t);
    const { api, path, confirm, receive, layoutLost, persisted } = context;
    const { dropOffCode } = ok(await confirm()).order.scanCopy;
    if (started) ok(await receive('supplier', dropOffCode));
    const correction = ok(await api('supplier', 'POST', path + '/scan-copy/correction',
      { dropOffCode, sheets: 2, reason: 'Extra page' }), 201).correction;
    await layoutLost();
    const response = ok(await api('client', 'POST', path + '/scan-copy/correction/respond',
      { correctionId: correction.id, expectedVersion: correction.version, decision: 'approve' }), 409);
    assert.equal(response.error, 'paper_unavailable');
    assert.equal(response.message, copyHoldMessage);
    const saved = await persisted();
    const [order] = saved.orders;
    assert.equal(order.scanCopy.pendingCorrection, null);
    assert.equal(order.scanCopy.corrections.at(-1).status, 'unavailable');
    assert.equal(order.scanCopy.sheets, 1);
    assert.equal(saved.orderChanges.length, 0);
    assert.equal(saved.orderChangePayments.length, 0);
    if (!started) return checkCopyHold(context, 'correction_approval');
    assert.equal(order.state, 'production');
    assert.ok(order.scanCopy.originalReceivedAt);
    assert.equal(order.scanCopy.status, 'ops_review');
    assert.equal(order.shopRecovery.status, 'ops_review');
    assert.equal(saved.refundRequests.length, 0);
    assert.deepEqual(saved.notifications.filter(row => row.userId === 'supplier' &&
      row.type === 'scan_copy_paper_unavailable').map(row => row.body),
      ['Stop printing and keep the original safe. Contact Operations.']);
    await checkCustodyNotice(context, saved);
  });
}

async function checkCustodyNotice({ api, db, path }, saved) {
  const [order] = saved.orders;
  const warning = saved.notifications.find(n => n.userId === 'supplier' && n.type === 'scan_copy_paper_unavailable');
  const inbox = async (actor, options) => ok(await api(actor, 'GET', '/notifications', null, options)).notifications;
  const visible = await inbox('supplier', team);
  const expected = { id: warning.id, userId: 'supplier', type: warning.type, read: false, at: warning.at,
    title: 'Pause this copy', body: 'Stop printing and keep the original safe. Contact Operations.' };
  assert.deepEqual(visible.find(row => row.id === warning.id), expected);
  assert.ok(!visible.some(row => row.orderId === order.id));
  const readPath = '/notifications/' + warning.id;
  assert.deepEqual(ok(await api('supplier', 'PATCH', readPath, { read: true }, team)).notification,
    { ...expected, read: true });
  for (const suffix of ['', '/change-requests']) ok(await api('supplier', 'GET', path + suffix, null, team), 403);
  assert.ok(!ok(await api('supplier', 'GET', '/jobs', null, team)).jobs.some(job => job.orderId === order.id || job.id === order.id));
  for (const suffix of ['', '/download-url']) ok(await api('supplier', 'GET', '/files/paper_transfer' + suffix, null, team), 403);
  assert.ok(!(await inbox('other', team)).some(row => row.id === warning.id));
  assert.ok(!(await inbox('replacement')).some(row => row.id === warning.id));
  ok(await api('other', 'PATCH', readPath, { read: false }, team), 403);

  const device = { userId: 'supplier', appRole: 'supplier' };
  assert.equal(deviceAcceptsNotification(saved, device, warning, at), true);
  for (const appRole of [null, 'client', 'rider', 'ops_admin'])
    assert.equal(deviceAcceptsNotification(saved, { ...device, appRole }, warning, at), false);
  const tainted = { ...warning, title: 'Private title', body: 'Private body', imageUrl: 'https://example.invalid/photo' };
  const stream = formatNotificationEvent(tainted, order);
  assert.deepEqual(JSON.parse(stream.split('data: ')[1]), expected);
  const push = pushMessageFor(tainted, {});
  assert.deepEqual(push.data, { type: warning.type, notificationId: warning.id, at: warning.at });
  assert.equal(push.title, 'GRIDGO update');
  assert.equal(push.body, 'Open GRIDGO for the latest update.');
  assert.equal(push.image, undefined);
  for (const edit of [
    row => { row.state = 'cancelled'; },
    row => { row.supplierId = 'replacement'; },
    row => { row.scanCopy.originalReturnedAt = at; },
    row => { row.scanCopy.originalReceivedAt = null; },
    row => { row.scanCopy.originalReceivedShopId = 'replacement'; },
    row => { row.scanCopy.paperPreview = false; },
    row => { row.shopRecovery.originalSupplierId = 'replacement'; },
    row => { row.shopRecovery.holdReason = 'other'; },
    row => { row.reviewData = true; },
  ]) {
    const current = structuredClone(order);
    edit(current);
    const snapshot = { ...saved, orders: [current] };
    assert.equal(deviceAcceptsNotification(snapshot, device, warning, at), false);
  }
  for (const [role, status] of [['staff', 'active'], ['owner', 'removed'], ['owner', 'pending']]) {
    const snapshot = { ...saved, shopMemberships: [{ shopId: 'supplier', userId: 'supplier', role, status }] };
    assert.equal(deviceAcceptsNotification(snapshot, device, warning, at), false);
  }
  assert.equal(notificationVisible(saved, warning, 'supplier', 'client'), false);
  assert.equal(notificationVisible(saved, { ...warning, shopId: 'replacement' }, 'supplier', 'supplier'), false);
  assert.equal(notificationVisible(saved, { ...warning, type: 'scan_copy_original_received' }, 'supplier', 'supplier'), false);

  // A request for a refund does not transfer custody, nor does withdrawal.
  assert.equal(order.scanCopy.originalReceivedShopId, 'supplier');
  const refund = ok(await api('client', 'POST', path + '/shop-recovery/refund',
    { recoveryId: order.shopRecovery.id })).recovery;
  assert.equal(refund.status, 'refund_requested');
  assert.ok((await inbox('supplier', team)).some(row => row.id === warning.id));
  ok(await api('client', 'POST', '/refund-requests/' + refund.refundRequestId + '/withdraw',
    { expectedVersion: 1, reason: 'Ask Operations for assistance' }));
  assert.equal(ok(await api('client', 'GET', path + '/shop-recovery')).recovery.status, 'ops_review');
  assert.ok((await inbox('supplier', team)).some(row => row.id === warning.id));
  ok(await api('supplier', 'GET', path, null, team), 403);

  // A valid second shop context must not expose a personal notice from the first.
  await db.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
    VALUES ('replacement','supplier','staff','active',$1,$1)`, [at]);
  const anotherShop = { headers: { ...team.headers, 'X-GRIDGO-Shop-Id': 'replacement' } };
  assert.ok(!(await inbox('supplier', anotherShop)).some(row => row.id === warning.id));
  ok(await api('supplier', 'PATCH', readPath, { read: false }, anotherShop), 403);

  const member = ok(await api('supplier', 'POST', '/me/shop-team/pin-staff', { name: 'Worker', pin: '1234' }, team), 201).member;
  const selected = ok(await api('supplier', 'POST', '/me/shop-team/working/select',
    { pinStaffId: member.id, pin: '1234' }, team));
  const worker = { headers: { ...team.headers, 'X-GRIDGO-Worker-Token': selected.token } };
  assert.equal(ok(await api('supplier', 'GET', '/notifications', null, worker), 403).error, 'shop_owner_required');
  // The worker boundary denies this route before inspecting the token.
  assert.equal(ok(await api('supplier', 'GET', '/notifications', null, team), 403).error, 'shop_owner_required');
}

test('a registered manager and a separate owner receive only their own custody permissions', { skip }, async t => {
  const { api, db, path, confirm, receive, layoutLost, persisted } = await copyHandoff(t);
  const { dropOffCode } = ok(await confirm()).order.scanCopy;
  ok(await receive('supplier', dropOffCode));
  const correction = ok(await api('supplier', 'POST', path + '/scan-copy/correction',
    { sheets: 2, reason: 'Extra sheet' }), 201).correction;

  // The registering account still holds the supplier role. The owner has
  // access through shop membership alone, plus Staff access at another shop.
  await db.transaction(async () => {
    const store = await loadStore(db);
    for (const row of store.shopMemberships.filter(row => row.shopId === 'supplier')) {
      row.role = row.userId === 'other' ? 'owner' : 'staff';
    }
    store.shopTeamMemberSettings.push({ shopId: 'supplier', userId: 'supplier', manager: true, jobAlerts: true });
    store.shopMemberships.push({ shopId: 'replacement', userId: 'other', role: 'staff',
      status: 'active', createdAt: at, updatedAt: at });
    for (const [userId, appRole] of [['supplier', 'supplier'], ['other', 'supplier'], ['other', 'client']]) {
      const id = 'device_' + userId + '_' + appRole;
      store.deviceTokens.push({ id, userId, token: id, platform: 'android', appRole, createdAt: at, updatedAt: at });
    }
    await saveStore(db, store);
  });
  await layoutLost();
  assert.equal(ok(await api('client', 'POST', path + '/scan-copy/correction/respond',
    { decision: 'decline', correctionId: correction.id, expectedVersion: correction.version }), 409).error,
    'paper_unavailable');
  const saved = await persisted();
  const warnings = saved.notifications.filter(n => n.appRole === 'supplier' && n.type === 'scan_copy_paper_unavailable');
  assert.deepEqual(warnings.map(n => [n.userId, n.shopId]), [['other', 'supplier']]);
  const [warning] = warnings;
  const readPath = '/notifications/' + warning.id;
  const notice = async (person, options) => ok(await api(person, 'GET', '/notifications', null, options))
    .notifications.find(n => n.id === warning.id);
  const expected = { id: warning.id, userId: 'other', type: warning.type, read: false, at: warning.at,
    title: 'Pause this copy', body: 'Stop printing and keep the original safe. Contact Operations.' };
  assert.deepEqual(await notice('other', team), expected);
  assert.equal(await notice('other', { headers: { 'X-GRIDGO-Role': 'client' } }), undefined);
  const anotherShop = { headers: { ...team.headers, 'X-GRIDGO-Shop-Id': 'replacement' } };
  assert.equal(await notice('other', anotherShop), undefined);
  assert.equal(await notice('supplier', team), undefined);
  ok(await api('other', 'PATCH', readPath, { read: true }, anotherShop), 403);
  ok(await api('supplier', 'PATCH', readPath, { read: true }, team), 403);
  ok(await api('other', 'GET', path, null, team), 403);
  assert.deepEqual(ok(await api('other', 'PATCH', readPath, { read: true }, team)).notification,
    { ...expected, read: true });

  const { rows } = await db.query('SELECT notification_id,device_id,user_id FROM notification_push_outbox WHERE notification_id=$1', [warning.id]);
  assert.deepEqual(rows, [{ notification_id: warning.id, device_id: 'device_other_supplier', user_id: 'other' }]);
  const deliverable = async () => {
    const delivery = await loadPushDeliveryStore(db, rows);
    return deviceAcceptsNotification(delivery, delivery.deviceTokens[0], delivery.notifications[0], at);
  };
  assert.equal(await deliverable(), true);
  for (const change of [{ accountStatus: 'suspended' }, { reviewData: true }]) {
    const snapshot = { ...saved, users: saved.users.map(u => u.id === 'other' ? { ...u, ...change } : u) };
    assert.equal(notificationVisible(snapshot, warning, 'other', 'supplier'), false);
  }
  const member = ok(await api('other', 'POST', '/me/shop-team/pin-staff', { name: 'Worker', pin: '1234' }, team), 201).member;
  const claims = { sid: 'shared_device' };
  const selected = ok(await api('other', 'POST', '/me/shop-team/working/select',
    { pinStaffId: member.id, pin: '1234' }, { ...team, claims }));
  const worker = { claims, headers: { ...team.headers, 'X-GRIDGO-Worker-Token': selected.token } };
  assert.equal(ok(await api('other', 'GET', '/notifications', null, worker), 403).error, 'shop_owner_required');

  // A queued warning neither follows a transfer nor survives demotion or removal.
  await db.query("UPDATE shop_memberships SET role=CASE WHEN user_id='supplier' THEN 'owner' ELSE 'staff' END WHERE shop_id='supplier'");
  assert.equal(await notice('supplier', team), undefined);
  assert.equal(await notice('other', team), undefined);
  ok(await api('other', 'PATCH', readPath, { read: false }, team), 403);
  assert.equal(await deliverable(), false);
  await db.query("UPDATE shop_memberships SET status='removed' WHERE shop_id='supplier' AND user_id='other'");
  assert.equal(await deliverable(), false);
  assert.equal(await notice('other', anotherShop), undefined);
});

for (const started of [false, true]) {
  for (const stage of ['proposal', 'decline']) {
    test('counter ' + stage + ' stops an incompatible booking, original received=' + started, { skip }, async t => {
      const context = await copyHandoff(t);
      const { api, path, confirm, receive, layoutLost, persisted, booked } = context;
      const { dropOffCode } = ok(await confirm()).order.scanCopy;
      if (started) ok(await receive('supplier', dropOffCode));
      const propose = (actor, code) => api(actor, 'POST', path + '/scan-copy/correction',
        { dropOffCode: code, sheets: 2, reason: 'Extra sheet' });
      let blocked;
      if (stage === 'proposal') {
        await layoutLost();
        ok(await propose('replacement', dropOffCode), 403);
        if (!started) {
          for (const actor of ['supplier', 'ops']) {
            const wrong = ok(await propose(actor, dropOffCode === '0000' ? '1111' : '0000'), 409);
            assert.equal(wrong.error, 'scan_copy_dropoff_code_mismatch');
            assert.equal(wrong.message, 'The 4-digit drop-off code does not match.');
          }
        }
        assert.ok(!(await persisted()).orders[0].shopRecovery);
        blocked = ok(await propose('supplier', dropOffCode), 409);
      } else {
        const correction = ok(await propose('supplier', dropOffCode), 201).correction;
        const decline = version => api('client', 'POST', path + '/scan-copy/correction/respond',
          { decision: 'decline', correctionId: correction.id, expectedVersion: version });
        await layoutLost();
        assert.equal(ok(await decline(correction.version + 1), 409).error, 'scan_copy_correction_stale');
        assert.ok(!(await persisted()).orders[0].shopRecovery);
        blocked = ok(await decline(correction.version), 409);
        assert.equal(ok(await decline(correction.version), 409).error, 'shop_recovery_pending');
      }
      assert.equal(blocked.error, 'paper_unavailable');
      assert.equal(blocked.message, copyHoldMessage);
      for (const [route, body] of [['/scan-copy/ready', {}], ['/transition', { state: 'ready_for_dispatch' }]]) {
        assert.equal(ok(await api('supplier', 'POST', path + route, body), 403).error, 'forbidden');
        assert.equal(ok(await api('ops', 'POST', path + route, body), 409).error, 'shop_recovery_pending');
      }
      const saved = await persisted();
      const [order] = saved.orders;
      assert.equal(order.totalMinor, booked.totalMinor);
      assert.equal(order.scanCopy.status, 'ops_review');
      assert.ok(!order.scanCopy.pendingCorrection);
      assert.equal(order.scanCopy.sheets, 1);
      assert.deepEqual(order.scanCopy.corrections.map(row => row.status), stage === 'decline' ? ['declined'] : []);
      assert.equal(saved.orderChanges.length, 0);
      assert.equal(saved.orderChangePayments.length, 0);
      assert.ok(!saved.notifications.some(row => row.type === 'scan_copy_correction_declined'));
      const trigger = 'correction_' + stage;
      if (!started) return checkCopyHold(context, trigger);
      assert.equal(order.state, 'production');
      assert.ok(order.scanCopy.originalReceivedAt);
      assert.equal(order.shopRecovery.status, 'ops_review');
      assert.equal(saved.refundRequests.length, 0);
      assert.deepEqual(saved.auditLog.filter(row => row.action === 'scan_copy.paper_unavailable')
        .map(row => row.detail.trigger), [trigger]);
      assert.equal(ok(await api('supplier', 'GET', '/notifications', null, team)).notifications
        .filter(row => row.type === 'scan_copy_paper_unavailable').length, 1);
    });
  }
}

for (const released of [false, true]) {
  test('declining a correction preserves a viable booking, released=' + released, { skip }, async t => {
    const { api, path, patch, confirm, receive, persisted, layoutLost } = await copyHandoff(t, { released });
    const { dropOffCode } = ok(await confirm()).order.scanCopy;
    ok(await receive('supplier', dropOffCode));
    const propose = originalSize => api('supplier', 'POST', path + '/scan-copy/correction',
      { originalSize, sheets: 2, reason: 'Check original' });
    const width = maxScanWidthMm => patch({ scanners: [{ supplierServiceId: 'plans', maxScanWidthMm }] });
    if (!released) {
      await width(610);
      assert.equal(ok(await propose('a0'), 409).error, 'paper_unavailable');
      assert.equal(ok(await propose('a2'), 409).error, 'scan_copy_size_not_priced');
      await width(914);
    } else await layoutLost();
    const correction = ok(await propose(released ? 'a1' : 'a0'), 201).correction;
    const answer = decision => api('client', 'POST', path + '/scan-copy/correction/respond',
      { decision, correctionId: correction.id, expectedVersion: correction.version });
    if (!released) {
      await width(610);
      assert.equal(ok(await answer('approve'), 409).error, 'paper_unavailable');
    }
    assert.equal(ok(await answer('decline')).order.scanCopy.status, 'scanning_and_printing');
    const saved = await persisted();
    assert.ok(!saved.orders[0].shopRecovery);
    assert.equal(saved.refundRequests.length, 0);
    assert.ok(!saved.notifications.some(row => row.type === 'scan_copy_paper_unavailable'));
    assert.equal(ok(await api('supplier', 'POST', path + '/scan-copy/ready', {})).order.state, 'ready_for_dispatch');
  });
}
