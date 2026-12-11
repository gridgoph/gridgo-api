import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, saveStore } from '../src/postgres-store.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';

const skip = !process.env.DATABASE_URL;
const shop = ['/me/shop-money', '/me/shop-failures', '/me/reschedule-requests'];
const client = ['/me/promotions/home', '/me/express-groups'];

test('board, money and client home scope only the exact reads', () => {
  for (const path of [...shop, ...client]) {
    assert.ok(isHotReadPath(path));
    assert.equal(isHotReadPath(path + '/action'), false);
  }
});

test('board and client reads preserve full HTTP results, including historical shops and settlement events', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  const supplierId = 'supplier';
  const order = store.orders[0];
  order.shopFailureEvents = [{ id: 'failure', supplierId: 'replacement', at: AT, kind: 'declined' }];
  order.rescheduleRequest = { id: 'past', supplierId: 'replacement', status: 'declined', requestedAt: AT };
  store.shopMoneyLedger.push({ id: 'ledger', key: 'ledger', supplierId, orderId: order.id,
    kind: 'entitlement', at: AT, owedDeltaMinor: 1500, owingDeltaMinor: 0 });
  const event = (id, kind, data, owner = supplierId) => ({ id, key: id, supplierId: owner, kind, at: AT, data });
  store.shopMoneyEvents.push(
    event('closed', 'pay_request', { amountMinor: 300, deadlineAt: AT }),
    event('offset', 'pay_offset', { requestId: 'closed' }, null),
    event('due', 'pay_request', { amountMinor: 900, deadlineAt: AT }),
    event('receipt', 'payment_receipt', { requestId: 'due', amountMinor: 500 }, null),
    event('weekly', 'settlement_run', { weekly: true, shops: [{ supplierId, dueMinor: 500 }] }, null),
    event('other', 'policy', { version: 2 }, 'replacement'),
  );
  store.supplierVerificationLedger.push({ id: 'debt', supplierId, payoutKey: 'debt',
    kind: 'recovery_due', amountMinor: 500, at: AT, data: {} });
  await db.transaction(() => saveStore(db, store));

  for (const path of [...shop, ...client]) {
    const { db: traced, queries } = instrument(db);
    const scoped = await loadHotReadStore(traced, shop.includes(path) ? 'clerk_supplier' : 'clerk_client', path);
    assert.ok(!queries.some(q => /FROM (notifications|audit_log|location_pings|device_tokens)\b/.test(q.sql)), path);
    assert.ok(queries.length <= 12, path);
    assert.ok(!scoped.shopMoneyEvents.some(e => e.id === 'other'));
    await assert.rejects(db.transaction(() => saveStore(db, scoped)), /read-only/);
  }

  const full = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const path of [...shop, '/me/shop-money?period=week&method=in_app_qr', '/me/shop-money?period=bad', ...client]) {
    for (const actor of client.includes(path) ? ['client'] : ['supplier', 'replacement']) {
      const options = actor === 'supplier' ? { headers: { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': actor } } : {};
      const a = await full(actor, 'GET', path, undefined, options);
      const b = await scoped(actor, 'GET', path, undefined, options);
      assert.equal(b.status, path.endsWith('bad') ? 400 : 200, JSON.stringify(b.body));
      assert.deepEqual([b.status, b.body], [a.status, a.body], actor + ' ' + path);
      if (actor === 'supplier' && path === '/me/shop-money') {
        assert.equal(b.body.payGridgo.amountMinor, 500);
        assert.equal(b.body.payGridgo.receipt.requestId, 'due');
        assert.equal(b.body.weeklySettlement.dueMinor, 500);
      }
      if (actor === 'replacement' && path === '/me/shop-failures') assert.equal(b.body.events.length, 1);
      if (actor === 'replacement' && path === '/me/reschedule-requests') assert.equal(b.body.requests.length, 1);
    }
  }
  // Home-printer history needs the complete privacy context, even for a
  // previous supplier whose own shop is a regular one.
  await db.query(`UPDATE orders SET data = data || '{"homePrinterHistory":[{"supplierId":"supplier"}]}' WHERE id='order'`);
  const history = await loadHotReadStore(db, 'clerk_replacement', '/me/shop-failures');
  assert.ok(history.users.some(row => row.id === 'client'));
  await assert.rejects(db.transaction(() => saveStore(db, history)), /read-only/);
});
