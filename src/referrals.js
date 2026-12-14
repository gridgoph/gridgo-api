/**
 * Invite a friend (api#596). Contract: docs/INVITE_FRIEND_API.md.
 *
 * A friend who signs up with an inviter's personal code is counted under
 * Downloaded. Their first confirmed, client-paid order awards both people one
 * 30-day invite voucher of `rewards.inviteMinor` (GRIDGO funded, inside the
 * existing monthly tester budget). Installs alone earn nothing. Every rule is
 * enforced here, behind the `inviteFriend` release switch, which ships off.
 */
import { releaseSwitch } from './release-switches.js';
import { inviteLink } from './invite-link.js';
import { promotionSettings } from './promotion-settings.js';
import { issueVoucher, generatedVoucherCode, voucherFail as fail, voucherEvent, releaseVoucherReservations, publicVoucher } from './vouchers.js';
import { testerBudget, voidTesterReward } from './tester-rewards.js';
import { recordTesterInstallation } from './tester-invites.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';
import { isReviewData } from './review-data.js';

/** A code is accepted only from an account this new: sign-up and the code arrive together. */
export const REFERRAL_CLAIM_WINDOW_MS = 24 * 3600000;
export const REFERRAL_VOUCHER_DAYS = 30;
export const REFERRAL_PUSH = Object.freeze({
  joined: 'Your friend joined GRIDGO with your link.',
  rewarded: 'You earned an invite voucher.',
});
export const REFERRAL_STATUSES = Object.freeze(['counted', 'paused', 'rewarded', 'not_counted', 'cancelled']);

export const inviteFriendEnabled = store => releaseSwitch(store.settings, 'inviteFriend').enabled === true;
const init = store => { for (const key of ['clientReferrals', 'testerInviteCodes', 'testerInvites', 'testerInstallations', 'testerRewards']) store[key] ||= []; };
const userOf = (store, userId) => store.users.find(u => u.id === userId);
const clientProfile = (store, clientId) => store.clientProfiles?.find(row => row.userId === clientId);
const isClient = (store, userId) => { const user = userOf(store, userId);
  return Boolean(user) && !isReviewData(user) && store.userRoleMemberships.some(m => m.userId === userId && m.role === 'client'); };
export const referralFor = (store, clientId) => (store.clientReferrals || []).find(r => r.clientId === clientId) || null;
export const normalizeInviteCode = code => typeof code === 'string' ? code.trim().toUpperCase() : '';

// Only called for a newly created identity. Keep invalid or absent codes
// non-blocking: the ordinary claim endpoint supplies the client-facing error.
export function bindSignupInvite(store, clientId, input) {
  if (!inviteFriendEnabled(store)) return;
  const code = normalizeInviteCode(input);
  if (!code) return;
  init(store);
  const owner = store.testerInviteCodes.find(row => row.code === code);
  if (!owner || owner.clientId === clientId || !isClient(store, owner.clientId)) return;
  const profile = clientProfile(store, clientId);
  if (profile) profile.signupInviterId = owner.clientId;
}

/** Settlements that only adjust a delivery or price are not refunds of the order. */
export const REFERRAL_ADJUSTMENT_DISPOSITIONS = Object.freeze(['delivery_adjustment', 'price_adjustment']);
/**
 * First order the friend paid for themselves: a confirmed first payment, not a
 * voucher-only settlement, and not already cancelled or refunded when the award
 * runs. A refund after the award is for staff to cancel (docs/INVITE_FRIEND_API.md#award).
 * Mirrored by REFERRAL_AWARD_DUE_SQL in src/save-upkeep.js.
 */
const selfPaid = order => order.payments?.initial?.status === 'confirmed' && order.payments.initial.confirmationSource !== 'gridgo_voucher';
/** Rule 3 at sign-up: any self-paid confirmed payment ever, even one later cancelled or refunded. */
export const hasEverPaid = (store, clientId) => (store.orders || []).some(order => order.clientId === clientId && !isReviewData(order) && selfPaid(order));
export function firstPaidOrder(store, clientId) {
  const refunded = new Set((store.refundSettlements || []).filter(r => !REFERRAL_ADJUSTMENT_DISPOSITIONS.includes(r.disposition)).map(r => r.orderId));
  const paid = (store.orders || []).filter(order => order.clientId === clientId && !isReviewData(order) && !order.removedAt
    && order.state !== 'cancelled' && !refunded.has(order.id) && selfPaid(order));
  const at = order => order.payments.initial.confirmedAt || order.updatedAt || order.createdAt;
  return paid.sort((a, b) => String(at(a)).localeCompare(String(at(b))) || a.id.localeCompare(b.id))[0] || null;
}

/**
 * Rule 4, a second account on the same phone: another client account that
 * reported one of this account's app installations and existed first (the
 * inviter always counts). The installation is the app's existing per-install
 * UUID (docs/FOUNDING_TESTER_API.md); no new device identifier is collected.
 */
export function earlierAccountOnSamePhone(store, clientId, inviterId) {
  const own = new Set((store.testerInstallations || []).filter(r => r.clientId === clientId).map(r => String(r.installationId).toLowerCase()));
  if (!own.size) return null;
  const created = Date.parse(userOf(store, clientId)?.createdAt);
  const owners = new Set((store.testerInstallations || []).filter(r => r.clientId !== clientId && own.has(String(r.installationId).toLowerCase())).map(r => r.clientId));
  return [...owners].sort().find(other => other === inviterId || !(Date.parse(userOf(store, other)?.createdAt) >= created)) || null;
}

function notifyInviter(store, referral, kind, { id, at }) {
  store.notifications.push({ id: id('not'), userId: referral.inviterId, appRole: 'client', type: `invite_friend_${kind}`,
    title: 'Invite a friend', body: REFERRAL_PUSH[kind], at, read: false });
  queueInvalidate(store, { resource: 'notifications', userIds: [referral.inviterId] });
}
function referralEvent(store, referral, action, { id, at, actorId = null }, detail = {}) {
  store.auditLog.push({ id: id('aud'), at, actorId, actorRole: userOf(store, actorId)?.role || 'system',
    action: `referral.${action}`, entityType: 'client_referral', entityId: referral.id,
    detail: { inviterId: referral.inviterId, clientId: referral.clientId, source: referral.source, ...detail } });
  for (const member of privilegedAdminMemberships(store)) store.notifications.push({ id: id('not'), at, userId: member.userId,
    appRole: member.role, type: `referral_${action}`, title: 'Invite a friend update', body: `Referral ${action.replace(/_/g, ' ')}.`, read: false, push: false });
  queueInvalidate(store, { resource: 'identity', userIds: [referral.inviterId, referral.clientId] });
}
const setStatus = (referral, status, reason, at) => Object.assign(referral, { status, reason, updatedAt: at });

/** Sign-up with a code. Rules 1-3 here; rule 4 here and again at award. */
export function claimReferral(store, clientId, body, ctx) {
  const { id, at } = ctx;
  init(store);
  const code = normalizeInviteCode(body?.code);
  const owner = code ? store.testerInviteCodes.find(r => r.code === code) : null;
  if (!owner || !isClient(store, owner.clientId)) fail(400, 'invalid_invite_code');
  if (!isClient(store, clientId)) fail(403, 'tester_client_required');
  const existing = referralFor(store, clientId);
  if (existing) {
    if (existing.inviterId !== owner.clientId) fail(409, 'referral_already_claimed');
    return { referral: existing, created: false };
  }
  if (owner.clientId === clientId) fail(409, 'referral_own_code');
  if (store.testerInvites.some(i => i.clientId === clientId)) fail(409, 'referral_already_claimed');
  const user = userOf(store, clientId);
  const signupInviter = clientProfile(store, clientId)?.signupInviterId;
  if (signupInviter && signupInviter !== owner.clientId) fail(409, 'referral_already_claimed');
  if (!signupInviter && releaseSwitch(store.settings, 'inviteFriendSignupOnly').enabled) fail(409, 'referral_account_not_new');
  if (!(Date.parse(at) - Date.parse(user.createdAt) <= REFERRAL_CLAIM_WINDOW_MS) || hasEverPaid(store, clientId)
    // Older than the inviter's code: the account existed before the link did. This also refuses every loop.
    || !(Date.parse(user.createdAt) >= Date.parse(owner.createdAt))) fail(409, 'referral_account_not_new');
  if (body?.installationId == null) fail(400, 'invalid_tester_installation_id');
  recordTesterInstallation(store, clientId, body.installationId, ctx);
  if (earlierAccountOnSamePhone(store, clientId, owner.clientId)) fail(409, 'referral_same_phone');
  const referral = { id: id('ref'), inviterId: owner.clientId, clientId, code, source: 'link', testerInviteId: null, legacyRewardId: null,
    installationId: String(body.installationId).toLowerCase(), status: 'counted', reason: null, createdAt: user.createdAt, firstOrderId: null, firstPaidAt: null,
    amountMinor: null, rewardedAt: null, voucherId: null, inviterVoucherId: null, cancelledAt: null, cancelledBy: null, cancelReason: null, updatedAt: at };
  store.clientReferrals.push(referral);
  referralEvent(store, referral, 'counted', ctx);
  notifyInviter(store, referral, 'joined', ctx);
  return { referral, created: true };
}

function issueReferralVouchers(store, referral, amountMinor, ctx) {
  return [referral.clientId, referral.inviterId].map(clientId => {
    const campaign = { id: ctx.id('vcamp'), name: 'Invite a friend voucher', purpose: 'invite_friend', code: generatedVoucherCode(), mode: 'assigned',
      status: 'active', valueMinor: amountMinor, totalLimit: 1, perAccountLimit: 1, validityDays: REFERRAL_VOUCHER_DAYS, endsAt: null, createdAt: ctx.at, updatedAt: ctx.at };
    store.voucherCampaigns.push(campaign);
    const { voucher } = issueVoucher(store, campaign, clientId, { ...ctx, adultConfirmed: false });
    voucher.data.referralId = referral.id;
    return voucher;
  });
}

/** First confirmed payment awards both vouchers once. Returns whether anything changed. */
export function awardReferral(store, referral, ctx, { resume = false } = {}) {
  const { at } = ctx;
  if (!(referral.status === 'counted' || (resume && referral.status === 'paused'))) return false;
  const order = firstPaidOrder(store, referral.clientId);
  if (!order) return false;
  let changed = false;
  if (!referral.firstPaidAt) {
    Object.assign(referral, { firstOrderId: order.id, firstPaidAt: order.payments.initial.confirmedAt || at, updatedAt: at });
    changed = true;
  }
  const broken = !isClient(store, referral.clientId) || !isClient(store, referral.inviterId) ? 'review_account'
    : earlierAccountOnSamePhone(store, referral.clientId, referral.inviterId) ? 'same_phone' : null;
  if (broken) {
    setStatus(referral, 'not_counted', broken, at);
    referralEvent(store, referral, 'not_counted', ctx, { reason: broken });
    return true;
  }
  const amountMinor = promotionSettings(store).rewards.inviteMinor;
  const budget = testerBudget(store, at);
  if (BigInt(budget.usedMinor) + 2n * BigInt(amountMinor) > BigInt(Number.MAX_SAFE_INTEGER)) fail(409, 'tester_budget_overflow');
  if (budget.remainingMinor != null && budget.remainingMinor < 2 * amountMinor) {
    if (referral.status !== 'paused') { setStatus(referral, 'paused', 'monthly_budget', at); referralEvent(store, referral, 'paused', ctx, { reason: 'monthly_budget' }); return true; }
    return changed;
  }
  const [friendVoucher, inviterVoucher] = issueReferralVouchers(store, referral, amountMinor, ctx);
  Object.assign(referral, { status: 'rewarded', reason: null, rewardedAt: at, amountMinor, voucherId: friendVoucher.id, inviterVoucherId: inviterVoucher.id, updatedAt: at });
  referralEvent(store, referral, 'rewarded', ctx, { amountMinor, voucherIds: [friendVoucher.id, inviterVoucher.id], orderId: referral.firstOrderId });
  notifyInviter(store, referral, 'rewarded', ctx);
  return true;
}

/** Save-boundary hook: award every counted referral whose friend has now paid. Switch off: nothing. */
export function reconcileReferrals(store, ctx, { clientIds = null } = {}) {
  if (!inviteFriendEnabled(store)) return false;
  const waiting = (store.clientReferrals || []).filter(r => r.status === 'counted' && (!clientIds || clientIds.includes(r.clientId)));
  if (!waiting.length) return false;
  // One pass over orders per save, not one per waiting friend.
  const waitingIds = new Set(waiting.map(r => r.clientId));
  const paid = new Set((store.orders || []).filter(o => waitingIds.has(o.clientId) && o.payments?.initial?.status === 'confirmed').map(o => o.clientId));
  let changed = false;
  for (const referral of waiting) if (paid.has(referral.clientId)) changed = awardReferral(store, referral, ctx) || changed;
  return changed;
}

const referralVouchers = (store, referral) => [referral.voucherId, referral.inviterVoucherId].filter(Boolean).map(key => store.vouchers.find(v => v.id === key)).filter(Boolean);

/** Staff cancel: a counted/paused referral never awards; a rewarded one voids both unused vouchers. */
export function cancelReferral(store, referral, reason, ctx) {
  const { at, actorId = null } = ctx;
  if (referral.status === 'cancelled') return false;
  if (referral.status === 'not_counted') fail(409, 'referral_not_cancellable');
  if (referral.legacyRewardId) {
    const legacy = store.testerRewards.find(r => r.id === referral.legacyRewardId);
    if (legacy && legacy.status !== 'voided') voidTesterReward(store, legacy, reason, ctx);
  }
  const vouchers = referralVouchers(store, referral);
  if (vouchers.some(v => store.voucherReservations.some(r => r.voucherId === v.id && r.status === 'reserved' && r.data.orderIds?.length))) {
    fail(409, 'voucher_payment_reconciliation_required');
  }
  for (const voucher of vouchers) {
    // A used voucher stays a historical consumption; it never becomes cash or debt.
    if (voucher.status === 'available') {
      releaseVoucherReservations(store, ctx, r => r.voucherId === voucher.id);
      voucher.status = 'void'; voucher.data.voidedAt = at;
      voucherEvent(store, voucher, 'void', { ...ctx, reason });
    }
    voucher.data.referralCancelled = true;
  }
  Object.assign(referral, { status: 'cancelled', cancelledAt: at, cancelledBy: actorId, cancelReason: reason, updatedAt: at });
  referralEvent(store, referral, 'cancelled', ctx, { reason, voucherIds: vouchers.map(v => v.id) });
  return true;
}

/** Super Admin resume of a budget-paused referral; every rule and the budget are checked again. */
export function resumeReferral(store, referral, ctx) {
  if (referral.status !== 'paused') fail(409, 'referral_not_paused');
  awardReferral(store, referral, ctx, { resume: true });
  return referral;
}

const voucherSummary = (store, voucherId, at) => {
  const voucher = voucherId && store.vouchers.find(v => v.id === voucherId);
  if (!voucher) return null;
  const { id, status, issuedAt, expiresAt } = publicVoucher(store, voucher, at);
  return { id, status, issuedAt, expiresAt };
};
const counted = r => ['counted', 'paused', 'rewarded'].includes(r.status);

/** Client read: the inviter's code, link and three counts, and the caller's own referral state. */
export function publicInviteFriend(store, clientId, at) {
  init(store);
  const code = store.testerInviteCodes.find(r => r.clientId === clientId)?.code || null;
  const mine = store.clientReferrals.filter(r => r.inviterId === clientId && counted(r));
  const own = referralFor(store, clientId);
  return {
    enabled: true, code, link: inviteLink(store.settings, code), voucherValidityDays: REFERRAL_VOUCHER_DAYS,
    voucherAmountMinor: promotionSettings(store).rewards.inviteMinor,
    counts: { downloaded: mine.length, firstOrder: mine.filter(r => r.firstPaidAt).length, vouchersEarned: mine.filter(r => r.status === 'rewarded').length },
    invitedBy: own ? { status: own.status, countedAt: own.createdAt, firstOrderAt: own.firstPaidAt, voucher: voucherSummary(store, own.voucherId, at) } : null,
  };
}

const person = (store, userId) => { const user = userOf(store, userId); return { id: userId, name: user?.name ?? null, email: user?.email ?? null }; };
/** Staff row. Never exposes the installation UUID. */
export function staffReferral(store, referral, at) {
  const legacy = referral.legacyRewardId && store.testerRewards.find(r => r.id === referral.legacyRewardId);
  return {
    id: referral.id, source: referral.source, status: referral.status, reason: referral.reason,
    inviter: person(store, referral.inviterId), friend: person(store, referral.clientId),
    downloadedAt: referral.createdAt, firstOrderId: referral.firstOrderId, firstOrderAt: referral.firstPaidAt,
    rewardedAt: referral.rewardedAt, amountMinor: referral.amountMinor ?? (legacy ? legacy.amountMinor / 2 : null),
    vouchers: legacy ? { friend: voucherSummary(store, legacy.voucherId, at), inviter: voucherSummary(store, legacy.inviterVoucherId, at), legacyRewardId: legacy.id }
      : { friend: voucherSummary(store, referral.voucherId, at), inviter: voucherSummary(store, referral.inviterVoucherId, at), legacyRewardId: null },
    cancelledAt: referral.cancelledAt, cancelledBy: referral.cancelledBy, cancelReason: referral.cancelReason,
  };
}

/**
 * Decision 3 (8 December 2026): friends already counted under the form rules
 * (a matched tester invite) are checked against the new rules and mapped.
 * Pure: returns the list Admin reviews. Nothing is written here.
 */
export function referralMappingPlan(store) {
  init(store);
  const rows = [];
  for (const invite of store.testerInvites.filter(i => i.clientId).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) {
    const legacy = store.testerRewards.find(r => r.kind === 'referral' && r.clientId === invite.clientId) || null;
    const code = store.testerInviteCodes.find(r => r.clientId === invite.inviterId && r.code === invite.code);
    const friend = userOf(store, invite.clientId);
    const skip = referralFor(store, invite.clientId) ? 'already_mapped'
      : !isClient(store, invite.clientId) || !isClient(store, invite.inviterId) ? 'review_account'
      : invite.clientId === invite.inviterId ? 'own_code'
      : !code || !(Date.parse(friend.createdAt) >= Date.parse(code.createdAt)) ? 'account_not_new'
      : earlierAccountOnSamePhone(store, invite.clientId, invite.inviterId) ? 'same_phone'
      : legacy?.status === 'blocked' ? 'legacy_reward_blocked' : null;
    const paid = firstPaidOrder(store, invite.clientId);
    rows.push({ testerInviteId: invite.id, inviter: person(store, invite.inviterId), friend: person(store, invite.clientId),
      formRecordedAt: invite.createdAt, accountCreatedAt: friend?.createdAt ?? null, decision: skip ? 'skip' : 'map', reason: skip,
      mappedStatus: skip ? null : legacy?.status === 'issued' ? 'rewarded' : legacy?.status === 'voided' ? 'cancelled' : 'counted',
      legacyReward: legacy ? { id: legacy.id, status: legacy.status } : null, firstOrderId: paid?.id ?? null,
      firstOrderAt: paid ? paid.payments.initial.confirmedAt || null : null });
  }
  return { generatedFrom: 'tester_invites', total: rows.length, map: rows.filter(r => r.decision === 'map').length, skip: rows.filter(r => r.decision === 'skip').length, rows };
}

/** Writes the reviewed plan. A friend who has already paid is awarded at the next save once the switch is on. */
export function applyReferralMapping(store, ctx) {
  const plan = referralMappingPlan(store);
  const { id, at } = ctx;
  const created = [];
  for (const row of plan.rows.filter(r => r.decision === 'map')) {
    const invite = store.testerInvites.find(i => i.id === row.testerInviteId);
    const legacy = row.legacyReward && store.testerRewards.find(r => r.id === row.legacyReward.id);
    // Link only a reward that was really issued; one voided while still paused never paid anyone.
    const linked = legacy && ['issued', 'voided'].includes(legacy.status) && legacy.issuedAt ? legacy : null;
    const voided = legacy?.status === 'voided' ? legacy : null;
    const referral = { id: id('ref'), inviterId: invite.inviterId, clientId: invite.clientId, code: invite.code, source: 'mapped',
      testerInviteId: invite.id, legacyRewardId: linked?.id ?? null, installationId: null, status: row.mappedStatus,
      reason: linked ? 'existing_tester_referral' : null, createdAt: invite.matchedAt || invite.createdAt,
      firstOrderId: null, firstPaidAt: null, amountMinor: null, rewardedAt: linked ? linked.issuedAt : null, voucherId: null, inviterVoucherId: null,
      cancelledAt: voided ? voided.voidedAt || at : null, cancelledBy: null,
      cancelReason: voided ? 'Earlier tester referral reward was voided' : null, updatedAt: at };
    const paid = firstPaidOrder(store, invite.clientId);
    if (paid) Object.assign(referral, { firstOrderId: paid.id, firstPaidAt: paid.payments.initial.confirmedAt || at });
    store.clientReferrals.push(referral);
    referralEvent(store, referral, 'mapped', { ...ctx, actorId: null }, { testerInviteId: invite.id, status: referral.status });
    created.push(referral.id);
  }
  return { ...plan, applied: created.length, referralIds: created };
}
