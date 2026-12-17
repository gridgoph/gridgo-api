import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, id, AT } from './fixtures/reschedule.js';
import { createInviteCode, recordTesterInstallation, submitTesterInvite, matchTesterInvites, reconcileTesterInvite, testerInviteNeedsReconciliation } from '../src/tester-invites.js';
import { createTesterReward, issueTesterReward, testerBudget } from '../src/tester-rewards.js';
import { bindSignupInvite, claimReferral, reconcileReferrals, cancelReferral, resumeReferral, publicInviteFriend, staffReferral, referralMappingPlan,
  applyReferralMapping, REFERRAL_PUSH, REFERRAL_CLAIM_WINDOW_MS } from '../src/referrals.js';
import { routeReferrals } from '../src/referral-routes.js';
import { routeVouchers } from '../src/voucher-routes.js';
import { inviteLink, validInviteLinkBaseUrl } from '../src/invite-link.js';
import { releaseSwitches, validateReleaseSwitches } from '../src/release-switches.js';
import { defaultOperationalSettings, validateOperationalSettings } from '../src/operational-model.js';

const LATER = '2026-10-05T01:00:00.000Z';
const ctx = { id, at: LATER };
const INVITER_PHONE = '00000000-0000-4000-8000-00000000000a';
const FRIEND_PHONE = '00000000-0000-4000-8000-00000000000b';

function setup({ enabled = true } = {}) {
  const s = fixture();
  s.settings.inviteFriend = { enabled };
  // The fixture order becomes the friend's unpaid first order.
  Object.assign(s.orders[0], { clientId: 'other' });
  s.orders[0].payments.initial.status = 'submitted';
  recordTesterInstallation(s, 'client', INVITER_PHONE, ctx);
  // The inviter's code exists before the friend's account, as with a real link.
  const code = createInviteCode(s, 'client', { id, at: '2026-10-01T00:00:00.000Z' }).code;
  return { s, code };
}
const confirm = (s, at = LATER, extra = {}) => Object.assign(s.orders[0].payments.initial, { status: 'confirmed', confirmedAt: at, ...extra });
const pushes = (s, type) => s.notifications.filter(n => n.type === type);
const addClient = (s, userId, createdAt = AT) => {
  s.users.push({ id: userId, role: 'client', email: `${userId}@example.invalid`, name: userId, clerkUserId: `clerk_${userId}`, createdAt, accountType: 'individual' });
  s.userRoleMemberships.push({ userId, role: 'client', createdAt });
};
const fails = (fn, code) => assert.throws(fn, error => error.code === code, code);

test('sign-up with a valid code counts the friend under Downloaded and pushes the inviter once', () => {
  const { s, code } = setup();
  const { referral, created } = claimReferral(s, 'other', { code: ` ${code.toLowerCase()} `, installationId: FRIEND_PHONE }, ctx);
  assert.equal(created, true);
  assert.equal(referral.status, 'counted');
  assert.equal(referral.inviterId, 'client');
  const joined = pushes(s, 'invite_friend_joined');
  assert.equal(joined.length, 1);
  assert.equal(joined[0].userId, 'client');
  assert.equal(joined[0].body, REFERRAL_PUSH.joined);
  assert.equal(joined[0].body, 'Your friend joined GRIDGO with your link.');
  assert.equal(joined[0].push, undefined, 'the inviter push is a real push');
  assert.deepEqual(publicInviteFriend(s, 'client', LATER).counts, { downloaded: 1, firstOrder: 0, vouchersEarned: 0 });
  assert.equal(publicInviteFriend(s, 'other', LATER).invitedBy.status, 'counted');
  // Staff inboxes get a durable row, without a push.
  assert.ok(s.notifications.some(n => n.userId === 'admin' && n.type === 'referral_counted' && n.push === false));
  assert.ok(s.auditLog.some(a => a.action === 'referral.counted' && a.entityId === referral.id));
  // A retry with the same code is idempotent and does not push again.
  assert.equal(claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx).created, false);
  assert.equal(pushes(s, 'invite_friend_joined').length, 1);
  assert.equal(s.vouchers.length, 0, 'signing up alone earns nothing');
});

test('rule 1: one invite code per new account', () => {
  const { s, code } = setup();
  addClient(s, 'third');
  const second = createInviteCode(s, 'third', ctx).code;
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  fails(() => claimReferral(s, 'other', { code: second, installationId: FRIEND_PHONE }, ctx), 'referral_already_claimed');
  // A friend already attributed under the form rules cannot also claim a code.
  const { s: t, code: formCode } = setup();
  submitTesterInvite(t, { code: formCode, email: 'other@example.invalid' }, ctx); matchTesterInvites(t, ctx);
  fails(() => claimReferral(t, 'other', { code: formCode, installationId: FRIEND_PHONE }, ctx), 'referral_already_claimed');
});

test('rule 2: a person cannot use their own code', () => {
  const { s, code } = setup();
  s.users.find(u => u.id === 'client').createdAt = AT;
  fails(() => claimReferral(s, 'client', { code, installationId: INVITER_PHONE }, ctx), 'referral_own_code');
});

test('signup binding ignores missing codes, missing profiles and own codes', () => {
  const { s, code } = setup();
  bindSignupInvite(s, 'client', code);
  assert.equal(s.clientProfiles.find(row => row.userId === 'client').signupInviterId, undefined);
  s.clientProfiles = [];
  bindSignupInvite(s, 'other', code);
  assert.deepEqual(s.clientProfiles, []);
  delete s.clientProfiles;
  bindSignupInvite(s, 'other', code);
  delete s.testerInviteCodes;
  bindSignupInvite(s, 'other', code);
});

test('claims without a profile follow the signup-only switch', () => {
  const { s, code } = setup();
  delete s.clientProfiles;
  const claim = () => claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  s.settings.inviteFriendSignupOnly = { enabled: true };
  fails(claim, 'referral_account_not_new');
  s.settings.inviteFriendSignupOnly.enabled = false;
  assert.equal(claim().referral.status, 'counted');
});

test('rule 3: an account that existed before the link does not count', () => {
  const { s, code } = setup();
  const late = new Date(Date.parse(AT) + REFERRAL_CLAIM_WINDOW_MS + 1000).toISOString();
  fails(() => claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, { id, at: late }), 'referral_account_not_new');
  // An account that already paid for an order is not new either, even inside the window.
  confirm(s);
  fails(() => claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx), 'referral_account_not_new');
  // Still not new after that paid order is cancelled or refunded.
  s.orders[0].state = 'cancelled';
  s.refundSettlements.push({ id: 'rs_1', orderId: 'order', disposition: 'cancelled' });
  fails(() => claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx), 'referral_account_not_new');
  assert.equal(s.clientReferrals.length, 0);
});

test('rule 3: signup-only claims require a matching inviter, including inside the retry window', () => {
  const { s, code } = setup({ enabled: false });
  const profile = s.clientProfiles.find(row => row.userId === 'other');
  const claim = () => claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  bindSignupInvite(s, 'other', code);
  assert.equal(profile.signupInviterId, undefined);
  s.settings.inviteFriend = { enabled: true };
  assert.deepEqual(releaseSwitches({}).inviteFriendSignupOnly, { enabled: false });
  assert.throws(() => validateReleaseSwitches({ inviteFriendSignupOnly: { enabled: 1 } }),
    { code: 'invalid_invite_friend_signup_only_settings' });
  s.settings.inviteFriendSignupOnly = { enabled: true };
  fails(claim, 'referral_account_not_new');
  assert.equal(s.testerInstallations.length, 1, 'no installation recorded for refused claim');
  bindSignupInvite(s, 'other', code);
  assert.equal(profile.signupInviterId, 'client');
  assert.equal(s.clientReferrals.length, 0, 'the app must still submit its installation');
  fails(() => claimReferral(structuredClone(s), 'other', { code, installationId: INVITER_PHONE }, ctx), 'referral_same_phone');
  const { referral } = claim();
  assert.equal(staffReferral(s, referral, LATER).downloadedAt, AT, 'sign-up time, even on a delayed claim');
});

test('rule 3: a loop is refused (A invites B, then A claims the code of B)', () => {
  const { s, code } = setup();
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  s.users.find(u => u.id === 'client').createdAt = AT;
  const back = createInviteCode(s, 'other', { id, at: LATER }).code;
  fails(() => claimReferral(s, 'client', { code: back, installationId: INVITER_PHONE }, { id, at: '2026-10-05T02:00:00.000Z' }), 'referral_account_not_new');
  assert.equal(s.clientReferrals.length, 1);
  // Any account older than the code it claims is refused, even inside 24 hours.
  const { s: t } = setup();
  addClient(t, 'third', '2026-10-05T00:30:00.000Z');
  const fresh = createInviteCode(t, 'third', { id, at: '2026-10-05T00:45:00.000Z' }).code;
  fails(() => claimReferral(t, 'other', { code: fresh, installationId: FRIEND_PHONE }, ctx), 'referral_account_not_new');
});

test('rule 4: a second account on the same phone does not count, now or at award', () => {
  const { s, code } = setup();
  // Same installation as the inviter.
  fails(() => claimReferral(s, 'other', { code, installationId: INVITER_PHONE }, ctx), 'referral_same_phone');
  // Same installation as any account that existed first.
  addClient(s, 'older', '2026-09-01T00:00:00.000Z');
  recordTesterInstallation(s, 'older', FRIEND_PHONE, ctx);
  fails(() => claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx), 'referral_same_phone');
  // The installation is the app's existing install UUID; nothing else is accepted.
  fails(() => claimReferral(s, 'other', { code }, ctx), 'invalid_tester_installation_id');
  fails(() => claimReferral(s, 'other', { code, installationId: 'not-a-uuid' }, ctx), 'invalid_tester_installation_id');

  // An account created later on the same phone does not unseat the first one,
  // but a second phone signal on an earlier account found before payment does.
  const { s: t, code: c } = setup();
  claimReferral(t, 'other', { code: c, installationId: FRIEND_PHONE }, ctx);
  addClient(t, 'younger', '2026-11-01T00:00:00.000Z');
  recordTesterInstallation(t, 'younger', FRIEND_PHONE, ctx);
  confirm(t);
  assert.equal(reconcileReferrals(t, ctx), true);
  assert.equal(t.clientReferrals[0].status, 'rewarded');

  const { s: u, code: d } = setup();
  claimReferral(u, 'other', { code: d, installationId: FRIEND_PHONE }, ctx);
  recordTesterInstallation(u, 'other', INVITER_PHONE, ctx);
  confirm(u);
  assert.equal(reconcileReferrals(u, ctx), true);
  assert.equal(u.clientReferrals[0].status, 'not_counted');
  assert.equal(u.clientReferrals[0].reason, 'same_phone');
  assert.equal(u.vouchers.length, 0);
  assert.equal(pushes(u, 'invite_friend_rewarded').length, 0);
});

test('installs alone earn nothing: no voucher before a confirmed, client-paid first order', () => {
  const { s, code } = setup();
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  assert.equal(reconcileReferrals(s, ctx), false);
  // A checkout settled entirely by a GRIDGO voucher is not a paid order.
  confirm(s, LATER, { confirmationSource: 'gridgo_voucher' });
  assert.equal(reconcileReferrals(s, ctx), false);
  assert.equal(s.vouchers.length, 0);
  // Neither does a paid order already cancelled or refunded when the award runs.
  confirm(s, LATER, { confirmationSource: 'manual_ops' });
  s.orders[0].state = 'cancelled';
  assert.equal(reconcileReferrals(s, ctx), false);
  s.orders[0].state = 'production';
  s.refundSettlements.push({ id: 'rs_1', orderId: 'order', disposition: 'cancelled' });
  assert.equal(reconcileReferrals(s, ctx), false);
  s.refundSettlements[0].disposition = 'price_adjustment';
  assert.equal(reconcileReferrals(s, ctx), true, 'a price adjustment is not a refund');
});

test('the first confirmed payment awards both 30-day vouchers once and pushes the inviter', () => {
  const { s, code } = setup();
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  const paidAt = '2026-10-06T00:00:00.000Z';
  confirm(s, paidAt);
  const at = '2026-10-06T00:00:05.000Z';
  assert.equal(reconcileReferrals(s, { id, at }), true);
  assert.equal(reconcileReferrals(s, { id, at }), false, 'awarded once');
  const referral = s.clientReferrals[0];
  assert.equal(referral.status, 'rewarded');
  assert.equal(referral.firstOrderId, 'order');
  assert.equal(referral.firstPaidAt, paidAt);
  assert.equal(referral.amountMinor, 1500, 'the existing invite amount, unchanged');
  assert.deepEqual(s.vouchers.map(v => v.clientId).sort(), ['client', 'other']);
  for (const voucher of s.vouchers) {
    assert.equal(voucher.valueMinor, 1500);
    assert.equal(voucher.issuedAt, at);
    assert.equal(Date.parse(voucher.expiresAt) - Date.parse(at), 30 * 86400000, 'the 30 days start at the award');
    assert.equal(s.voucherCampaigns.find(c => c.id === voucher.campaignId).purpose, 'invite_friend');
  }
  const earned = pushes(s, 'invite_friend_rewarded');
  assert.equal(earned.length, 1);
  assert.equal(earned[0].userId, 'client');
  assert.equal(earned[0].body, 'You earned an invite voucher.');
  assert.deepEqual(publicInviteFriend(s, 'client', at).counts, { downloaded: 1, firstOrder: 1, vouchersEarned: 1 });
  assert.equal(publicInviteFriend(s, 'other', at).invitedBy.voucher.status, 'available');
  // GRIDGO funds it from the same monthly tester budget as the referral it replaces.
  assert.equal(testerBudget(s, at).usedMinor, 3000);
  const row = staffReferral(s, referral, at);
  assert.equal(row.vouchers.friend.status, 'available');
  assert.equal(row.inviter.id, 'client');
  assert.equal(JSON.stringify(row).includes(FRIEND_PHONE), false, 'staff rows never carry the installation');
});

test('the friend voucher comes on top of their own Founding User voucher', () => {
  const { s, code } = setup();
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  const mission = createTesterReward(s, { kind: 'mission', clientId: 'other', inviterId: null, inviteId: null, amountMinor: 1500 }, ctx);
  issueTesterReward(s, mission, ctx);
  confirm(s);
  reconcileReferrals(s, ctx);
  assert.equal(s.vouchers.filter(v => v.clientId === 'other').length, 2);
});

test('switch off: older apps see no change and nothing is awarded', async () => {
  const { s, code } = setup({ enabled: false });
  assert.deepEqual(releaseSwitches({}).inviteFriend, { enabled: false });
  assert.deepEqual(defaultOperationalSettings().inviteFriend, { enabled: false });
  assert.equal(defaultOperationalSettings().inviteLinkBaseUrl, null);
  const call = (user, method, path, body = {}) => routeReferrals({ req: { method }, url: new URL(path, 'http://api.test'), store: s,
    user, readBody: async () => body, now: () => LATER, id });
  const client = { id: 'other', role: 'client' };
  assert.deepEqual((await call(client, 'GET', '/me/invite-friend')).body, { serverTime: LATER, enabled: false });
  await assert.rejects(call(client, 'POST', '/me/invite-friend/claim', { code, installationId: FRIEND_PHONE }), { code: 'invite_friend_off' });
  await assert.rejects(call(client, 'POST', '/me/invite-friend/code', {}), { code: 'invite_friend_off' });
  // A mapped or earlier counted friend who pays meanwhile waits for the switch.
  s.settings.inviteFriend = { enabled: true };
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  s.settings.inviteFriend = { enabled: false };
  confirm(s);
  assert.equal(reconcileReferrals(s, ctx), false);
  assert.equal(s.vouchers.length, 0);
  s.settings.inviteFriend = { enabled: true };
  assert.equal(reconcileReferrals(s, ctx), true);
  // Paths outside this feature are untouched.
  assert.equal(await call(client, 'GET', '/me/founding-tester'), null);
});

test('budget: a short month pauses both vouchers until a Super Admin resumes', () => {
  const { s, code } = setup();
  s.settings.testerMonthlyBudgetMinor = 1500;
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  confirm(s);
  assert.equal(reconcileReferrals(s, ctx), true);
  assert.equal(s.clientReferrals[0].status, 'paused');
  assert.equal(s.clientReferrals[0].reason, 'monthly_budget');
  assert.equal(s.vouchers.length, 0);
  assert.equal(reconcileReferrals(s, ctx), false, 'paused referrals wait for an explicit resume');
  resumeReferral(s, s.clientReferrals[0], ctx);
  assert.equal(s.clientReferrals[0].status, 'paused', 'still short');
  s.settings.testerMonthlyBudgetMinor = 3000;
  resumeReferral(s, s.clientReferrals[0], ctx);
  assert.equal(s.clientReferrals[0].status, 'rewarded');
  assert.equal(s.vouchers.length, 2);
  assert.throws(() => resumeReferral(s, s.clientReferrals[0], ctx), { code: 'referral_not_paused' });
});

test('staff cancel voids both unused vouchers, is audited, and cannot cut into a submitted checkout', async () => {
  const { s, code } = setup();
  claimReferral(s, 'other', { code, installationId: FRIEND_PHONE }, ctx);
  confirm(s); reconcileReferrals(s, ctx);
  const referral = s.clientReferrals[0];
  const friendVoucher = s.vouchers.find(v => v.id === referral.voucherId);
  s.voucherReservations.push({ id: 'vres_1', voucherId: friendVoucher.id, clientId: 'other', cartId: 'cart', status: 'reserved',
    createdAt: LATER, expiresAt: '2026-10-05T02:00:00.000Z', data: { orderIds: ['order'] } });
  fails(() => cancelReferral(s, referral, 'Same household', { ...ctx, actorId: 'admin' }), 'voucher_payment_reconciliation_required');
  s.voucherReservations[0].status = 'consumed'; friendVoucher.status = 'used';
  assert.equal(cancelReferral(s, referral, 'Same household', { ...ctx, actorId: 'admin' }), true);
  assert.equal(referral.status, 'cancelled');
  assert.equal(referral.cancelReason, 'Same household');
  assert.equal(referral.cancelledBy, 'admin');
  assert.equal(friendVoucher.status, 'used', 'a used voucher stays history, never debt');
  assert.equal(friendVoucher.data.referralCancelled, true);
  assert.equal(s.vouchers.find(v => v.id === referral.inviterVoucherId).status, 'void');
  assert.ok(s.auditLog.some(a => a.action === 'referral.cancelled' && a.actorId === 'admin' && a.detail.reason === 'Same household'));
  assert.equal(cancelReferral(s, referral, 'again', ctx), false, 'idempotent');
  assert.deepEqual(publicInviteFriend(s, 'client', LATER).counts, { downloaded: 0, firstOrder: 0, vouchersEarned: 0 });

  // A counted referral that is cancelled never awards.
  const { s: t, code: c } = setup();
  claimReferral(t, 'other', { code: c, installationId: FRIEND_PHONE }, ctx);
  cancelReferral(t, t.clientReferrals[0], 'Spare phone', ctx);
  confirm(t);
  assert.equal(reconcileReferrals(t, ctx), false);
  assert.equal(t.vouchers.length, 0);

  // Routes: Operations reads the list; only Super Admin cancels, with a reason.
  const { s: u, code: d } = setup();
  claimReferral(u, 'other', { code: d, installationId: FRIEND_PHONE }, ctx);
  confirm(u); reconcileReferrals(u, ctx);
  const route = (user, method, path, body = {}) => routeReferrals({ req: { method }, url: new URL(path, 'http://api.test'), store: u,
    user, readBody: async () => body, now: () => LATER, id });
  const list = await route({ id: 'ops', role: 'ops_admin' }, 'GET', '/ops/referrals?status=rewarded');
  assert.equal(list.body.total, 1);
  assert.equal(list.body.referrals[0].friend.id, 'other');
  assert.equal(list.body.referrals[0].firstOrderAt, LATER);
  await assert.rejects(route({ id: 'other', role: 'client' }, 'GET', '/ops/referrals'), { code: 'forbidden' });
  await assert.rejects(route({ id: 'ops', role: 'ops_admin' }, 'POST', `/admin/referrals/${u.clientReferrals[0].id}/cancel`, { reason: 'x' }), { code: 'forbidden' });
  await assert.rejects(route({ id: 'admin', role: 'super_admin' }, 'POST', `/admin/referrals/${u.clientReferrals[0].id}/cancel`, { reason: ' ' }), { code: 'referral_reason_required' });
  await assert.rejects(route({ id: 'ops', role: 'ops_admin' }, 'GET', '/ops/referrals?status=nope'), { code: 'invalid_referral_status' });
  // The generic wallet void routes through the referral; reissue is refused.
  const voucher = u.vouchers[0];
  const wallet = (action) => routeVouchers({ req: { method: 'POST', headers: {} }, url: new URL(`/admin/vouchers/${voucher.id}/${action}`, 'http://api.test'),
    store: u, user: { id: 'admin', role: 'super_admin' }, readBody: async () => ({ reason: 'Broke the rules' }), readRawBody: async () => Buffer.from(''), now: () => LATER, id });
  await assert.rejects(wallet('reissue'), { code: 'referral_voucher_managed' });
  await wallet('void');
  assert.equal(u.clientReferrals[0].status, 'cancelled');
  assert.ok(u.vouchers.every(v => v.status === 'void'));
});

test('decision 3: friends counted under the form rules map once, checked against the new rules', () => {
  const { s, code } = setup();
  s.users.find(u => u.id === 'other').createdAt = LATER;
  for (const userId of ['issued', 'blocked', 'samephone', 'oldaccount']) addClient(s, userId, LATER);
  s.users.find(u => u.id === 'oldaccount').createdAt = '2026-09-01T00:00:00.000Z';
  for (const email of ['other', 'issued', 'blocked', 'samephone', 'oldaccount']) submitTesterInvite(s, { code, email: `${email}@example.invalid` }, ctx);
  matchTesterInvites(s, ctx);
  recordTesterInstallation(s, 'samephone', INVITER_PHONE, ctx);
  const invite = clientId => s.testerInvites.find(i => i.clientId === clientId);
  const issued = createTesterReward(s, { kind: 'referral', clientId: 'issued', inviterId: 'client', inviteId: invite('issued').id, amountMinor: 3000 }, ctx);
  issueTesterReward(s, issued, ctx);
  s.testerRewards.push({ ...structuredClone(issued), id: 'trwd_blocked', clientId: 'blocked', inviteId: invite('blocked').id, status: 'blocked', issuedAt: null, voucherId: null, inviterVoucherId: null });
  confirm(s);

  const before = JSON.stringify(s);
  const plan = referralMappingPlan(s);
  assert.equal(JSON.stringify(s), before, 'the dry run writes nothing');
  const decision = Object.fromEntries(plan.rows.map(r => [r.friend.id, [r.decision, r.reason, r.mappedStatus]]));
  assert.deepEqual(decision, {
    other: ['map', null, 'counted'], issued: ['map', null, 'rewarded'], blocked: ['skip', 'legacy_reward_blocked', null],
    samephone: ['skip', 'same_phone', null], oldaccount: ['skip', 'account_not_new', null],
  });
  assert.equal(plan.rows.find(r => r.friend.id === 'other').firstOrderId, 'order');

  const applied = applyReferralMapping(s, { id, at: LATER });
  assert.equal(applied.applied, 2);
  assert.equal(pushes(s, 'invite_friend_joined').length, 0, 'mapping sends no push');
  const mappedIssued = s.clientReferrals.find(r => r.clientId === 'issued');
  assert.equal(mappedIssued.legacyRewardId, issued.id);
  assert.equal(mappedIssued.status, 'rewarded');
  // The already-paid mapped friend is awarded now, with 30 days from the award.
  const awardAt = '2026-12-20T00:00:00.000Z';
  assert.equal(reconcileReferrals(s, { id, at: awardAt }), true);
  const other = s.clientReferrals.find(r => r.clientId === 'other');
  assert.equal(other.status, 'rewarded');
  assert.equal(s.vouchers.find(v => v.id === other.voucherId).expiresAt, '2027-01-19T00:00:00.000Z');
  // The form-rule reward no longer fires for a mapped friend: never twice.
  assert.equal(testerInviteNeedsReconciliation(s, 'other'), false);
  assert.equal(reconcileTesterInvite(s, 'other', ctx), false);
  assert.deepEqual(publicInviteFriend(s, 'client', awardAt).counts, { downloaded: 2, firstOrder: 1, vouchersEarned: 2 });
  // Running it again maps nobody twice.
  assert.equal(applyReferralMapping(s, { id, at: LATER }).applied, 0);
  assert.equal(referralMappingPlan(s).rows.filter(r => r.reason === 'already_mapped').length, 2);
  // Cancelling a mapped legacy referral voids the earlier reward it stands for.
  cancelReferral(s, mappedIssued, 'Review', { ...ctx, actorId: 'admin' });
  assert.equal(s.testerRewards.find(r => r.id === issued.id).status, 'voided');
});

test('the invite link base address is a setting, empty by default', () => {
  const settings = defaultOperationalSettings();
  assert.equal(inviteLink(settings, 'ABC'), null);
  assert.equal(inviteLink({ inviteLinkBaseUrl: 'https://example.test/invite' }, 'ABC'), 'https://example.test/invite?code=ABC');
  assert.equal(inviteLink({ inviteLinkBaseUrl: 'https://example.test/i?src=app' }, 'ABC'), 'https://example.test/i?src=app&code=ABC');
  assert.equal(inviteLink({ inviteLinkBaseUrl: 'https://example.test/invite' }, null), null);
  for (const bad of ['http://example.test/invite', 'https://example.test/invite#x', 'https://example.test/invite?code=1',
    'https://user:pass@example.test/', ' https://example.test/', 'invite', '', 7])
    assert.equal(validInviteLinkBaseUrl(bad), false, String(bad));
  assert.doesNotThrow(() => validateOperationalSettings({ ...settings, inviteLinkBaseUrl: 'https://example.test/invite' }));
  assert.throws(() => validateOperationalSettings({ ...settings, inviteLinkBaseUrl: 'http://example.test/invite' }), { code: 'invalid_invite_link_base_url' });
  for (const value of [null, true, {}, { enabled: 'yes' }, { enabled: true, extra: 1 }])
    assert.throws(() => validateReleaseSwitches({ inviteFriend: value }), { code: 'invalid_invite_friend_settings' });
  const { s } = setup();
  s.settings.inviteLinkBaseUrl = 'https://example.test/invite';
  const view = publicInviteFriend(s, 'client', LATER);
  assert.equal(view.link, `https://example.test/invite?code=${view.code}`);
  assert.equal(view.voucherValidityDays, 30);
});
