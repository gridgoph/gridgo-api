import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { isHotReadPath, loadHotReadStore, loadReadOnlyStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';

const client = ['/me/founding-tester', '/me/vouchers', '/me/invite-friend'];
const supplier = ['/me/performance', '/me/production-lapses'];
const skip = !process.env.DATABASE_URL;

async function seed(db) {
  await resetDatabase(db, 'TRUNCATE users, platform_settings, voucher_campaigns, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.inviteFriend = { enabled: true };
  store.settings.inviteLinkBaseUrl = 'https://example.test/invite';
  store.testerInviteCodes.push({ clientId: 'client', code: 'GRIDGO1234', createdAt: AT });
  store.testerInvites.push({ id: 'invite', inviterId: 'client', code: 'GRIDGO1234', email: 'other@example.invalid',
    clientId: 'other', createdAt: AT, matchedAt: AT, completedAt: AT });
  store.testerTracking.push({ clientId: 'client', orderId: 'order', createdAt: AT });
  for (const status of ['used', 'available', 'void']) {
    store.voucherCampaigns.push({ id: status, name: status, code: 'TEST-' + status, mode: 'assigned', status: 'active',
      valueMinor: 1500, totalLimit: 10, perAccountLimit: 1, validityDays: 7, createdAt: AT, updatedAt: AT });
    for (const clientId of ['client', 'other']) store.vouchers.push({
      id: clientId + status, campaignId: status, clientId, status, valueMinor: 1500, emailAllowed: false,
      issuedAt: AT, expiresAt: '2026-10-12T00:00:00.000Z',
    });
  }
  store.carts.push({ id: 'cart', clientId: 'client', state: 'draft', version: 1, serviceLevel: 'standard',
    fulfillmentMode: 'delivery', createdAt: AT, updatedAt: AT });
  store.voucherReservations.push({ id: 'reserved', voucherId: 'clientavailable', clientId: 'client', cartId: 'cart',
    status: 'reserved', createdAt: AT, expiresAt: '2026-10-06T00:00:00.000Z' });
  store.clientReferrals.push({ id: 'referral', inviterId: 'client', clientId: 'other', code: 'GRIDGO1234', source: 'link',
    status: 'rewarded', firstOrderId: 'earlier', firstPaidAt: AT, amountMinor: 1500, voucherId: 'otheravailable',
    inviterVoucherId: 'clientavailable', createdAt: AT, updatedAt: AT, rewardedAt: AT });

  // The current shop has a resolved Express offer without an incident.
  // The previous shop needs the parent and its short turnaround for exemptions.
  Object.assign(store.orders[0], { orderType: 'express', expressOrder: { version: 1, acceptFlow: 2, originalSupplierId: 'supplier', handoverVersion: 2 },
    shopAcceptance: { supplierId: 'supplier', assignedAt: AT, acceptedAt: AT, status: 'accepted' } });
  store.supplierPerformanceEvents.push({ id: 'late', supplierId: 'replacement', orderId: 'order',
    kind: 'late_finish', sourceKey: 'finish', at: AT, recordedAt: AT });
  store.productionLapses.push({ id: 'lapse', orderId: 'order', supplierId: 'replacement', tier: 'severe',
    deadlineAt: AT, detectedAt: AT, rateBps: 0, deductionMinor: 0, remainingBalanceMinor: 10000,
    appliedAt: null, policy: { deductionsEnabled: true } });
  await db.transaction(() => saveStore(db, store));
}

test('account GETs preserve complete HTTP responses under index scans', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await seed(db);
  const full = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true,
    planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
  async function compare(actor, path, status = 200) {
    const expected = await full(actor, 'GET', path);
    const result = await scoped(actor, 'GET', path);
    assert.equal(result.status, status, actor + ' ' + path + ' ' + JSON.stringify(result.body));
    assert.deepEqual(result.body, expected.body, actor + ' ' + path);
    assert.equal(result.status, expected.status);
    return result.body;
  }
  for (const path of [...client, ...supplier]) await compare(null, path, 401);
  const tester = await compare('client', '/me/founding-tester');
  assert.equal(tester.foundingTester.missions.tracked, true);
  assert.equal(tester.invites.completed, 1);
  assert.equal((await compare('client', '/me/invite-friend')).counts.vouchersEarned, 1);
  assert.equal((await compare('other', '/me/invite-friend')).invitedBy.voucher.id, 'otheravailable');
  assert.equal((await compare('client', '/me/vouchers')).vouchers[0].reservation.id, 'reserved');
  for (const tab of ['all', 'expired', 'used']) await compare('client', '/me/vouchers?tab=' + tab);
  await compare('client', '/me/vouchers?tab=bad', 400);
  assert.equal((await compare('supplier', '/me/performance')).performance.expressAcceptance.accepted, 1);
  assert.equal((await compare('replacement', '/me/performance')).performance.events[0].exempt, true);
  assert.equal((await compare('replacement', '/me/production-lapses')).lapses[0].reassignmentEligible, false);
  await compare('supplier', '/me/production-lapses');
});

test('account reads exclude unrelated history, reject saves and retain team and home privacy fallbacks', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await seed(db);
  for (const path of [...client, ...supplier]) {
    assert.ok(isHotReadPath(path));
    assert.equal(isHotReadPath(path + '/action'), false);
    const { db: traced, queries } = instrument(db);
    const actor = client.includes(path) ? 'client' : 'replacement';
    const store = await loadHotReadStore(traced, 'clerk_' + actor, path);
    assert.deepEqual(store.users.map(u => u.id), [actor]);
    assert.ok(store.vouchers.every(v => v.clientId === actor));
    assert.ok(!queries.some(q => /FROM (notifications|audit_log|location_pings|device_tokens|files)\b/.test(q.sql)), path);
    assert.ok(queries.length <= (path === '/me/founding-tester' ? 25 : 12), path);
    await assert.rejects(db.transaction(() => saveStore(db, store)), /read-only/);
  }
  await db.query(`UPDATE orders SET data = data || '{"homePrinterHistory":[{"supplierId":"supplier"}]}' WHERE id='order';
    INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
      VALUES ('supplier','client','staff','active',now(),now())`);
  for (const path of [...client, ...supplier]) {
    const actor = client.includes(path) ? 'client' : 'replacement';
    const store = await loadHotReadStore(db, 'clerk_' + actor, path);
    assert.ok(store.users.some(row => row.id === 'other'), path);
    await assert.rejects(db.transaction(() => saveStore(db, store)), /read-only/);
  }
});

test('equal lapse times retain the active-order query ordering even under a merge anti-join', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  for (const orderId of ['z_last', 'a_first', 'other_shop']) {
    store.orders.push({ ...structuredClone(store.orders[0]), id: orderId });
    store.productionLapses.push({ id: 'late_' + orderId, orderId, supplierId: orderId === 'other_shop' ? 'replacement' : 'supplier',
      tier: 'minor', deadlineAt: AT, detectedAt: AT, rateBps: 0, deductionMinor: 0,
      remainingBalanceMinor: 0, appliedAt: null, policy: { deductionsEnabled: false } });
  }
  await db.transaction(() => saveStore(db, store));
  await db.snapshot(async () => {
    await db.query('SET LOCAL enable_hashjoin = off; SET LOCAL enable_nestloop = off; SET LOCAL jit = off');
    const full = await loadReadOnlyStore(db);
    const scoped = await loadHotReadStore(db, 'clerk_supplier', '/me/production-lapses');
    const expected = full.productionLapses.filter(row => row.supplierId === 'supplier');
    assert.deepEqual(expected.map(row => row.orderId), ['a_first', 'z_last']);
    assert.deepEqual(scoped.productionLapses, expected);
    assert.deepEqual(scoped.users.map(row => row.id), ['supplier']);
  });
});
