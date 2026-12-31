import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { closeAttempt, openRefundedReplacementChoices } from '../src/express-accept-first.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { marketReminderDue, queueMarketReminders } from '../src/market-admin.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { legacyPaperListing, paperFixture, signupPaperListings, at, request } from './fixtures/paper-prices.js';
import { id } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;
const mine = '/me/paper-prices',
  desk = '/admin/market-prices';
const trial = { headers: { 'X-GRIDGO-Paper-Preview': '1' } };
const file = {
  fileId: 'pages',
  copies: 1,
  paper: 'a3',
  sides: 'one',
  colour: 'bw',
  layout: 'fit_to_paper',
  acceptedWarnings: [],
};
const initial = { a4: { bw: 500, light: 1000, full: 1000 }, a3: { bw: 2000, light: 4500, full: 4500 } };
function ok(reply, status = 200) {
  assert.equal(reply.status, status, JSON.stringify(reply.body));
  return reply.body;
}
async function setup(t, ceo = 'admin', configure) {
  const db = createDatabase(process.env);
  t.after(async () => {
    try {
      await db.query('UPDATE preview_market_prices SET enabled=true,version=1,rates=$1', [initial]);
    } finally {
      await db.close();
    }
  });
  await resetDatabase(
    db,
    'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE',
  );
  const store = paperFixture();
  store.users.find((u) => u.id === 'replacement').reviewData = true;
  store.userRoleMemberships.push({ userId: 'replacement', role: 'super_admin', createdAt: at });
  configure?.(store);
  await db.transaction(() => saveStore(db, store));
  await db.query(
    "INSERT INTO design_preview_accounts(user_id,enabled) SELECT id,true FROM users WHERE id <> 'rider'",
  );
  await db.query('UPDATE preview_market_prices SET enabled=true,version=1,rates=$1', [initial]);
  const api = await apiForTest(t, { ...domainClockEnv(at), GRIDGO_CEO_USER_ID: ceo });
  const read = async () => ok(await api('supplier', 'GET', mine)).paperPrices;
  const patch = async (body) =>
    ok(await api('supplier', 'PATCH', mine, { expectedVersion: (await read()).version, ...body })).paperPrices;
  const enable = () => patch({ services: { documents: true }, sizes: { documents: { a3: true } } });
  const admin = async () => ok(await api('admin', 'GET', desk)).marketPrices;
  const map = async () => ok(await api('client', 'POST', '/express/shops', request(file), trial)).shops;
  const persisted = () => db.transaction(() => loadStore(db));
  return { db, api, read, patch, enable, admin, map, persisted };
}

test('scoped signup quotes and checkout agree after the platform rates change', { skip }, async t => {
  const { api, patch, read, persisted } = await setup(t, 'admin', signupPaperListings);
  await patch({ services: { documents: true }, sizes: { documents: { a4: true } } });
  const { version } = ok(await api('admin', 'GET', '/settings'));
  ok(await api('admin', 'PATCH', '/settings', {
    expectedVersion: version, reason: 'Update platform rates', expressRates: { bwMinor: 400, colourMinor: 600 },
  }));
  assert.deepEqual((await read()).market.rows.a4.bw, { priceMinor: 500, priceSource: 'market' });
  const body = request({ ...file, paper: 'a4' });
  const [card] = ok(await api('client', 'POST', '/express/shops', body, trial)).shops;
  assert.equal(card.quote.printingMinor, 1500);
  assert.equal(card.priceSource, 'market');
  assert.equal(card.cheapestEligible, false);
  const draft = ok(await api('client', 'POST', '/express/drafts', { ...body, supplierId: 'supplier' }, trial), 201);
  assert.equal(draft.quote.totalMinor, card.price.totalMinor);
  const { order } = ok(await api('client', 'POST', '/me/carts/' + draft.cartId + '/checkout',
    { looksRight: true, expressConfirmation: draft.confirmation }, trial), 201);
  assert.equal(order.totalMinor, card.price.totalMinor);
  assert.equal(order.expressOrder.priceSource, 'market');
  assert.equal(order.expressOrder.printSettings[0].rateMinor, undefined);
  assert.equal((await persisted()).orders.find(o => o.id === order.id).supplierSubtotalMinor, 1500);
});

test(
  'only the designated enrolled Super Admin edits the current audience with optimistic locking',
  { skip },
  async (t) => {
    const { db, api, admin, enable, persisted } = await setup(t);
    await enable();
    const policy = await admin();
    assert.equal(policy.canEdit, true);
    assert.deepEqual(policy.rates, initial);
    assert.deepEqual(
      policy.shops.map((s) => [s.shopId, s.marketCount]),
      [['supplier', 3]],
    );
    const body = { expectedVersion: policy.version, rates: { a3: { bw: 2300 } }, reason: 'Preview test' };
    for (const who of ['client', 'supplier', 'ops']) ok(await api(who, 'PATCH', desk, body), 403);
    const selected = { headers: { 'X-GRIDGO-Role': 'super_admin' } };
    ok(await api('replacement', 'PATCH', desk, body, selected), 403);
    const review = async () => ok(await api('replacement', 'GET', desk, null, selected)).marketPrices;
    assert.deepEqual((await review()).shops, []);
    ok(await api('admin', 'PATCH', desk, { ...body, reviewData: true }), 400);
    const writes = await Promise.all([1, 2].map(() => api('admin', 'PATCH', desk, body)));
    assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await admin()).rates.a3.bw, 2300);
    assert.deepEqual((await review()).rates, initial);
    assert.equal((await persisted()).auditLog.filter((e) => e.action === 'market_prices.updated').length, 1);
    await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='admin'");
    ok(await api('admin', 'GET', desk), 404);
    ok(await api('admin', 'PATCH', desk, body), 404);
  },
);

test('market card and checkout use the preview document limit for price discussion', { skip }, async (t) => {
  const { api, db, enable, persisted } = await setup(t);
  await enable();
  await db.query("UPDATE platform_settings SET settings = jsonb_set(settings, '{fixedPriceExpress}', '{\"enabled\":true}')");
  await db.query("INSERT INTO preview_big_order_limits VALUES ('ap_document_printing', 2000, 2)");
  const body = request({ ...file, copies: 500, pageRange: '1-2' });
  const [card] = ok(await api('client', 'POST', '/express/shops', body, trial)).shops;
  assert.equal(card.priceSource, 'market');
  assert.equal(card.canDiscussPrice, false);
  const draft = ok(await api('client', 'POST', '/express/drafts', { ...body, supplierId: 'supplier' }, trial), 201);
  const { order } = ok(await api('client', 'POST', '/me/carts/' + draft.cartId + '/checkout',
    { looksRight: true, expressConfirmation: draft.confirmation }, trial), 201);
  const saved = (await persisted()).orders.find(o => o.id === order.id);
  const [product] = saved.bigOrderDecision.products;
  assert.deepEqual([product.orderedQuantity, product.limitQuantity], [1000, 2000]);
  assert.equal(saved.expressOrder.priceMode, 'fixed');
});

test('unset designation denies all edits, including to the switch', { skip }, async (t) => {
  const { api, admin } = await setup(t, '');
  assert.equal((await admin()).canEdit, false);
  ok(await api('admin', 'PATCH', desk, { enabled: false, expectedVersion: 1, reason: 'No designation' }), 403);
});

test(
  'owner choice, scoped preview reads, send, persisted sources, policy switch and frozen acceptance',
  { skip },
  async (t) => {
    const { api, db, read, patch, enable, map, persisted } = await setup(t);
    assert.equal((await read()).market.enabled, true);
    assert.equal((await read()).market.needsChoice, false);
    await db.query("INSERT INTO preview_market_shops(shop_id,existing) VALUES('supplier',true)");
    assert.equal((await read()).market.needsChoice, true);
    assert.equal((await enable()).market.marketCount, 3);
    assert.equal((await patch({ marketEnabled: false })).market.needsChoice, false);
    assert.equal((await map()).length, 0);
    await patch({ marketEnabled: true });
    const card = (await map())[0];
    assert.equal(card.quote.printingMinor, 6000);
    assert.equal(card.priceSource, 'market');
    assert.equal(card.cheapestEligible, false);
    const path = '/express/shops/locations?productType=documents&paper=a3';
    assert.ok(
      ok(await api('client', 'GET', path, null, trial)).shops.some((shop) => shop.supplierId === 'supplier'),
    );
    const released = ok(await api('client', 'POST', '/express/shops', { ...request(file), paperPreview: true }));
    assert.ok(!released.shops.some((s) => s.priceSource || s.quote?.printingMinor === 6000));
    const draft = ok(
      await api('client', 'POST', '/express/drafts', { ...request(file), supplierId: 'supplier' }, trial),
      201,
    );
    const checkout = { looksRight: true, expressConfirmation: draft.confirmation };
    const order = ok(
      await api('client', 'POST', '/me/carts/' + draft.cartId + '/checkout', checkout, trial),
      201,
    ).order;
    assert.equal(order.expressOrder.printSettings[0].priceSource, 'market');
    assert.equal(order.expressOrder.printSettings[0].rateMinor, undefined);
    const stored = await persisted();
    const line = stored.orderLineItems.find((l) => l.orderId === order.id);
    assert.equal(line.expressPrint.priceSource, 'market');
    assert.equal(line.expressPrint.rateMinor, 2000);
    assert.equal(
      stored.auditLog.find((e) => e.orderId === order.id && e.action === 'order_match.checkout').detail
        .printTerms[0].priceSource,
      'market',
    );
    await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='supplier'");
    assert.equal((await map()).length, 0);
    await db.query("UPDATE design_preview_accounts SET enabled=true WHERE user_id='supplier'");
    assert.equal((await map())[0].priceSource, 'market');
    await patch({ marketEnabled: false });
    await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='supplier'");
    ok(await api('admin', 'PATCH', desk, { expectedVersion: 1, enabled: false, reason: 'Pause preview' }));
    assert.equal((await map()).length, 0);
    ok(await api('supplier', 'POST', '/orders/' + order.id + '/express/accept', {}));
    assert.equal((await persisted()).orders.find((o) => o.id === order.id).totalMinor, card.price.totalMinor);
  },
);

test(
  'weekly queue deduplicates in the transaction and stops on withdrawal or owner opt-out',
  { skip },
  async (t) => {
    const { db, patch, enable, persisted } = await setup(t);
    await enable();
    const instant = (days) => new Date(Date.parse(at) + days * 86400000).toISOString();
    const queue = (days) =>
      db.transaction(async () => {
        const store = await loadStore(db);
        const changed = await queueMarketReminders(db, store, { at: instant(days), id });
        if (changed) await saveStore(db, store);
        return changed;
      });
    assert.equal(await queue(0), true);
    assert.equal(await queue(0), false);
    assert.equal(await marketReminderDue(db, instant(6)), false);
    assert.equal(await queue(7), true);
    await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='supplier'");
    assert.equal(await queue(14), false);
    await db.query("UPDATE design_preview_accounts SET enabled=true WHERE user_id='supplier'");
    await db.query("UPDATE shop_memberships SET role='staff' WHERE shop_id='supplier' AND user_id='supplier'");
    assert.equal(await queue(15), false);
    await db.query("UPDATE shop_memberships SET role='owner' WHERE shop_id='supplier' AND user_id='supplier'");
    await patch({ marketEnabled: false });
    assert.equal(await queue(16), false);
    const reminders = (await persisted()).notifications.filter((n) => n.type === 'market_price_reminder');
    assert.deepEqual(
      reminders.map((n) => n.userId),
      ['supplier', 'supplier'],
    );
  },
);

test('a sent A3 market order cannot be accepted with only A4 active', { skip }, async (t) => {
  const { api, db, enable, persisted } = await setup(t, 'admin', (store) => {
    const item = legacyPaperListing(store, 'documents');
    item.expressPricing = { a4: { bw: 400 } };
    const size = store.catalogOptions.find((option) => option.label === 'Long');
    Object.assign(size, { id: 'size_a3', label: 'A3' });
  });
  await enable();
  const draft = ok(
    await api('client', 'POST', '/express/drafts', { ...request(file), supplierId: 'supplier' }, trial),
    201,
  );
  const order = ok(
    await api('client', 'POST', '/me/carts/' + draft.cartId + '/checkout',
      { looksRight: true, expressConfirmation: draft.confirmation }, trial),
    201,
  ).order;
  const saved = async () => (await persisted()).orders.find((row) => row.id === order.id);
  const terms = (await saved()).expressOrder.printSettings;
  assert.equal(terms[0].priceSource, 'market');
  assert.equal(terms[0].rateMinor, 2000);
  const accept = () => api('supplier', 'POST', '/orders/' + order.id + '/express/accept', {});
  await db.query("UPDATE supplier_catalog_options SET active=false WHERE id='size_a3'");
  assert.equal(ok(await accept(), 409).error, 'paper_unavailable');
  assert.equal((await saved()).shopAcceptance.status, 'pending');
  await db.query("UPDATE supplier_catalog_options SET active=true WHERE id='size_a3'");
  ok(await api('admin', 'PATCH', desk, { expectedVersion: 1, enabled: false, reason: 'Pause preview' }));
  ok(await accept());
  const accepted = await saved();
  assert.deepEqual(accepted.expressOrder.printSettings, terms);
  assert.equal(accepted.totalMinor, draft.quote.totalMinor);
});

test('a lone cancelled preview attempt quotes live market rates after the replacement refund', { skip }, async (t) => {
  const { api, db, enable, patch, persisted } = await setup(t, 'admin', (store) => {
    store.users.find(u => u.id === 'replacement').reviewData = false;
    Object.assign(store.catalogItems.find(row => row.id === 'item_replacement'), {
      subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page',
      printLayouts: ['fit_to_paper'], expressPricing: { a4: { bw: 800 } },
    });
    store.supplierServices.find(row => row.id === 'service_replacement').categoryCode = 'document_publication';
  });
  await enable();
  const body = { ...request({ ...file, paper: 'a4', fileId: 'plan' }), supplierId: 'replacement' };
  const draft = ok(await api('client', 'POST', '/express/drafts', body, trial), 201);
  const { order } = ok(await api('client', 'POST', '/me/carts/' + draft.cartId + '/checkout',
    { looksRight: true, expressConfirmation: draft.confirmation }, trial), 201);

  // Seed the refund boundary. The proposed A3 file needs a market rate
  // even though the original A4 file was entirely shop-priced.
  await db.transaction(async () => {
    const store = await loadStore(db);
    assert.equal(store.orders.length, 1);
    const [source] = store.orders;
    const e = source.expressOrder;
    assert.equal(e.printSettings[0].priceSource, 'shop');
    source.shopAcceptance.status = 'withdrawn';
    e.fileReplacements = [{ id: 'change', index: 0, requestFile: file, shopAnswer: 'declined',
      lineItemId: store.orderLineItems[0].id, product: { type: 'documents', requiresManualSelection: true } }];
    e.fileReplacementRefund = { replacementId: 'change', status: 'owed' };
    closeAttempt(store, source, { at, id }, { reason: 'Replacement declined' });
    openRefundedReplacementChoices(store, source, { at, id });
    await saveStore(db, store);
  });
  const path = '/orders/' + order.id + '/express/reroute';
  const shops = async () => ok(await api('client', 'GET', path + '/shops')).shops;
  const pick = (card) => api('client', 'POST', path, {
    action: 'pick', supplierId: card.supplierId, expectedTotalMinor: card.quote.totalMinor,
  });
  const [first] = await shops();
  assert.equal(first.supplierId, 'supplier');
  assert.equal(first.priceSource, 'market');
  assert.equal(first.quote.printingMinor, 6000);
  ok(await api('admin', 'PATCH', desk, { expectedVersion: 1, enabled: false, reason: 'Pause market' }));
  assert.deepEqual(await shops(), []);
  assert.equal(ok(await pick(first), 409).error, 'express_shop_unavailable');
  ok(await api('admin', 'PATCH', desk, {
    expectedVersion: 2, enabled: true, rates: { a3: { bw: 2300 } }, reason: 'Resume with new rate',
  }));
  await patch({ marketEnabled: false });
  assert.deepEqual(await shops(), []);
  await patch({ marketEnabled: true });
  const [current] = await shops();
  assert.equal(current.quote.printingMinor, 6900);
  assert.equal(ok(await pick(first), 409).error, 'express_price_changed');
  const next = ok(await pick(current));
  const saved = await persisted();
  const original = saved.orders.find(row => row.id === order.id);
  assert.equal(original.state, 'cancelled');
  assert.equal(original.totalMinor, draft.quote.totalMinor);
  assert.equal(original.expressOrder.fileReplacementRefund.status, 'paid');
  const successor = saved.orders.find(row => row.id === next.orderId);
  assert.equal(successor.expressOrder.printSettings[0].priceSource, 'market');
  assert.equal(successor.supplierSubtotalMinor, 6900);
  assert.equal(successor.payments.initial.status, 'not_submitted');
});
