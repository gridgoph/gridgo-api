import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { instrument } from './fixtures/order-reads.js';
import { setupSaveParity, saveParityApi } from './fixtures/save-parity.js';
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
  for (const role of ['client', undefined]) {
    const headers = role ? { 'X-GRIDGO-Role': role } : {};
    const owned = await api('dual', 'GET', '/orders/dual_order', null, { headers });
    assert.equal(owned.status, 200, JSON.stringify(owned.body));
    assert.equal(owned.body.order.id, 'dual_order');
    assert.equal((await api('dual', 'GET', '/orders/unrelated', null, { headers })).status, 403);
    assert.equal((await api('dual', 'GET', '/orders/missing', null, { headers })).status, 404);
  }
  assert.equal(fullLoads, 0);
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
