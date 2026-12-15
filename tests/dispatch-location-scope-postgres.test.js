import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadHotReadStore, saveStore } from '../src/postgres-store.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { saveParityApi, saveRows } from './fixtures/save-parity.js';

test('rider transition and location preserve assignment, privacy, authorization and stored rows',
  { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    const path = '/dispatch/order/location';
    async function run(full) {
      await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
      const store = fixture();
      store.settings.shopMoney.launchedAt = AT;
      const order = store.orders[0];
      Object.assign(order, { state: 'picked_up', riderId: 'rider', riderAssignedAt: AT,
        pickupChecklist: { status: 'passed', completedAt: AT } });
      store.approvalCases.push({ id: 'rider_case', userId: 'rider', kind: 'rider', status: 'approved',
        version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
      for (let i = 0; i < 30; i++) store.locationPings.push({ id: 'point_' + i, orderId: order.id,
        riderId: 'rider', lat: 7.07, lng: 125.61, leg: i === 0 ? 'pickup' : 'delivery',
        at: new Date(Date.parse(AT) + i * 1000).toISOString(), receivedAt: AT });
      await db.transaction(() => saveStore(db, store));
      const api = await saveParityApi(t, full);
      const results = [];
      const transition = await api('rider', 'POST', '/orders/order/transition', { state: 'out_for_delivery' });
      assert.equal(transition.status, 200, JSON.stringify(transition.body));
      results.push(transition.body);
      for (const [actor, expected] of [['client',200],['supplier',200],['other',403],['rider',200],['ops',200],[null,401]]) {
        const { status, body } = await api(actor, 'GET', path);
        assert.equal(status, expected, JSON.stringify(body));
        if (actor === 'supplier') assert.equal(body.ping, null);
        if (actor === 'client') {
          assert.equal(body.ping.id, 'point_29');
          assert.ok(!('receivedAt' in body.ping));
        }
        results.push(body);
      }
      const scoped = await loadHotReadStore(db, 'clerk_client', path);
      assert.deepEqual(scoped.locationPings.map(row => row.id), ['point_0', 'point_29']);
      return { results, rows: await saveRows(db) };
    }
    const original = await run(true);
    assert.deepEqual(await run(false), original);
  });
