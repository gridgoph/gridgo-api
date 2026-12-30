import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase, DOMAIN_MUTATION_LOCK } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import { addPartner, addMember } from './fixtures/organization-members.js';
import { checkoutFixture, liveCheckoutDeadline } from './helpers/promotion-checkout.mjs';

const skip = !process.env.DATABASE_URL;
const device = { id: 'install', platform: 'android', appVersion: '1.0.1200' };

function organization(store) {
  const at = new Date().toISOString();
  Object.assign(store.users.find(user => user.id === 'client'), { accountType: 'organization', orgName: 'Sample Guild' });
  Object.assign(store.clientProfiles.find(profile => profile.userId === 'client'), { clientKind: 'business', businessName: 'Sample Guild', businessNature: 'Student organization' });
  store.approvalCases.push({ id: 'case_client', userId: 'client', kind: 'business_client', status: 'approved', version: 1,
    applicationRevision: 1, submittedAt: at, decidedAt: at, createdAt: at, updatedAt: at });
}
function member(store) {
  const at = new Date().toISOString();
  addPartner(store, { at, perk: { endsAt: new Date(Date.now() + 90 * 86400000).toISOString() } });
  addMember(store, 'client', { at });
}

/** The spec a listing must carry before Operations can approve an edit to it. */
function reviewable(store) {
  const at = new Date().toISOString();
  store.catalogOptionGroups.push({ id: 'paper', catalogItemId: 'item_supplier', name: 'Paper', kind: 'spec', selectionMode: 'single', required: true, sortOrder: 0, createdAt: at, updatedAt: at });
  store.catalogOptions.push({ id: 'matte', optionGroupId: 'paper', label: 'Matte', priceModifierMinor: 0, active: true, sortOrder: 0, createdAt: at, updatedAt: at });
}

async function setup(t, { configure = () => {}, voucher = 0, percent = 100 } = {}) {
  const db = createDatabase(process.env); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, voucher_campaigns, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = checkoutFixture({ percent, ...(voucher ? { amount: voucher } : {}), promotionEndsAt: new Date(Date.now() + 30 * 86400000).toISOString() });
  if (!voucher) { store.vouchers = []; store.voucherLedger = []; store.voucherCampaigns = []; }
  else for (const row of store.vouchers) row.expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  store.files.push({ ...structuredClone(store.files.find(file => file.fileId === 'receipt')), fileId: 'receipt2', objectKey: 'private/receipt2' });
  configure(store);
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t);
  const call = async (user, method, path, body, expected = 200) => {
    const response = await api(user, method, path, body);
    assert.equal(response.status, expected, `${path}: ${JSON.stringify(response.body)}`);
    return response.body;
  };
  const read = async path => (await call('client', 'GET', path)).cart;
  const makeCart = async (shops = 1, quantity = 7) => {
    const path = `/me/carts/${(await call('client', 'POST', '/me/carts', { fulfillmentMode: 'delivery', defaultDropoff: store.orders[0].dropoff }, 201)).cart.id}`;
    for (const item of ['item_supplier', 'item_replacement'].slice(0, shops)) {
      await call('client', 'POST', `${path}/lines`, { catalogItemId: item, quantity, optionIds: configure === reviewable ? ['matte'] : [], artworkFileId: 'artwork', deadline: liveCheckoutDeadline() }, 201);
    }
    return path;
  };
  // The price every app shows, moved as an approved edit moves it.
  const price = (minor, item = 'item_supplier') => db.query('UPDATE supplier_catalog_items SET base_price_minor=$1, version=version+1 WHERE id=$2', [minor, item]);
  const state = async () => {
    const now = await loadStore(db);
    // Timers nudge the fixture's own running order, whatever checkout does.
    for (const key of ['notifications', 'auditLog']) now[key] = now[key].filter(row => row.orderId !== 'order' && row.entityId !== 'order');
    return Object.fromEntries(['orders', 'orderJobs', 'orderInvoices', 'baskets', 'files', 'carts', 'cartLines', 'vouchers', 'voucherReservations',
      'voucherLedger', 'memberPerkUses', 'auditLog', 'notifications'].map(key => [key, now[key]]));
  };
  // A shop's edit waits for Operations; the client's price moves when they approve it.
  const edit = async minor => {
    const { version } = (await call('supplier', 'GET', '/me/catalog-items')).items.find(row => row.id === 'item_supplier');
    return (await call('supplier', 'PATCH', '/me/catalog-items/item_supplier', { expectedVersion: version, basePriceMinor: minor })).item;
  };
  const approve = async item => call('ops', 'POST', `/ops/catalog-reviews/${item.id}/decision`, { expectedVersion: item.version, status: 'approved', photosUnbranded: true });
  return { db, api, call, read, makeCart, price, state, edit, approve };
}

const payment = (cart, method) => method === 'cash' ? { method: 'cash' }
  : cart.clientQuote.downpaymentMinor === 0 ? undefined : { method: 'qr_manual', reference: 'AMOUNTS-1', proofFileId: 'receipt' };
const perk = cart => ({ expectedMemberPerkMinor: cart.clientQuote.memberPerkMinor });
/** What the released app sends, and what the next one adds. */
const oldBody = (cart, method) => ({ payment: payment(cart, method), ...perk(cart),
  approval: { accepted: true, method: 'one_tap', device, expectedCartVersion: cart.version } });
const newBody = (cart, method) => ({ ...oldBody(cart, method), expectedTotalMinor: cart.clientQuote.totalMinor,
  expectedDueNowMinor: method === 'cash' ? cart.clientQuote.totalMinor : cart.clientQuote.downpaymentMinor });

const CASES = {
  'one shop': {},
  'one shop, 75 percent now': { percent: 75 },
  'several shops': { shops: 2 },
  'one shop in cash': { method: 'cash', configure: store => { store.settings.cash.enabled = true; } },
  'one shop in cash, 75 percent setting': { method: 'cash', percent: 75, configure: store => { store.settings.cash.enabled = true; } },
  'several shops in cash': { shops: 2, method: 'cash', configure: store => { store.settings.cash.enabled = true; } },
  'a voucher for part': { voucher: 2000 },
  'a voucher for part, 75 percent now': { voucher: 2000, percent: 75 },
  'a voucher for all': { voucher: 900000 },
  'a voucher over several shops': { shops: 2, voucher: 3333 },
  'a member perk': { configure: member },
  'a member perk over several shops': { shops: 2, configure: member },
  'an organization discount': { configure: organization },
  'an organization discount over several shops': { shops: 2, configure: organization },
};

for (const [name, { shops = 1, method = 'qr', ...options }] of Object.entries(CASES)) {
  test(`${name}: a moved price is refused with nothing written, and the shown one is placed`, { skip }, async t => {
    const { api, call, read, makeCart, price, state } = await setup(t, options);
    const path = await makeCart(shops), shown = await read(path);
    assert.ok(shown.clientQuote.totalMinor != null, JSON.stringify(shown.clientQuote.reasons));
    if (options.voucher) assert.ok(shown.clientQuote.voucherDiscountMinor > 0);
    if (options.configure === member) assert.ok(shown.clientQuote.memberPerkMinor > 0);
    if (options.configure === organization) assert.ok(shown.clientQuote.organizationDiscountMinor > 0);
    // An unmoved cart reads as the same version every time.
    assert.equal((await read(path)).version, shown.version);

    for (const minor of [1337, 663]) {
      await price(minor);
      const moved = await read(path), before = await state();
      const settled = moved.clientQuote.totalMinor === shown.clientQuote.totalMinor;
      assert.equal(settled, options.voucher === 900000, `${name} total at ${minor}`);
      if (settled) continue; // The voucher pays any of these prices: nothing the client pays moved.
      assert.notEqual(moved.version, shown.version);
      assert.deepEqual(await call('client', 'POST', `${path}/checkout`, newBody(shown, method), 409), {
        error: 'checkout_total_changed', message: 'The total changed. Check the new amount before you place the order.',
        totalMinor: moved.clientQuote.totalMinor,
        dueNowMinor: method === 'cash' ? moved.clientQuote.totalMinor : moved.clientQuote.downpaymentMinor });
      assert.equal((await call('client', 'POST', `${path}/checkout`, oldBody(shown, method), 409)).error, 'approval_cart_stale');
      assert.deepEqual(await state(), before);
    }

    // Approved again at the new price, the same receipt and voucher still work.
    const again = await read(path), body = newBody(again, method);
    const placed = await call('client', 'POST', `${path}/checkout`, body, 201);
    const orders = (await state()).orders.filter(order => order.id !== 'order');
    assert.equal(orders.length, shops);
    assert.equal(orders.reduce((sum, order) => sum + order.totalMinor, 0), body.expectedTotalMinor);
    assert.equal(orders.reduce((sum, order) => sum + (method === 'cash' ? order.totalMinor : order.payments.initial.amountMinor), 0), body.expectedDueNowMinor);

    // The reply was lost and the price moved again: the retry finds the order.
    await price(2000);
    assert.equal((await call('client', 'POST', `${path}/checkout`, body, 409)).error, 'cart_checked_out');
    assert.equal((await read(path)).checkedOutOrderId, placed.order.id);
    assert.equal((await api('client', 'GET', `/orders/${placed.order.id}`)).status, 200);
  });

  test(`${name}: an installed app places an order whose price did not move`, { skip }, async t => {
    const { call, read, makeCart } = await setup(t, options);
    const path = await makeCart(shops), shown = await read(path);
    await call('client', 'POST', `${path}/checkout`, oldBody(shown, method), 201);
  });
}

test('each amount is checked alone, and malformed amounts are refused', { skip }, async t => {
  const { call, read, makeCart, state } = await setup(t, { percent: 75 });
  const path = await makeCart(), shown = await read(path), base = oldBody(shown), before = await state();
  const { totalMinor, downpaymentMinor } = shown.clientQuote;
  assert.ok(downpaymentMinor < totalMinor);
  for (const amounts of [{ expectedTotalMinor: totalMinor + 1 }, { expectedDueNowMinor: downpaymentMinor - 1 },
    { expectedTotalMinor: totalMinor, expectedDueNowMinor: totalMinor }]) {
    assert.equal((await call('client', 'POST', `${path}/checkout`, { ...base, ...amounts }, 409)).error, 'checkout_total_changed');
  }
  for (const value of ['100', 1.5, -1]) for (const field of ['expectedTotalMinor', 'expectedDueNowMinor']) {
    const refused = await call('client', 'POST', `${path}/checkout`, { ...base, [field]: value }, 400);
    assert.deepEqual([refused.error, refused.field], ['invalid_request', field]);
  }
  assert.deepEqual(await state(), before);
  await call('client', 'POST', `${path}/checkout`, { ...base, expectedTotalMinor: null, expectedDueNowMinor: downpaymentMinor }, 201);
});

test('two shops that move by equal opposite amounts need a new approval', { skip }, async t => {
  const { call, read, makeCart, price } = await setup(t);
  const path = await makeCart(2), shown = await read(path);
  await price(1100); await price(900, 'item_replacement');
  const moved = await read(path);
  assert.equal(moved.clientQuote.totalMinor, shown.clientQuote.totalMinor);
  assert.equal((await call('client', 'POST', `${path}/checkout`, newBody(shown), 409)).error, 'approval_cart_stale');
  await call('client', 'POST', `${path}/checkout`, newBody(moved), 201);
});

test('delivery fees, the payment split and an ended voucher count as a moved price', { skip }, async t => {
  const { db, call, read, makeCart } = await setup(t, { voucher: 2000 });
  const path = await makeCart();
  const change = async edit => db.transaction(async () => { const store = await loadStore(db); edit(store); await saveStore(db, store); });
  for (const edit of [store => { store.settings.deliveryFeeBands.forEach(band => { band.feeMinor += 500; }); },
    store => { store.settings.downpaymentPercent = 75; },
    store => { store.vouchers.forEach(voucher => { voucher.status = 'void'; }); }]) {
    const shown = await read(path);
    await change(edit);
    assert.equal((await call('client', 'POST', `${path}/checkout`, oldBody(shown), 409)).error, 'approval_cart_stale');
    assert.equal((await call('client', 'POST', `${path}/checkout`, newBody(shown), 409)).error, 'checkout_total_changed');
  }
});

test('a price saved while checkout waits for its turn is the one compared', { skip }, async t => {
  const { api, db, read, makeCart, price, state } = await setup(t);
  for (const body of [oldBody, newBody]) {
    await price(1000);
    const path = await makeCart(), shown = await read(path);
    let answer;
    const locker = createDatabase(process.env);
    try {
      await locker.transaction(async () => {
        answer = api('client', 'POST', `${path}/checkout`, body(shown));
        // Checkout is queued behind this transaction before the price moves.
        for (let n = 0; ; n++) {
          const { rows } = await db.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND objid=(hashtext($1)::bigint & 4294967295)::oid", [DOMAIN_MUTATION_LOCK]);
          if (rows.length) break;
          assert.ok(n < 400, 'checkout never waited');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await locker.query("UPDATE supplier_catalog_items SET base_price_minor=1500, version=version+1 WHERE id='item_supplier'");
      });
    } finally { await locker.close(); }
    const refused = await answer;
    assert.deepEqual([refused.status, refused.body.error], [409, body === oldBody ? 'approval_cart_stale' : 'checkout_total_changed']);
    assert.equal((await state()).orders.length, 1);
  }
});

test("a shop's edit counts once it is approved", { skip }, async t => {
  const { call, read, makeCart, edit, approve } = await setup(t, { configure: reviewable });
  const path = await makeCart(), shown = await read(path);
  const item = await edit(1250);
  assert.equal((await read(path)).version, shown.version);
  await call('client', 'POST', `${await makeCart()}/checkout`, { payment: { method: 'qr_manual', reference: 'PENDING-1', proofFileId: 'receipt2' } }, 201);
  await approve(item);
  assert.equal((await call('client', 'POST', `${path}/checkout`, oldBody(shown), 409)).error, 'approval_cart_stale');
});

for (const moves of [true, false]) {
  test(`a cart read before the upgrade is approved once more when its price ${moves ? 'moved' : 'did not move'}`, { skip }, async t => {
    const { db, call, read, makeCart, edit, approve, state } = await setup(t, { configure: reviewable });
    const path = await makeCart(), shown = await read(path);
    // The earlier server answered with the stored edit count; the app holds that and sends it back.
    const { version } = (await db.query('SELECT version FROM client_carts WHERE id=$1', [path.split('/').at(-1)])).rows[0];
    const body = oldBody({ ...shown, version });
    if (moves) await approve(await edit(1250));
    const before = await state();
    assert.equal((await call('client', 'POST', `${path}/checkout`, body, 409)).error, 'approval_cart_stale');
    assert.deepEqual(await state(), before);
    const again = await read(path);
    assert.equal(again.clientQuote.totalMinor !== shown.clientQuote.totalMinor, moves);
    await call('client', 'POST', `${path}/checkout`, oldBody(again), 201);
  });
}

test('a cart edited two million times stays protected', { skip }, async t => {
  const { db, call, read, makeCart, price } = await setup(t);
  const path = await makeCart();
  for (const count of [2 ** 21 - 1, 2 ** 21, 2 ** 21 + 5]) {
    await db.query('UPDATE client_carts SET version=$1 WHERE id=$2', [count, path.split('/').at(-1)]);
    await price(1000);
    const shown = await read(path);
    assert.ok(Number.isSafeInteger(shown.version));
    await price(1200);
    for (const version of [shown.version, count]) {
      assert.equal((await call('client', 'POST', `${path}/checkout`, oldBody({ ...shown, version }), 409)).error, 'approval_cart_stale');
    }
  }
  await call('client', 'POST', `${path}/checkout`, oldBody(await read(path)), 201);
});

test('a popular listing changes price without writing to the carts that hold it', { skip }, async t => {
  const { db, call, read, makeCart, edit, approve } = await setup(t, { configure: reviewable });
  const path = await makeCart(), cartId = path.split('/').at(-1), count = 5000;
  const copy = async (table, set, where) => {
    const columns = (await db.query('SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND is_generated=$2', [table, 'NEVER'])).rows.map(row => row.column_name);
    await db.query(`INSERT INTO ${table} (${columns.join(',')}) SELECT ${columns.map(column => set[column] ?? `source.${column}`).join(',')}
      FROM ${table} source, generate_series(1,${count}) n WHERE source.${where}=$1`, [cartId]);
  };
  await copy('client_carts', { id: "'bulk_' || n" }, 'id');
  await copy('client_cart_lines', { id: "'bulk_line_' || n", cart_id: "'bulk_' || n" }, 'cart_id');
  const rows = async () => (await db.query("SELECT count(*)::int AS carts, md5(string_agg(xmin::text || ctid::text, ',' ORDER BY id)) AS written FROM client_carts")).rows[0];
  const shown = await read(path), before = await rows();
  assert.equal(before.carts, count + 1);
  const started = performance.now();
  await approve(await edit(1250));
  t.diagnostic(`price change with ${count + 1} open carts: ${Math.round(performance.now() - started)} ms, 0 cart rows written`);
  assert.deepEqual(await rows(), before);
  assert.equal((await call('client', 'POST', `${path}/checkout`, oldBody(shown), 409)).error, 'approval_cart_stale');
});
