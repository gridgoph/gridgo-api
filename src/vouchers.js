import { sweepPromotions } from './promotions.js';
import crypto from 'node:crypto';
import { voucherMoney } from './voucher-money.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';
import { emptyVoucherStore } from './voucher-store.js';
import { campaignDisplayName, TESTER_CAMPAIGN_PURPOSES } from './tester-campaigns.js';
import { collectionOnOrder } from './refund-policy.js';
import { recoveryFault } from './shop-move-pricing.js';

export const voucherFail = (status, code, message = code) => { throw Object.assign(new Error(message), { status, code }); };
export function initVouchers(store) { for (const [key, value] of Object.entries(emptyVoucherStore())) store[key] ||= value; }
const expired = (expiresAt, at) => Date.parse(expiresAt) <= Date.parse(at);
/**
 * The one rule for when a hold ends. A hold on a basket ends at its time. Once it carries orders it
 * no longer ends by time: their payment is confirmed, or the order is cancelled.
 * PLACED_HOLD_SQL is the same test for the idle lifecycle probe.
 */
const holdsOrder = reservation => Boolean(reservation.data?.orderIds?.length);
export const liveVoucherHold = (reservation, at) => reservation.status === 'reserved' && (holdsOrder(reservation) || !expired(reservation.expiresAt, at));
const PLACED_HOLD_SQL = `r.status = 'reserved' AND COALESCE(r.data->'orderIds', '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb)`;
const campaignFor = (store, voucher) => store.voucherCampaigns.find(c => c.id === voucher.campaignId);
export const normalizeVoucherCode = code => typeof code === 'string' ? code.trim().toUpperCase() : '';
/** Records the event in the ledger and audit log, and tells staff unless `staffNotice` is false. */
export function voucherEvent(store, voucher, kind, { id, at, actorId = null, reason = null, amountMinor = 0, staffNotice = true, ...detail }) {
  store.voucherLedger.push({ id: id('vled'), voucherId: voucher.id, campaignId: voucher.campaignId, clientId: voucher.clientId,
    kind, amountMinor, at, data: { actorId, reason, ...detail } });
  store.auditLog ||= [];
  store.auditLog.push({ id: id('aud'), at, actorId, actorRole: (store.users || []).find(user => user.id === actorId)?.role || null,
    action: `voucher.${kind}`, entityType: 'voucher', entityId: voucher.id, detail: { amountMinor, ...detail }, reason });
  if (!staffNotice) return;
  store.notifications ||= [];
  const name = campaignDisplayName(campaignFor(store, voucher)) || 'Voucher';
  for (const membership of privilegedAdminMemberships(store)) store.notifications.push({ id: id('not'), userId: membership.userId,
    appRole: membership.role, type: `voucher_${kind}`, title: 'Voucher activity', body: `${name}: ${kind}.`, at, read: false });
}
function notice(store, voucher, kind, { id, at }) {
  const name = campaignDisplayName(campaignFor(store, voucher));
  const title = kind === 'issued' ? 'Your GRIDGO voucher is ready' : 'Your GRIDGO voucher expires soon';
  const body = voucher.data?.expressDeliveryReward ? 'Your Friend Pass delivery reward is ready. Checkout shows its peso saving on your next delivery order.' : `${name}: PHP ${BigInt(voucher.valueMinor) / 100n}.${String(BigInt(voucher.valueMinor) % 100n).padStart(2, '0')}. Expires ${voucher.expiresAt}. Open your voucher wallet to use it.`;
  store.notifications ||= [];
  store.notifications.push({ id: id('not'), userId: voucher.clientId, appRole: 'client', type: `voucher_${kind}`, title, body, at, read: false,
    voucherId: voucher.id, ...(voucher.emailAllowed ? {} : { push: false }) });
  if (kind.startsWith('expiry_')) for (const membership of privilegedAdminMemberships(store)) store.notifications.push({ id: id('not'), userId: membership.userId,
    appRole: membership.role, type: `voucher_${kind}`, title: 'Voucher reminder', body: `${name}: ${kind}.`, at, read: false });
  queueInvalidate(store, { resource: 'notifications', userIds: [voucher.clientId] });
  const user = store.users.find(u => u.id === voucher.clientId);
  if (voucher.emailAllowed && user?.email) store.voucherEmailOutbox.push({ id: id('vmail'), voucherId: voucher.id,
    email: user.email, subject: title, body, status: 'pending', attempts: 0, nextAt: at, createdAt: at });
}
/** Internal reward hook. Caller holds the domain lock and saves notification/outbox atomically. */
export function issueVoucher(store, campaign, clientId, { id, at, actorId = null, adultConfirmed = false } = {}) {
  initVouchers(store);
  const prior = store.vouchers.find(v => v.campaignId === campaign.id && v.clientId === clientId);
  if (prior) return { voucher: prior, issued: false };
  if (campaign.status !== 'active' || (campaign.endsAt && expired(campaign.endsAt, at))) voucherFail(409, 'voucher_campaign_unavailable');
  if (!(store.userRoleMemberships || []).some(m => m.userId === clientId && m.role === 'client')) voucherFail(400, 'voucher_client_required');
  if (store.vouchers.filter(v => v.campaignId === campaign.id).length >= campaign.totalLimit) voucherFail(409, 'voucher_campaign_cap_reached');
  const voucher = { id: id('vch'), campaignId: campaign.id, clientId, status: 'available', valueMinor: campaign.valueMinor,
    issuedAt: at, expiresAt: campaign.endsAt || new Date(Date.parse(at) + campaign.validityDays * 86400000).toISOString(),
    emailAllowed: adultConfirmed === true,
    ...(['founding_launch', 'friend_pass'].includes(campaign.purpose) ? { promotionKind: campaign.purpose === 'founding_launch' ? 'founding' : 'friend_pass' } : {}),
    data: campaign.purpose === 'express_friend_pass' ? {expressDeliveryReward:true} : campaign.coversOrderTotal ? { coversOrderTotal: true, promotionClaimSequence: store.vouchers.filter(v => v.promotionKind).length + 1 } : {} };
  store.vouchers.push(voucher);
  voucherEvent(store, voucher, 'issued', { id, at, actorId });
  notice(store, voucher, 'issued', { id, at });
  return { voucher, issued: true };
}
export function availableVouchers(store, clientId, at, cartId = null) {
  return (store.vouchers || []).filter(v => v.clientId === clientId && v.status === 'available' && !expired(v.expiresAt, at)
    && (campaignFor(store, v)?.status === 'active' || (cartId && (store.voucherReservations || []).some(r => r.voucherId === v.id
      && r.cartId === cartId && liveVoucherHold(r, at))))
    && !(store.voucherReservations || []).some(r => r.voucherId === v.id
      && liveVoucherHold(r, at) && r.cartId !== cartId));
}
export function selectVoucher(store, cart, groups, at) {
  const candidates = availableVouchers(store, cart.clientId, at, cart.id).filter(v => (!v.data?.expressDeliveryReward || cart.fulfillmentMode === 'delivery') && voucherMoney(groups, v.valueMinor, v.data).voucherDiscountMinor > 0);
  const choice = (store.voucherCartChoices || []).find(c => c.id === cart.id);
  if (choice?.removed) return null;
  if (choice?.voucherId) return candidates.find(v => v.id === choice.voucherId) || null;
  return candidates.sort((a, b) => voucherMoney(groups, b.valueMinor, b.data).voucherDiscountMinor - voucherMoney(groups, a.valueMinor, a.data).voucherDiscountMinor
    || Date.parse(a.issuedAt) - Date.parse(b.issuedAt) || a.id.localeCompare(b.id))[0] || null;
}
export function releaseVoucherReservations(store, { id, at }, predicate = () => true) {
  initVouchers(store);
  let changed = false;
  for (const reservation of store.voucherReservations.filter(r => r.status === 'reserved' && predicate(r))) {
    reservation.status = 'released'; reservation.data.releasedAt = at;
    const voucher = store.vouchers.find(v => v.id === reservation.voucherId);
    // A client changing a basket lets its voucher go and holds it again each time: staff hear only about orders.
    voucherEvent(store, voucher, 'released', { id, at, reservationId: reservation.id, staffNotice: holdsOrder(reservation) });
    changed = true;
  }
  return changed;
}
export function reserveVoucher(store, voucher, cart, { id, at, orderIds = [], amountMinor = 0 }) {
  releaseVoucherReservations(store, { id, at }, r => !liveVoucherHold(r, at));
  if (!availableVouchers(store, cart.clientId, at, cart.id).some(v => v.id === voucher.id)) voucherFail(409, 'voucher_unavailable');
  let reservation = store.voucherReservations.find(r => r.cartId === cart.id && r.voucherId === voucher.id && r.status === 'reserved');
  if (reservation?.data.orderIds?.length) voucherFail(409, 'voucher_already_checked_out');
  releaseVoucherReservations(store, { id, at }, r => r.cartId === cart.id && r.voucherId !== voucher.id);
  if (!reservation) {
    reservation = { id: id('vres'), voucherId: voucher.id, clientId: cart.clientId, cartId: cart.id, status: 'reserved',
      createdAt: at, expiresAt: new Date(Math.min(Date.parse(voucher.expiresAt), Date.parse(at) + 30 * 60000)).toISOString(), data: {} };
    store.voucherReservations.push(reservation);
    voucherEvent(store, voucher, 'reserved', { id, at, reservationId: reservation.id, staffNotice: orderIds.length > 0 });
  }
  Object.assign(reservation.data, { orderIds, amountMinor });
  return reservation;
}
/** These exact orders already used their own voucher, and no refund decision or return has touched it since. */
function usedByTheseOrders(store, orders, discounted) {
  const redemption = store.voucherRedemptions.find(r => r.status === 'consumed' && r.data.orderIds?.length === orders.length
    && orders.every(o => r.data.orderIds.includes(o.id)));
  return Boolean(redemption && !redemption.data.refundDecisions && discounted.every(o => o.voucher.id === redemption.voucherId)
    && store.vouchers.find(v => v.id === redemption.voucherId)?.status === 'used');
}
const CANCELLED_CHECKOUT = 'An order in this checkout was cancelled, so its voucher cannot pay for the rest. Nothing was confirmed.';
/**
 * Why this order can no longer use its voucher, or null. The voucher's own expiry does not matter:
 * it was checked when the order was placed. A released hold belongs to an order placed when holds
 * still ended by time; it can take the same voucher back while nobody else has it.
 */
function voucherLost(store, voucher, reservation, at) {
  const because = text => `${text} This order's lower total cannot be confirmed without its voucher. Nothing was confirmed.`;
  if (!voucher || !['reserved', 'released'].includes(reservation.status)) return because('The voucher on this order was already used or given back.');
  if (voucher.status === 'used') return because('The voucher on this order was already used.');
  if (voucher.status !== 'available') return because('The voucher on this order was withdrawn.');
  const other = store.voucherReservations.find(r => r !== reservation && r.voucherId === voucher.id && liveVoucherHold(r, at));
  if (!other) return null;
  return because(holdsOrder(other) ? 'The voucher on this order is now held by another order.'
    : 'The voucher on this order is now held by another basket. Try again after that hold ends.');
}
export function confirmVoucher(store, orders, { id, at, actorId }) {
  initVouchers(store);
  const discounted = orders.filter(o => o.voucher);
  if (!discounted.length) return;
  // Accept-first Express cash at pickup uses the voucher when the client chooses cash, before any
  // payment. The hand-over, or the payment to a replacement shop, confirms the same order later and
  // must not use it again. Every other order uses its voucher with the payment, so a repeat is refused.
  if (orders.every(o => o.expressOrder?.acceptFlow === 2 && o.state !== 'cancelled')
    && usedByTheseOrders(store, orders, discounted)) return;
  const reservation = store.voucherReservations.find(r => r.data.orderIds?.includes(discounted[0].id));
  const voucher = store.vouchers.find(v => v.id === reservation?.voucherId);
  const released = reservation?.status === 'released';
  if (released && orders.some(o => o.state === 'cancelled')) voucherFail(409, 'voucher_cancelled_checkout', CANCELLED_CHECKOUT);
  const lost = voucherLost(store, voucher, reservation, at)
    || (released && discounted.some(o => o.voucher.id !== voucher.id) ? 'This order names a different voucher. Nothing was confirmed.' : null);
  if (lost) voucherFail(409, 'voucher_expired_or_unavailable', lost);
  if (reservation.data.orderIds.length !== orders.length || !orders.every(o => reservation.data.orderIds.includes(o.id))) voucherFail(409, 'voucher_payment_boundary_required');
  if (orders.some(o => o.state === 'cancelled')) voucherFail(409, 'voucher_cancelled_checkout', CANCELLED_CHECKOUT);
  if (released) {
    // Only a basket hold past its time can still be here: a live one is refused above.
    releaseVoucherReservations(store, { id, at }, r => r.voucherId === voucher.id);
    reservation.data.retakenAt = at;
    voucherEvent(store, voucher, 'reserved', { id, at, actorId, reservationId: reservation.id, retaken: true, orderIds: [...reservation.data.orderIds] });
  }
  // Pausing stops new reservations; an existing valid promise is honored.
  reservation.status = 'consumed';
  voucher.status = 'used';
  const redemption = { id: id('vrd'), voucherId: voucher.id, reservationId: reservation.id, clientId: voucher.clientId,
    amountMinor: reservation.data.amountMinor, status: 'consumed', createdAt: at, data: { orderIds: [...reservation.data.orderIds] } };
  store.voucherRedemptions.push(redemption);
  voucherEvent(store, voucher, 'redeemed', { id, at, actorId, amountMinor: redemption.amountMinor, redemptionId: redemption.id, orderIds: redemption.data.orderIds });
}
/** Settle a zero-client-cash checkout at its complete voucher boundary, never as a transfer. */
export function settleVoucherInitial(store, orders, { id, at, actorId }) {
  if (!orders.length || orders.some(o => o.payments.initial.amountMinor !== 0)) voucherFail(409, 'voucher_zero_cash_boundary_required');
  confirmVoucher(store, orders, { id, at, actorId });
  for (const order of orders) {
    Object.assign(order.payments.initial, { method: 'gridgo_voucher', status: 'confirmed', confirmationSource: 'gridgo_voucher',
      confirmedAt: at, confirmedBy: null, reference: null, proofFileId: null, submittedAt: null });
    order.state = 'needs_qa';
    order.paymentStatus = order.payments.final_online.status === 'not_required' ? 'paid' : 'initial_payment_confirmed';
    order.updatedAt = at;
    order.timeline.push({ at, by: actorId, state: order.state, note: 'Initial installment settled by GRIDGO voucher; no client transfer required.' });
    store.auditLog.push({ id: id('aud'), at, actorId, actorRole: 'client', action: 'payment.zero_cash_settled', entityType: 'order', entityId: order.id,
      orderId: order.id, detail: { voucherId: order.voucher?.id, amountMinor: 0, source: 'gridgo_voucher' } });
    queueInvalidate(store, { resource: 'orders', userIds: [order.clientId] });
  }
}
export function restoreVoucherForRefund(store, order, { id, at, actorId, clientCaused, reason }) {
  initVouchers(store);
  if (!order.voucher) return;
  if (typeof clientCaused !== 'boolean') voucherFail(400, 'voucher_refund_fault_required');
  const redemption = store.voucherRedemptions.find(r => r.data.orderIds?.includes(order.id) && r.status === 'consumed');
  if (!redemption) return;
  redemption.data.refundDecisions ||= {};
  if (redemption.data.refundDecisions[order.id]) return;
  redemption.data.refundDecisions[order.id] = { clientCaused, reason, at, actorId };
  const voucher = store.vouchers.find(v => v.id === redemption.voucherId);
  voucherEvent(store, voucher, clientCaused ? 'client_fault' : 'no_fault', { id, at, actorId, reason, orderId: order.id });
  // One wallet item: restore only once all benefiting groups have a no-fault remedy.
  if (redemption.data.orderIds.every(orderId => redemption.data.refundDecisions[orderId]?.clientCaused === false)
    && !expired(voucher.expiresAt, at) && voucher.status === 'used' && !voucher.data.testerRewardVoided && !voucher.data.referralCancelled) {
    voucher.status = 'available'; redemption.status = 'restored';
    voucherEvent(store, voucher, 'restored', { id, at, actorId, reason, amountMinor: -redemption.amountMinor, redemptionId: redemption.id });
  }
}
/** Decided from the payment record only. A waiting receipt may be real money, so it counts as paid until Operations decides it. */
function nothingPaid(store, order) {
  return !Object.values(order.payments || {}).some(p => ['confirmed', 'pending_confirmation'].includes(p?.status))
    && !collectionOnOrder(store, order) && !order.cashProgress?.shopPaidAt && !order.cashProgress?.collectedAt;
}
/** Choosing a refund after a shop or GRIDGO failure closes the order as the client, but the client did not cause it. */
function clientEndedOrder(order) {
  const recovery = order.shopRecovery;
  return order.cancelledBy === order.clientId
    && !(recovery?.status === 'refund_requested' && (recovery.fault || recoveryFault(recovery.kind)) !== 'client');
}
/**
 * The one rule for an order that ends, or moves to another shop, before anything was paid: its
 * voucher returns until its original expiry, unless the client ended the order. Cash at pickup uses
 * the voucher when it is chosen, so a used voucher returns the same way as a reserved one. Once
 * money is confirmed, or a refund is open, the refund workflow decides instead.
 */
export function returnUnpaidVoucher(store, order, { id, at, actorId = null, reason, clientCaused = clientEndedOrder(order) }) {
  if (!clientCaused) releaseVoucherReservations(store, { id, at }, r => r.data?.orderIds?.includes(order.id));
  if (nothingPaid(store, order)) restoreVoucherForRefund(store, order, { id, at, actorId, clientCaused, reason });
}
/**
 * Whether this order's voucher can go with it to another shop: the same checks that let it
 * return (restoreVoucherForRefund), and a campaign that still lets it be used.
 */
export function voucherCanMove(store, order, at) {
  const voucher = store.vouchers?.find(v => v.id === order.voucher?.id);
  return Boolean(voucher && ['available', 'used'].includes(voucher.status) && !expired(voucher.expiresAt, at)
    && !voucher.data?.testerRewardVoided && !voucher.data?.referralCancelled && campaignFor(store, voucher)?.status === 'active');
}
/**
 * The store as the next shop's checkout will see it: this order's voucher is back with the
 * client, so a quote shows the price the client will really pay after the move.
 */
export function storeWithMovedVoucher(store, order, at) {
  if (!voucherCanMove(store, order, at)) return store;
  const held = r => r.voucherId === order.voucher.id && r.data?.orderIds?.includes(order.id);
  return { ...store, vouchers: store.vouchers.map(v => v.id === order.voucher.id ? { ...v, status: 'available' } : v),
    voucherReservations: (store.voucherReservations || []).filter(r => !held(r)) };
}
export function sweepVouchers(store, { id, at }) {
  let changed = releaseVoucherReservations(store, { id, at }, r => !liveVoucherHold(r, at));
  // Already on an order: there is nothing left for the client to use before it expires.
  const ordered = new Set(store.voucherReservations.filter(r => r.status === 'reserved' && holdsOrder(r)).map(r => r.voucherId));
  for (const voucher of store.vouchers) {
    if (voucher.status !== 'available' || expired(voucher.expiresAt, at) || ordered.has(voucher.id)) continue;
    const remaining = Date.parse(voucher.expiresAt) - Date.parse(at);
    for (const hours of [48, 24]) {
      const key = `reminded${hours}At`;
      if (remaining <= hours * 3600000 && remaining > (hours - 24) * 3600000 && !voucher.data[key]
        && Date.parse(voucher.issuedAt) < Date.parse(voucher.expiresAt) - hours * 3600000) {
        voucher.data[key] = at; notice(store, voucher, `expiry_${hours}h`, { id, at }); changed = true;
      }
    }
  }
  return sweepPromotions(store, { id, at }) || changed;
}
/** Read-only: whether sweepVouchers has work now. Idle wallets must not take the domain lock. */
export async function voucherSweepDue(database, at) {
  const due = await database.query(`SELECT 1 FROM vouchers v CROSS JOIN promotion_settings p
    WHERE p.id='launch' AND v.promotion_kind='friend_pass' AND v.status='available'
      AND v.expires_at > $1 AND v.data->>'upgradedAt' IS NULL
      AND NOT EXISTS (SELECT 1 FROM voucher_reservations r WHERE r.voucher_id = v.id AND ${PLACED_HOLD_SQL})
      AND (p.settings->'friendPass'->>'upgradeAt')::timestamptz <= $1
      AND (p.settings->'founding'->>'endsAt')::timestamptz > $1
    UNION ALL
    SELECT 1 FROM voucher_reservations r
    WHERE r.status = 'reserved' AND r.expires_at <= $1 AND NOT (${PLACED_HOLD_SQL})
    UNION ALL
    SELECT 1 FROM vouchers v
    WHERE v.status = 'available' AND v.expires_at > $1
      AND NOT EXISTS (SELECT 1 FROM voucher_reservations r WHERE r.voucher_id = v.id AND ${PLACED_HOLD_SQL})
      AND ((v.expires_at <= $1::timestamptz + interval '48 hours'
        AND v.expires_at > $1::timestamptz + interval '24 hours'
        AND v.issued_at < v.expires_at - interval '48 hours' AND v.data->>'reminded48At' IS NULL)
      OR (v.expires_at <= $1::timestamptz + interval '24 hours'
        AND v.issued_at < v.expires_at - interval '24 hours' AND v.data->>'reminded24At' IS NULL))
    LIMIT 1`, [at]);
  return due.rowCount > 0;
}
export function addVoucherCode(store, clientId, code, { id, at }) {
  initVouchers(store);
  let attempt = store.voucherCodeAttempts.find(a => a.id === clientId);
  if (attempt?.lockedUntil && !expired(attempt.lockedUntil, at)) return { status: 429, body: { error: 'voucher_code_locked', retryAt: attempt.lockedUntil } };
  if (!attempt) { attempt = { id: clientId, windowAt: at, failures: 0, lockedUntil: null }; store.voucherCodeAttempts.push(attempt); }
  if (Date.parse(at) - Date.parse(attempt.windowAt) >= 3600000) Object.assign(attempt, { windowAt: at, failures: 0, lockedUntil: null });
  const normalized = normalizeVoucherCode(code);
  const ownReward = store.vouchers.find(v => v.clientId === clientId && ['survey', ...TESTER_CAMPAIGN_PURPOSES].includes(campaignFor(store, v)?.purpose) && campaignFor(store, v)?.code === normalized);
  if (ownReward) return { status: 200, body: { voucher: publicVoucher(store, ownReward, at), issued: false }, mutated: true };
  const campaign = store.voucherCampaigns.find(c => c.code === normalized && c.status === 'active' && c.mode === 'shared' && (!c.endsAt || !expired(c.endsAt, at)));
  if (!campaign) {
    attempt.failures++;
    if (attempt.failures >= 5) attempt.lockedUntil = new Date(Date.parse(at) + 15 * 60000).toISOString();
    return { status: attempt.failures >= 5 ? 429 : 400, body: { error: attempt.failures >= 5 ? 'voucher_code_locked' : 'voucher_code_invalid', ...(attempt.lockedUntil ? { retryAt: attempt.lockedUntil } : {}) }, mutated: true };
  }
  const result = issueVoucher(store, campaign, clientId, { id, at, actorId: clientId });
  return { status: 200, body: { voucher: publicVoucher(store, result.voucher, at), issued: result.issued }, mutated: true };
}
export function publicVoucher(store, voucher, at) {
  const reservation = store.voucherReservations.find(r => r.voucherId === voucher.id && liveVoucherHold(r, at));
  const status = voucher.status === 'available' && expired(voucher.expiresAt, at) ? 'expired' : voucher.status;
  const campaign = campaignFor(store, voucher);
  return { id: voucher.id, campaignId: voucher.campaignId, name: campaignDisplayName(campaign),
    ...(voucher.promotionKind ? { promotionKind: voucher.promotionKind, coversOrderTotal: true, upgradedAt: voucher.data.upgradedAt ?? null } : {}),
    ...(voucher.data?.expressDeliveryReward ? {kind:'delivery_reward'} : {valueMinor:voucher.valueMinor}), status, issuedAt: voucher.issuedAt, expiresAt: voucher.expiresAt,
    secondsRemaining: Math.max(0, Math.ceil((Date.parse(voucher.expiresAt) - Date.parse(at)) / 1000)),
    redeemable: status === 'available' && !reservation && campaign?.status === 'active',
    reservation: reservation ? { id: reservation.id, cartId: reservation.cartId, expiresAt: reservation.expiresAt,
      ...(holdsOrder(reservation) ? { orderPlaced: true } : {}) } : null,
    ...(['survey', ...TESTER_CAMPAIGN_PURPOSES].includes(campaign?.purpose) ? { code: campaign.code } : {}),
    fundedBy: 'GRIDGO', transferable: false, cashValue: false };
}
/**
 * The forfeit below, for an order whose hold had already ended by time (placed under the old rule).
 * Only a client-caused recovery ends an unpaid order at the client's cost: an Express cancel before
 * paying and a staff member cancelling their own order also carry the client's id, and return it.
 * A hold released because a sibling order was cancelled earlier was given back, so it stays free.
 */
function forfeitReleasedVoucher(store, order, { id, at, cancelledOrderIds }) {
  if (!clientEndedOrder(order) || order.shopRecovery?.status !== 'refund_requested') return;
  const hold = (store.voucherReservations || []).find(r => r.status === 'released' && r.voucherId === order.voucher.id && r.data?.orderIds?.includes(order.id));
  const voucher = hold && store.vouchers.find(v => v.id === hold.voucherId);
  if (!voucher || voucher.status !== 'available' || expired(voucher.expiresAt, at)
    || store.voucherReservations.some(r => r.voucherId === voucher.id && liveVoucherHold(r, at))) return;
  const orders = hold.data.orderIds.map(orderId => store.orders.find(o => o.id === orderId));
  if (!orders.every(o => o && nothingPaid(store, o) && (o.state !== 'cancelled' || cancelledOrderIds.has(o.id)))) return;
  voucher.status = 'used';
  voucherEvent(store, voucher, 'client_fault', { id, at, reason: 'Client cancelled before payment confirmation', orderIds: hold.data.orderIds });
}
export const generatedVoucherCode = () => crypto.randomBytes(8).toString('hex').toUpperCase();

/**
 * Unpaid cancellation releases the reservation; a client-caused cancellation forfeits it.
 * `cancelledOrderIds` are the orders cancelled in this save. Only those have a used voucher
 * decided here: orders closed before this rule are left as they are (past-vouchers.sql lists them).
 */
export function cancelVoucherReservations(store, { id, at, cancelledOrderIds = new Set() }) {
  for (const orderId of cancelledOrderIds) {
    const order = store.orders.find(o => o.id === orderId);
    if (order?.state === 'cancelled' && order.voucher) returnUnpaidVoucher(store, order, { id, at, actorId: order.cancelledBy ?? null, reason: order.cancellationReason });
    if (order?.state === 'cancelled' && order.voucher) forfeitReleasedVoucher(store, order, { id, at, cancelledOrderIds });
  }
  for (const reservation of store.voucherReservations || []) {
    if (reservation.status !== 'reserved' || !reservation.data.orderIds?.length) continue;
    const orders = reservation.data.orderIds.map(orderId => store.orders.find(o => o.id === orderId));
    const cancelled = orders.filter(order => order?.state === 'cancelled');
    if (!cancelled.length) continue;
    const voucher = store.vouchers.find(v => v.id === reservation.voucherId);
    if (cancelled.some(clientEndedOrder)) {
      voucher.status = 'used';
      voucherEvent(store, voucher, 'client_fault', { id, at, reason: 'Client cancelled before payment confirmation', orderIds: reservation.data.orderIds });
    }
    releaseVoucherReservations(store, { id, at }, r => r.id === reservation.id);
  }
}
