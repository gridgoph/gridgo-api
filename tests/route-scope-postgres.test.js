import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { instrument } from './fixtures/order-reads.js';
import { setupSaveParity, saveParityApi, saveRows, SAVE_AT } from './fixtures/save-parity.js';
import { addCheckoutCart } from './fixtures/route-scope.js';
import { AT } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;

test('order detail keeps a client with another shop membership on the targeted read', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  await db.query(`INSERT INTO shop_memberships (shop_id,user_id,role,status,created_at,updated_at,last_used_at)
    VALUES ('supplier','dual','owner','active',$1,$1,$1)`, [AT]);
  let fullLoads = 0;
  const api = await saveParityApi(t, false, { traceLoads: true, onOutput: text => {
    fullLoads += (text.match(/benchmark_full_store_load/g) || []).length;
  } });
  const baseline = await saveParityApi(t, false, { legacyRouteScope: true });
  for (const [who, role, orderId, status] of [
    ['dual', 'client', 'dual_order', 200],
    ['dual', undefined, 'dual_order', 200],
    ['dual', 'client', 'unrelated', 403],
    ['dual', 'client', 'missing', 404],
    ['test_ops', 'ops_admin', 'review', 200],
    ['test_ops', 'ops_admin', 'dual_order', 404],
  ]) {
    const headers = role ? { 'X-GRIDGO-Role': role } : {};
    const before = await baseline(who, 'GET', `/orders/${orderId}`, null, { headers, raw: true });
    const after = await api(who, 'GET', `/orders/${orderId}`, null, { headers, raw: true });
    assert.equal(after.status, status, after.body);
    assert.equal(after.status, before.status);
    assert.equal(after.body, before.body);
  }
  assert.equal(fullLoads, 0);
  // The same identity selecting the shop still sees that shop's order.
  const options = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' }, raw: true };
  const before = await baseline('dual', 'GET', '/orders/a_active', null, options);
  const after = await api('dual', 'GET', '/orders/a_active', null, options);
  assert.equal(after.status, 200, after.body);
  assert.equal(after.body, before.body);
});

test('a full save finalizes newly inserted lines after their options and skips finalized historical lines', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  const { db: traced, queries } = instrument(db);
  await db.transaction(async () => {
    const store = await loadStore(db);
    const old = store.orderLineItems.find(line => line.orderId === 'a_active');
    store.orderLineItems.push({
      ...old, id: 'new_snapshot', sortOrder: old.sortOrder + 1, artworkFileId: null,
      baseUnitPriceMinor: 1200, effectiveUnitPriceMinor: 1400, lineSubtotalMinor: 1400 * old.quantity,
    });
    store.orderLineItemOptions.push({
      id: 'new_snapshot_option', orderLineItemId: 'new_snapshot',
      groupNameSnapshot: 'Fixture group', optionLabelSnapshot: 'Fixture choice',
      priceModifierMinor: 200, sortOrder: 0,
    });
    await saveStore(traced, store);
  });
  const sql = queries.map(query => query.sql);
  const finalized = queries.filter(query => query.sql.startsWith('UPDATE order_line_items SET snapshot_finalized'));
  assert.deepEqual(finalized.map(query => query.values[0]), ['new_snapshot']);
  assert.ok(sql.findIndex(statement => statement.startsWith('INSERT INTO order_line_item_options')) <
    sql.findIndex(statement => statement.startsWith('UPDATE order_line_items SET snapshot_finalized')));
  assert.equal((await db.query("SELECT snapshot_finalized FROM order_line_items WHERE id='new_snapshot'")).rows[0].snapshot_finalized, true);
});

test('checkout preflight preserves foreign, missing and already checked-out cart refusals without a full load', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  let log = '';
  const api = await saveParityApi(t, false, { traceLoads: true, onOutput: text => { log += text; } });
  for (const [who, path, status, error] of [
    ['other', '/me/carts/save_cart/checkout', 403, 'forbidden'],
    ['client', '/me/carts/missing/checkout', 404, 'cart_not_found'],
    ['client', '/me/carts/%00/checkout', 404, 'cart_not_found'],
  ]) {
    const response = await api(who, 'POST', path, {});
    assert.equal(response.status, status);
    assert.equal(response.body.error, error);
  }
  await db.query("UPDATE client_carts SET state='checked_out', checked_out_order_id='a_active', checked_out_at=updated_at WHERE id='save_cart'");
  const checkedOut = await api('client', 'POST', '/me/carts/save_cart/checkout', {});
  assert.equal(checkedOut.status, 409);
  assert.equal(checkedOut.body.error, 'cart_checked_out');
  assert.doesNotMatch(log, /benchmark_full_store_load/);
});

test('client and selected-shop profile patches stay scoped and preserve audit and pickup snapshots', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const compare = async legacyRouteScope => {
    await setupSaveParity(db);
    // Both fixture resets need the same starting keys to compare the complete profile rows.
    await db.query('UPDATE supplier_profiles SET rider_map_key = md5(user_id)::uuid');
    await db.query(`INSERT INTO shop_memberships (shop_id,user_id,role,status,created_at,updated_at,last_used_at)
      VALUES ('supplier','dual','owner','active',$1,$1,$1)`, [AT]);
    const old = (await db.query("SELECT pickup_lat,pickup_lng,pickup_label FROM orders WHERE id='a_active'")).rows[0];
    let log = '';
    const api = await saveParityApi(t, false, { legacyRouteScope, traceInvalidates: true, traceLoads: true, onOutput: text => { log += text; } });
    const client = { headers: { 'X-GRIDGO-Role': 'client' } };
    const shop = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } };
    const unauthenticated = await api(null, 'PATCH', '/me', { expectedVersion: 1, name: 'Fixture untouched' }, client);
    assert.equal(unauthenticated.status, 401);
    const edited = await api('dual', 'PATCH', '/me', { expectedVersion: 1, name: 'Fixture new name' }, client);
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.user.name, 'Fixture new name');
    assert.equal(edited.body.user.version, 2);
    const stale = await api('dual', 'PATCH', '/me', { expectedVersion: 1, name: 'Stale fixture' }, client);
    assert.equal(stale.status, 409);
    const email = await api('dual', 'PATCH', '/me', { expectedVersion: 2, email: 'new@example.invalid' }, client);
    assert.equal(email.status, 400);

    const changed = await api('dual', 'PATCH', '/me/supplier-profile', {
      expectedVersion: 1, shopName: 'Fixture new shop', pickupAvailable: true,
      shop: { lat: 7.075, lng: 125.61, label: 'Fixture shop pin' },
    }, shop);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.profile.userId, 'supplier');
    assert.equal(changed.body.profile.shopName, 'Fixture new shop');
    assert.equal(changed.body.profile.pickupAvailable, true);
    assert.deepEqual((await db.query("SELECT pickup_lat,pickup_lng,pickup_label FROM orders WHERE id='a_active'")).rows[0], old);

    await db.query("UPDATE shop_memberships SET status='removed' WHERE shop_id='supplier' AND user_id='dual'");
    const removed = await api('dual', 'PATCH', '/me/supplier-profile', { expectedVersion: 2, shopName: 'Fixture untouched' }, shop);
    assert.equal(removed.body.error, 'shop_access_removed');
    await db.query("UPDATE users SET account_status='suspended', account_status_reason='Fixture hold', account_status_at=$1, account_status_by='ops' WHERE id='dual'", [AT]);
    const held = await api('dual', 'PATCH', '/me', { expectedVersion: 2, name: 'Fixture untouched' }, client);
    assert.equal(held.status, 403);
    const audit = (await db.query(`SELECT actor_id,action,entity_id FROM audit_log
      WHERE action IN ('client_account.update','supplier_profile.update') ORDER BY action`)).rows;
    assert.deepEqual(audit, [
      { actor_id: 'dual', action: 'client_account.update', entity_id: 'dual' },
      { actor_id: 'dual', action: 'supplier_profile.update', entity_id: 'supplier' },
    ]);
    if (legacyRouteScope) assert.match(log, /benchmark_full_store_load/);
    else assert.doesNotMatch(log, /benchmark_full_store_load/);
    return {
      responses: [unauthenticated, edited, changed, stale, email, removed, held].map(({ status, body }) => ({ status, body })),
      rows: await saveRows(db),
      profiles: (await db.query("SELECT to_jsonb(p) AS row FROM supplier_profiles p ORDER BY user_id")).rows,
      accounts: (await db.query("SELECT to_jsonb(u) - 'last_authenticated_at' AS row FROM users u ORDER BY id")).rows,
      invalidates: log.split('\n').filter(line => line.startsWith('fixture_realtime ')).sort(),
    };
  };
  assert.deepEqual(await compare(false), await compare(true));
});

// SAVE_AT follows this database's migration time (launch + 2 h), so its time
// of day is the wall clock's. A deadline in shop working time then depends on
// when CI migrated: late at night the multi-shop line cannot make it. Pin the
// original fixture time of day instead, Monday 12:00 Asia/Manila (04:00Z), on
// the first such Monday not before SAVE_AT, so the launch rule still holds.
function checkoutClock(after) {
  let at = Date.UTC(new Date(after).getUTCFullYear(), new Date(after).getUTCMonth(), new Date(after).getUTCDate(), 4);
  while (at < after || new Date(at).getUTCDay() !== 1) at += 86400000;
  return at;
}

test('checkout preflight keeps successful single- and multi-shop checkout responses and money rows identical', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const clockAt = checkoutClock(SAVE_AT);
  async function compare(legacyRouteScope) {
    await setupSaveParity(db);
    const payments = [
      await addCheckoutCart(db, 'checkout_single', { at: clockAt }),
      await addCheckoutCart(db, 'checkout_multi', { multi: true, at: clockAt }),
    ];
    let log = '';
    const api = await saveParityApi(t, legacyRouteScope, { legacyRouteScope, traceLoads: true, clockAt, onOutput: text => { log += text; } });
    const responses = [];
    for (const [index, cartId] of ['checkout_single', 'checkout_multi'].entries()) {
      const path = `/me/carts/${cartId}/checkout`;
      const response = await api('client', 'POST', path, payments[index], { raw: true });
      assert.equal(response.status, 201, response.body);
      responses.push(response.body);
      const duplicate = await api('client', 'POST', path, payments[index], { raw: true });
      assert.equal(duplicate.status, 409, duplicate.body);
      responses.push(duplicate.body);
    }
    // Legacy loads the full store for four preflights and two commits.
    // Both stages now use scoped loads, including on a repeated request.
    assert.equal((log.match(/benchmark_full_store_load/g) || []).length, legacyRouteScope ? 6 : 0);
    return { responses, rows: await saveRows(db) };
  }
  assert.deepEqual(await compare(false), await compare(true));
});
