import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDatabase } from '../src/database.js';
import { listInbox } from '../src/notifications.js';
import { homePrinterResponse } from '../src/home-printers.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { setupOrders } from './fixtures/order-reads.js';
import { AT } from './fixtures/reschedule.js';

test('personal inbox of a shop teammate matches the complete projection without loading unrelated history or wallets',
  { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    const store = await setupOrders(db);
    store.shopMemberships.push({ shopId: 'supplier', userId: 'client', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
    store.orders.find(o => o.id === 'order').cash = { stage: 'fixture' };
    const profile = store.supplierProfiles.find(row => row.userId === 'supplier');
    profile.shopName = 'Private printer name';
    profile.homePrinter = { barangay: 'Current barangay' };
    store.orders.find(o => o.id === 'unrelated').homePrinterHistory = [
      { supplierId: 'supplier', barangay: 'Former barangay', privateNames: ['Former printer name'] },
    ];
    const notice = { userId: 'client', type: 'general', at: AT, title: 'Update', body: 'Inbox fixture' };
    store.notifications.push(
      { ...notice, id: 'home_notice', orderId: 'order', appRole: 'client', read: true, body: 'Private printer name, formerly Former printer name' },
      { ...notice, id: 'shop_notice', type: 'shop_job_assigned', shopId: 'supplier', orderId: 'order', appRole: 'supplier' },
      ...Array.from({ length: 105 }, (_, i) => ({ ...notice, id: 'hidden_' + i, appRole: 'rider', at: '2026-10-06T00:00:00.000Z' })),
      { ...notice, id: 'deleted_notice', deletedAt: AT },
      { ...notice, id: 'removed_order_notice', orderId: 'z_history' },
    );
    await db.transaction(() => saveStore(db, store));
    await db.query("INSERT INTO order_removals(order_id,removed_at,removed_by,reason) VALUES('z_history',now(),'admin','Fixture retained removal')");
    // Legacy ingestion can retain PostgreSQL microseconds inside one JS millisecond.
    // The low-position visible row belongs ahead of the hidden higher-precision rows.
    await db.query("UPDATE notifications SET created_at='2026-10-06T00:00:00.000900Z' WHERE id LIKE 'hidden_%'");
    await db.query("UPDATE notifications SET created_at='2026-10-06T00:00:00.000100Z' WHERE id='home_notice'");
    await db.query("UPDATE notifications SET data=jsonb_set(data,'{appRole}',to_jsonb('client'::text)) WHERE id='hidden_3'");
    const full = await loadStore(db);
    const actor = full.users.find(u => u.id === 'client');
    const options = { stableFixture: true };
    const personal = await parityApiForTest(t, false, Date.parse(AT), { ...options, rejectFullLoad: true });
    for (const [path, headers, role, limit] of [
      ['/notifications', {}, undefined, undefined],
      ['/notifications', { 'x-gridgo-role': 'client' }, 'client', undefined],
      ['/notifications?role=client&limit=1', {}, 'client', '1'],
    ]) {
      const got = await personal('client', 'GET', path, null, { headers });
      assert.equal(got.status, 200);
      const expected = homePrinterResponse(full, listInbox(full, actor.id, { role, limit }), actor);
      assert.deepEqual(got.body, expected);
      assert.equal(got.body.snapshot, 'deleted_notice');
      const home = got.body.notifications.find(n => n.id === 'home_notice');
      if (limit) assert.equal(got.body.notifications[0].id, 'home_notice');
      if (!limit) {
        assert.equal(home.read, true);
        assert.equal(home.body, 'Current barangay, formerly Former barangay');
      }
    }

    const shop = await parityApiForTest(t, false, Date.parse(AT), options);
    const selected = await shop('client', 'GET', '/notifications?role=supplier', null, { headers: { 'x-gridgo-shop-id': 'supplier' } });
    assert.equal(selected.status, 200);
    assert.deepEqual(selected.body.notifications.map(n => n.id), ['shop_notice']);
    const invalid = await shop('client', 'GET', '/notifications?role=ops_admin');
    assert.equal(invalid.status, 403);
    const sessionHash = createHash('sha256').update('session_client').digest('hex');
    await db.query(`INSERT INTO shop_worker_sessions(shop_id,user_id,session_hash,failed_attempts,expires_at,updated_at)
      VALUES('supplier','client',$1,0,$2,$2)`, [sessionHash, AT]);
    const bound = await personal('client', 'GET', '/notifications?role=client');
    assert.equal(bound.status, 403);
    assert.equal(bound.body.error, 'shop_worker_invalid');
  });
