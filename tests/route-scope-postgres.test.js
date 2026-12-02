import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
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
