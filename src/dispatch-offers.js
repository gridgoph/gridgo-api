import { availableDispatch, riderOfferVisible } from './dispatch-policy.js';
import { approvedRole, riderCanReceiveOrder, riderDispatchLevel, starterOrderEligible, queueInvalidate, queueOrderInvalidate } from './notifications.js';
import { hasStartedRiding, riderCase, starterJobCount, STARTER_JOB_LIMIT } from './rider-starter.js';
import { notifyAdmins } from './domain-events.js';
import { sameReviewData } from './review-data.js';
import { cashCovered, cashAmounts, cashAmountKey } from './cash-policy.js';

export const DEFAULT_OFFER_TIMEOUT_SECONDS = 30;
export const offerTimeoutSeconds = settings => settings?.riderOfferTimeoutSeconds ?? DEFAULT_OFFER_TIMEOUT_SECONDS;
/**
 * Wait after a rider's 1st, 2nd and 3rd-or-later unanswered (expired) offer for
 * one order before that order is offered to them again. A decline is final.
 */
export const REOFFER_BACKOFF_SECONDS = [30, 120, 600];
/**
 * Unanswered offers after which the scheduler stops re-offering one order to a
 * rider on its own. Past it, only that rider's own app asking for offers (going
 * online, back on the map after a delivery) brings the order back.
 */
export const SWEEP_REOFFER_LIMIT = 3;
const stableId = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** When an expired rider may be offered this order again, or null (declined, or never expired). */
export function reofferWindow(order, riderId) {
  let expiries = 0, last = null;
  for (const attempt of order?.dispatchOfferAttempts || []) {
    if (attempt.riderId !== riderId) continue;
    if (attempt.status === 'declined') return null;
    if (attempt.status !== 'expired') continue;
    expiries += 1;
    if (!last || attempt.respondedAt > last) last = attempt.respondedAt;
  }
  if (!expiries || !last) return null;
  const wait = REOFFER_BACKOFF_SECONDS[Math.min(expiries, REOFFER_BACKOFF_SECONDS.length) - 1];
  return { expiries, notBefore: new Date(Date.parse(last) + wait * 1000).toISOString() };
}
const fail = code => { throw Object.assign(new Error(code), { code, status: 409 }); };

function finish(store, order, status, ctx) {
  const offer = order.dispatchOffer;
  if (offer?.status !== 'offered') return;
  order.dispatchOffer = { ...offer, status, respondedAt: ctx.at };
  (order.dispatchOfferAttempts ||= []).push(structuredClone(order.dispatchOffer));
  ctx.audit(store, { action: `dispatch_offer.${status}`, entityType: 'order', entityId: order.id,
    orderId: order.id, detail: { offerId: offer.id, riderId: offer.riderId } });
  notifyAdmins(store, `dispatch_offer_${status}`, `Rider offer ${status}`, order, `${offer.id}:${status}`, { createId: ctx.id, at: ctx.at });
  queueInvalidate(store, { resource: 'dispatch', id: order.id, userIds: [offer.riderId] });
}

/**
 * Run only on the complete graph under the domain transaction lock.
 * `ctx.presentRiderIds` names riders whose own app is asking for offers in this
 * request; they lift the scheduler's re-offer limit, never the back-off.
 */
export function reconcileDispatchOffers(store, ctx) {
  let changed = false;
  const levels = new Map();
  const users = new Map((store.users || []).map(user => [user.id, user]));
  for (const member of store.userRoleMemberships || []) {
    if (member.role !== 'rider' || !users.has(member.userId)) continue;
    const level = riderDispatchLevel(store, member.userId, ctx.at);
    if (level) levels.set(member.userId, level);
  }
  const riders = [...levels.keys()].map(id => users.get(id));
  const started = new Set((store.approvalCases || []).filter(row => row.kind === 'rider' && hasStartedRiding(row)).map(row => row.userId));
  const canOffer = (order, rider) => sameReviewData(order, rider) && cashCovered(store, order, rider.id)
    && (levels.get(rider.id) === 'approved' || starterOrderEligible(store, order));
  // Close obsolete reservations before allocating, so a hold/assignment releases its slot immediately.
  for (const order of store.orders || []) {
    if (order.dispatchOffer?.status !== 'offered') continue;
    const recipient = riders.find(r => r.id === order.dispatchOffer.riderId && canOffer(order, r)
      && (!order.cash || order.cashProgress?.redelivery?.paidAt || cashAmountKey(order.dispatchOffer.cashAmounts)===cashAmountKey(cashAmounts(order))));
    const status = order.riderId ? (order.riderId === order.dispatchOffer.riderId ? 'accepted' : 'withdrawn')
      : !availableDispatch(order, store, ctx.at) || !recipient ? 'withdrawn'
      : Date.parse(order.dispatchOffer.expiresAt) <= Date.parse(ctx.at) ? 'expired' : null;
    if (status) { finish(store, order, status, ctx); changed = true; }
  }
  const busy = new Set(store.orders.filter(o => o.dispatchOffer?.status === 'offered').map(o => o.dispatchOffer.riderId));
  const orders = [...store.orders].sort((a, b) => stableId(a.readyAt || a.createdAt || '', b.readyAt || b.createdAt || '') || stableId(a.id, b.id));
  for (const order of orders) {
    if (!availableDispatch(order, store, ctx.at) || order.dispatchOffer?.status==='offered') continue;
    const attempted = new Set((order.dispatchOfferAttempts || []).filter(a => ['declined', 'expired'].includes(a.status)).map(a => a.riderId));
    // An expired offer is not a decline: the rider may never have seen it (app
    // closed). After the back-off they may be offered the order again; the
    // scheduler does so a bounded number of times, the rider's own app asking
    // for offers lifts that bound. A decline is never retried.
    const windows = new Map(riders.filter(r => attempted.has(r.id)).map(r => [r.id, reofferWindow(order, r.id)]).filter(([, w]) => w));
    const retryable = id => { const w = windows.get(id);
      return Boolean(w && w.notBefore <= ctx.at && (w.expiries <= SWEEP_REOFFER_LIMIT || ctx.presentRiderIds?.has(id))); };
    const remaining = riders.filter(r => (!attempted.has(r.id) || retryable(r.id)) && canOffer(order, r));
    // Starter intake, a returned slot or full approval can make a rider newly
    // eligible; a re-offer window opening does too.
    // Pending re-offers, kept on an exhausted order for the scheduler's and the
    // rider's cheap due probes. A rider who can no longer be offered it drops out.
    const pending = [...windows].filter(([riderId]) => riders.some(r => r.id === riderId && canOffer(order, r)));
    const retry = {};
    if (pending.length) retry.retryRiders = Object.fromEntries(pending.map(([riderId, w]) => [riderId, w.notBefore]));
    const sweepAt = pending.filter(([, w]) => w.expiries <= SWEEP_REOFFER_LIMIT).map(([, w]) => w.notBefore).sort()[0];
    if (sweepAt) retry.retryAt = sweepAt;
    // Refresh stale probe fields only: a due time that cannot be acted on would
    // otherwise wake the one-second sweep forever.
    const refreshRetry = () => {
      const current = order.dispatchOffer;
      const riderKey = value => JSON.stringify(Object.entries(value || {}).sort());
      if (current.retryAt === retry.retryAt && riderKey(current.retryRiders) === riderKey(retry.retryRiders)) return false;
      const { retryAt, retryRiders, ...rest } = current;
      order.dispatchOffer = { ...rest, ...retry };
      queueOrderInvalidate(store, order, ['dispatch']);
      return true;
    };
    if (!order.cash && order.dispatchOffer?.status === 'exhausted'
      && !remaining.some(rider => started.has(rider.id) || retryable(rider.id))) { changed = refreshRetry() || changed; continue; }
    // Riders not yet tried on this order go before a re-offer.
    const next = remaining.filter(r => !busy.has(r.id)).sort((a, b) => (attempted.has(a.id) - attempted.has(b.id))
      || stableId(a.lastDispatchOfferAt || '', b.lastDispatchOfferAt || '') || stableId(a.id, b.id))[0];
    const exhaustedNoticeAt = order.dispatchOffer?.exhaustedNoticeAt;
    if (!next) {
      const status = remaining.length ? 'waiting' : 'exhausted';
      if (order.dispatchOffer?.status === status) { if (status === 'exhausted') changed = refreshRetry() || changed; continue; }
      order.dispatchOffer = { status, at: ctx.at, ...(exhaustedNoticeAt ? { exhaustedNoticeAt } : {}), ...(status === 'exhausted' ? retry : {}) };
      if (status === 'exhausted') {
        // Operations hears once per order, not after every unanswered re-offer.
        if (!exhaustedNoticeAt) {
          order.dispatchOffer.exhaustedNoticeAt = ctx.at;
          notifyAdmins(store, 'dispatch_offer_exhausted', 'No rider accepted this delivery', order, `dispatch-exhausted:${order.id}:${ctx.at}`, { createId: ctx.id, at: ctx.at });
        }
        ctx.audit(store, { action: 'dispatch_offer.exhausted', entityType: 'order', entityId: order.id, orderId: order.id,
          ...(order.dispatchOffer.retryAt ? { detail: { retryAt: order.dispatchOffer.retryAt } } : {}) });
      }
      queueOrderInvalidate(store, order, ['dispatch', 'orders']);
      changed = true;
      continue;
    }
    const timeoutSeconds = offerTimeoutSeconds(store.settings);
    const offer = { id: ctx.id('offer'), status: 'offered', riderId: next.id, offeredAt: ctx.at,
      timeoutSeconds, expiresAt: new Date(Date.parse(ctx.at) + timeoutSeconds * 1000).toISOString(),
      ...(windows.has(next.id) ? { reoffer: true } : {}), ...(exhaustedNoticeAt ? { exhaustedNoticeAt } : {}),
      ...(order.cash?{cashAmounts:cashAmounts(order)}:{}) };
    order.dispatchOffer = offer;
    next.lastDispatchOfferAt = ctx.at;
    busy.add(next.id);
    store.notifications.push({ id: ctx.id('ntf'), userId: next.id, appRole: 'rider', type: 'dispatch_available',
      orderId: order.id, offerId: offer.id, title: 'Delivery offer', body: 'Open GRIDGO to review your delivery offer.', at: ctx.at, read: false });
    notifyAdmins(store, 'dispatch_offer_created', 'Delivery offered to a rider', order, offer.id, { createId: ctx.id, at: ctx.at });
    ctx.audit(store, { action: 'dispatch_offer.created', entityType: 'order', entityId: order.id, orderId: order.id, detail: offer });
    queueInvalidate(store, { resource: 'dispatch', id: order.id, userIds: [next.id] });
    changed = true;
  }
  return changed;
}

export function requireDispatchOffer(store, order, riderId, offerId, at) {
  if (!order || !availableDispatch(order, store, at) || !riderOfferVisible(order, riderId, at)
    || !sameReviewData(order, store.users.find(user => user.id === riderId))
    || !riderCanReceiveOrder(store, riderId, order, at)) fail('not_offerable');
  // Released rider builds can accept their current reservation without knowing its ID.
  if (offerId != null && offerId !== order.dispatchOffer.id) fail('dispatch_offer_stale');
}
export function declineDispatchOffer(store, order, riderId, offerId, ctx) {
  if (!offerId) fail('dispatch_offer_id_required');
  const previous = (order?.dispatchOfferAttempts || []).find(a => a.id === offerId && a.riderId === riderId && a.status === 'declined');
  if (previous) return false;
  requireDispatchOffer(store, order, riderId, offerId, ctx.at);
  finish(store, order, 'declined', ctx);
  reconcileDispatchOffers(store, ctx);
  return true;
}

export function recordStarterAcceptance(store, order, riderId, { at, id, audit }) {
  if (approvedRole(store, riderId, 'rider')) return;
  const approvalCase = riderCase(store, riderId);
  const starter = approvalCase.riderReview.starter;
  const attempts = (order.starterRiderAcceptances ||= {});
  (attempts[riderId] ||= []).push({ acceptedAt: at, offerId: order.dispatchOffer.id });
  const jobsUsed = starterJobCount(store, riderId);
  audit(store, { action: 'rider.starter_job_accepted', entityType: 'order', entityId: order.id, orderId: order.id,
    detail: { riderId, jobsUsed } });
  queueInvalidate(store, { resource: 'identity', userIds: [riderId] });
  queueInvalidate(store, { resource: 'approvals', id: approvalCase.id });

  const reminders = (starter.reminders ||= {});
  if (![3, 4].includes(jobsUsed) || reminders[jobsUsed]) return;
  reminders[jobsUsed] = at;
  (store.notifications ||= []).push({ id: id('ntf'), userId: riderId, appRole: 'rider',
    type: 'rider_starter_documents_reminder', approvalCaseId: approvalCase.id,
    title: 'Unlock more delivery orders',
    body: `${STARTER_JOB_LIMIT - jobsUsed} Starter orders left. Upload your OR/CR, motorcycle photo and resume to unlock more orders.`,
    at, read: false });
  notifyAdmins(store, 'rider_starter_documents_reminder', 'Starter rider document reminder queued', order,
    `starter-documents:${riderId}:${jobsUsed}`, { createId: id, at });
}
