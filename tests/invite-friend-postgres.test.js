import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, id } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { createInviteCode, submitTesterInvite, matchTesterInvites, recordTesterInstallation } from '../src/tester-invites.js';
import { createTesterReward, voidTesterReward } from '../src/tester-rewards.js';
import { runReferralMapping } from '../src/referral-mapping-cli.js';

const DB = process.env.DATABASE_URL;
const INVITER_PHONE = '00000000-0000-4000-8000-0000000000a1';
const FRIEND_PHONE = '00000000-0000-4000-8000-0000000000b2';

async function setup(db, { enabled = false, payment = 'pending_confirmation' } = {}) {
  await resetDatabase(db, 'TRUNCATE users, platform_settings, voucher_campaigns, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture(), now = new Date().toISOString();
  // As production holds it before this release: no switch and no link key stored.
  delete store.settings.inviteFriend; delete store.settings.inviteLinkBaseUrl;
  if (enabled) store.settings.inviteFriend = { enabled: true };
  store.users.find(u => u.id === 'other').createdAt = now;
  Object.assign(store.orders[0], { clientId: 'other', state: 'awaiting_initial_payment' });
  Object.assign(store.orders[0].payments.initial, { status: payment, submittedAt: now });
  // The inviter's code exists before the friend's account, as with a real link.
  store.testerInviteCodes.push({ clientId: 'client', code: 'INVITERCODE0001', createdAt: '2026-10-01T00:00:00.000Z' });
  store.deviceTokens.push({ id: 'device_client', userId: 'client', appRole: 'client', token: `device_client:${'x'.repeat(120)}`,
    platform: 'android', createdAt: now, updatedAt: now });
  await db.transaction(() => saveStore(db, store));
  return now;
}
const waitFor = async (check, what) => {
  for (let n = 0; n < 200; n++) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 50)); }
  assert.fail(`timed out waiting for ${what}`);
};

test('saveStore writes a new invite code and its bound client profile in one transaction', { skip: !DB }, async t => {
  const db = createDatabase({ DATABASE_URL: DB }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, voucher_campaigns, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  const { code } = createInviteCode(store, 'client', { at: '2026-10-01T00:00:00.000Z' });
  store.clientProfiles.find(profile => profile.userId === 'other').signupInviterId = 'client';
  await db.transaction(() => saveStore(db, store));
  const loaded = await db.transaction(() => loadStore(db));
  const profile = loaded.clientProfiles.find(row => row.userId === 'other');
  assert.equal(profile.signupInviterId, 'client');
  assert.equal(loaded.testerInviteCodes.find(row => row.clientId === profile.signupInviterId).code, code);
});

test('Invite a friend over HTTP: switch off, settings, sign-up push, award on payment, staff list and cancel, SQL guards', { skip: !DB }, async t => {
  const db = createDatabase({ DATABASE_URL: DB }); t.after(() => db.close());
  await setup(db);
  const api = await apiForTest(t);

  // Switch off (the shipped default): older apps and these routes see no change.
  const settings = await api('client', 'GET', '/settings');
  assert.deepEqual(settings.body.settings.inviteFriend, { enabled: false });
  assert.equal(settings.body.settings.inviteLinkBaseUrl, null);
  assert.deepEqual((await api('other', 'GET', '/me/invite-friend')).body.enabled, false);
  const off = await api('other', 'POST', '/me/invite-friend/claim', { code: 'ANY', installationId: FRIEND_PHONE });
  assert.equal(off.status, 409); assert.equal(off.body.error, 'invite_friend_off');
  assert.equal((await api('client', 'GET', '/me/founding-tester')).status, 200, 'the existing invite read is unchanged');
  assert.equal((await api(null, 'GET', '/me/invite-friend')).status, 401);

  // Only Super Admin turns it on and sets the link address.
  let version = settings.body.version;
  const patch = (actor, body) => api(actor, 'PATCH', '/settings', { expectedVersion: version, reason: 'Invite a friend rollout', ...body });
  assert.equal((await patch('ops', { inviteFriend: { enabled: true } })).status, 403);
  assert.equal((await patch('admin', { inviteLinkBaseUrl: 'http://example.test/invite' })).body.error, 'invalid_invite_link_base_url');
  assert.equal((await patch('admin', { inviteFriend: { enabled: 'yes' } })).body.error, 'invalid_invite_friend_settings');
  const on = await patch('admin', { inviteFriend: { enabled: true }, inviteLinkBaseUrl: 'https://example.test/invite' });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  version = on.body.version;

  const mine = await api('client', 'POST', '/me/invite-friend/code', { installationId: INVITER_PHONE });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.link, `https://example.test/invite?code=${mine.body.code}`);
  assert.deepEqual(mine.body.counts, { downloaded: 0, firstOrder: 0, vouchersEarned: 0 });

  // Rules over HTTP.
  assert.equal((await api('client', 'POST', '/me/invite-friend/claim', { code: mine.body.code, installationId: INVITER_PHONE })).body.error, 'referral_own_code');
  assert.equal((await api('other', 'POST', '/me/invite-friend/claim', { code: mine.body.code, installationId: INVITER_PHONE })).body.error, 'referral_same_phone');
  assert.equal((await api('other', 'POST', '/me/invite-friend/claim', { code: 'NOPE', installationId: FRIEND_PHONE })).body.error, 'invalid_invite_code');

  const claimed = await api('other', 'POST', '/me/invite-friend/claim', { code: mine.body.code, installationId: FRIEND_PHONE });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal(claimed.body.invitedBy.status, 'counted');
  // An existing unbound claim remains retryable after enforcing signup attribution.
  const strict = await patch('admin', { inviteFriendSignupOnly: { enabled: true } });
  assert.equal(strict.status, 200, JSON.stringify(strict.body));
  assert.equal(strict.body.settings.inviteFriendSignupOnly.enabled, true);
  const retry = await api('other', 'POST', '/me/invite-friend/claim', { code: mine.body.code, installationId: FRIEND_PHONE });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body.invitedBy, claimed.body.invitedBy);
  assert.deepEqual((await api('client', 'GET', '/me/invite-friend')).body.counts, { downloaded: 1, firstOrder: 0, vouchersEarned: 0 });
  const joined = (await db.query("SELECT id, user_id, data FROM notifications WHERE type = 'invite_friend_joined'")).rows;
  assert.equal(joined.length, 1); assert.equal(joined[0].user_id, 'client');
  assert.equal((await db.query('SELECT 1 FROM notification_push_outbox WHERE notification_id = $1', [joined[0].id])).rowCount, 1, 'the sign-up push is queued');
  assert.equal((await db.query('SELECT 1 FROM vouchers')).rowCount, 0, 'no voucher before a paid order');

  // Operations confirms the friend's first payment: both vouchers, the second push.
  const confirmed = await api('ops', 'POST', '/orders/order/payments/initial/confirm', {});
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const inviter = await api('client', 'GET', '/me/invite-friend');
  assert.deepEqual(inviter.body.counts, { downloaded: 1, firstOrder: 1, vouchersEarned: 1 });
  const vouchers = (await db.query(`SELECT v.client_id, v.value_minor, v.issued_at, v.expires_at, c.purpose FROM vouchers v
    JOIN voucher_campaigns c ON c.id = v.campaign_id ORDER BY v.client_id`)).rows;
  assert.deepEqual(vouchers.map(v => [v.client_id, v.value_minor, v.purpose]), [['client', 1500, 'invite_friend'], ['other', 1500, 'invite_friend']]);
  for (const v of vouchers) assert.equal(Date.parse(v.expires_at) - Date.parse(v.issued_at), 30 * 86400000);
  const earned = (await db.query("SELECT id FROM notifications WHERE type = 'invite_friend_rewarded' AND user_id = 'client'")).rows;
  assert.equal(earned.length, 1);
  assert.equal((await db.query('SELECT 1 FROM notification_push_outbox WHERE notification_id = $1', [earned[0].id])).rowCount, 1, 'the voucher push is queued');
  assert.ok((await db.query("SELECT 1 FROM notifications WHERE type = 'referral_rewarded' AND user_id = 'admin'")).rowCount);

  // Staff list and cancel.
  const list = await api('ops', 'GET', '/ops/referrals');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.total, 1);
  const [row] = list.body.referrals;
  assert.deepEqual([row.inviter.id, row.friend.id, row.status, row.source], ['client', 'other', 'rewarded', 'link']);
  assert.ok(row.downloadedAt && row.firstOrderAt && row.vouchers.friend.status === 'available');
  assert.equal(JSON.stringify(list.body).includes(FRIEND_PHONE), false);
  assert.equal((await api('client', 'GET', '/ops/referrals')).status, 403);
  assert.equal((await api('ops', 'POST', `/admin/referrals/${row.id}/cancel`, { reason: 'Same household' })).status, 403);
  assert.equal((await api('admin', 'POST', `/admin/referrals/${row.id}/cancel`, {})).body.error, 'referral_reason_required');
  const cancelled = await api('admin', 'POST', `/admin/referrals/${row.id}/cancel`, { reason: 'Same household' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.referral.status, 'cancelled');
  assert.deepEqual((await db.query('SELECT DISTINCT status FROM vouchers')).rows.map(r => r.status), ['void']);
  const audit = (await db.query("SELECT actor_id, data FROM audit_log WHERE action = 'referral.cancelled'")).rows;
  assert.equal(audit.length, 1); assert.equal(audit[0].actor_id, 'admin');

  // The record is append-only history in PostgreSQL.
  await assert.rejects(db.query('DELETE FROM client_referrals'), /immutable/);
  await assert.rejects(db.query("UPDATE client_referrals SET created_at = created_at - interval '1 day'"), /immutable/);
  await assert.rejects(db.query("UPDATE client_referrals SET status = 'counted', cancelled_at = NULL, cancel_reason = NULL"), /immutable|check constraint/);
});

test('a payment confirmed by any writer is awarded by the one-second upkeep, once', { skip: !DB }, async t => {
  const db = createDatabase({ DATABASE_URL: DB }); t.after(() => db.close());
  await setup(db, { enabled: true });
  const api = await apiForTest(t);
  const code = (await api('client', 'POST', '/me/invite-friend/code', {})).body.code;
  assert.equal((await api('other', 'POST', '/me/invite-friend/claim', { code, installationId: FRIEND_PHONE })).status, 200);
  // A writer outside the API's own save() (a scoped writer, another replica) confirms the payment.
  await db.transaction(async () => {
    const store = await loadStore(db);
    Object.assign(store.orders[0].payments.initial, { status: 'confirmed', confirmedAt: new Date().toISOString(), confirmationSource: 'manual_ops' });
    await saveStore(db, store);
  });
  await waitFor(async () => (await db.query("SELECT 1 FROM client_referrals WHERE status = 'rewarded'")).rowCount, 'the upkeep award');
  await new Promise(r => setTimeout(r, 1500));
  assert.equal((await db.query('SELECT 1 FROM vouchers')).rowCount, 2, 'awarded exactly once');
  assert.equal((await db.query("SELECT 1 FROM notifications WHERE type = 'invite_friend_rewarded'")).rowCount, 1);
});

test('the mapping command: dry run writes nothing, apply maps once, a paid friend waits for the switch', { skip: !DB }, async t => {
  const db = createDatabase({ DATABASE_URL: DB }); t.after(() => db.close());
  await setup(db, { payment: 'pending_confirmation' });
  const at = new Date().toISOString(), ctx = { id, at };
  await db.transaction(async () => {
    const store = await loadStore(db);
    store.users.find(u => u.id === 'other').createdAt = at;
    const code = createInviteCode(store, 'client', { at: '2026-10-01T00:00:00.000Z' }).code;
    recordTesterInstallation(store, 'client', INVITER_PHONE, ctx);
    submitTesterInvite(store, { code, email: 'other@example.invalid' }, ctx);
    matchTesterInvites(store, ctx);
    Object.assign(store.orders[0].payments.initial, { status: 'confirmed', confirmedAt: at, confirmationSource: 'manual_ops' });
    // A second friend whose form-rule reward was voided while still paused (never issued).
    store.users.push({ ...structuredClone(store.users.find(u => u.id === 'other')), id: 'voided', email: 'voided@example.invalid', clerkUserId: 'clerk_voided' });
    store.userRoleMemberships.push({ userId: 'voided', role: 'client', createdAt: at });
    submitTesterInvite(store, { code, email: 'voided@example.invalid' }, ctx);
    matchTesterInvites(store, ctx);
    const reward = createTesterReward(store, { kind: 'referral', clientId: 'voided', inviterId: 'client',
      inviteId: store.testerInvites.find(i => i.clientId === 'voided').id, amountMinor: 3000 }, ctx);
    voidTesterReward(store, reward, 'Duplicate', ctx);
    await saveStore(db, store);
  });
  const dry = await runReferralMapping([], db);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.rows.map(r => [r.friend.id, r.decision, r.mappedStatus]).sort(), [['other', 'map', 'counted'], ['voided', 'map', 'cancelled']]);
  assert.equal((await db.query('SELECT 1 FROM client_referrals')).rowCount, 0);
  await assert.rejects(runReferralMapping(['--force'], db), /Usage/);
  const applied = await runReferralMapping(['--apply'], db);
  assert.equal(applied.applied, 2);
  const voidedRow = (await db.query("SELECT status, legacy_reward_id, rewarded_at, cancelled_at FROM client_referrals WHERE client_id = 'voided'")).rows[0];
  assert.deepEqual([voidedRow.status, voidedRow.legacy_reward_id, voidedRow.rewarded_at], ['cancelled', null, null], 'a never-issued reward is not linked');
  assert.ok(voidedRow.cancelled_at);
  assert.equal((await runReferralMapping(['--apply'], db)).applied, 0, 'never mapped twice');
  const [mapped] = (await db.query("SELECT source, status, tester_invite_id, first_order_id FROM client_referrals WHERE client_id = 'other'")).rows;
  assert.deepEqual([mapped.source, mapped.status, mapped.first_order_id], ['mapped', 'counted', 'order']);
  assert.ok(mapped.tester_invite_id);
  assert.equal((await db.query("SELECT 1 FROM audit_log WHERE action IN ('referral.mapped', 'referral.mapping_applied')")).rowCount, 3);
  assert.equal((await db.query('SELECT 1 FROM vouchers')).rowCount, 0, 'switch off: nothing awarded');

  // Release: turning the switch on awards the already-paid mapped friend.
  const api = await apiForTest(t);
  const settings = await api('admin', 'GET', '/settings');
  assert.equal((await api('admin', 'PATCH', '/settings', { expectedVersion: settings.body.version, reason: 'Release', inviteFriend: { enabled: true } })).status, 200);
  await waitFor(async () => (await db.query("SELECT 1 FROM client_referrals WHERE status = 'rewarded'")).rowCount, 'the mapped award');
  assert.equal((await db.query('SELECT 1 FROM vouchers')).rowCount, 2);
});
