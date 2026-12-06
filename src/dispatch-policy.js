import { deliveryPinPaymentPending } from './delivery-pin-policy.js';
import { operatingHours } from './operating-hours.js';
import { isOpenAt, weeklyWindows, defaultShopSchedule } from './availability.js';
import { shopDispatchOpen } from './shop-dispatch-hours.js';
import { isContainedPickup } from "./operational-model.js";
import { refundHold, refundSettlementFor } from "./refund-policy.js";
import { rescheduleHold } from "./order-reschedule-policy.js";
import { recoveryHeld } from "./shop-recovery.js";

export function dispatchWorkHeld(store, order) {
  return Boolean(order.cashProgress?.incident?.status==='outstanding' || deliveryPinPaymentPending(order) || refundHold(store, order) || refundSettlementFor(store, order)
    || recoveryHeld(order) || rescheduleHold(order));
}

/** The shared pool has no distance, zone, or vehicle restriction. */
export function availableDispatch(order, store, at = new Date().toISOString()) {
  return Boolean(order && !(order.orderType === "express" && order.fulfillmentMode === "pickup") && shopDispatchOpen(order, at) && (!(order.operatingClock || order.orderType === 'express') || isOpenAt(operatingHours(store.settings).schedule, at)) && order.state === "ready_for_dispatch" && !order.riderId
    && !isContainedPickup(order) && !dispatchWorkHeld(store, order));
}

/** Keep aligned with the rider app's ACTIVE_TRIP_STATES. */
export function riderHasActiveDelivery(store, userId) {
  return (store.orders || []).some(order => order.riderId === userId
    && ["rider_assigned", "picked_up", "out_for_delivery"].includes(order.state));
}

/** Exclusive reservation visibility; stale handsets cannot read/accept the next rider's offer. */
export function riderOfferVisible(order, riderId, at = new Date().toISOString()) {
  const offer = order?.dispatchOffer;
  return offer?.status === 'offered' && offer.riderId === riderId
    && Date.parse(offer.expiresAt) > Date.parse(at);
}

/** Days searched for a shared opening, matching `nextShopDispatchAt`. */
export const DISPATCH_REOPEN_HORIZON_DAYS = 366;
/** Re-check after this long when no shared opening is found within the horizon. */
export const DISPATCH_REOPEN_FALLBACK_MS = 24 * 3600_000;

/**
 * When an order blocked only by shop or platform hours may dispatch again:
 * the first shared opening within the horizon, else a re-check 24 hours on.
 * Null only when hours are not what blocks it (a hold, a state change), which
 * the save that changes it handles. A shared opening always starts when one
 * of the two calendars opens, so only those instants are tried, day by day.
 */
export function dispatchHoursReopenAt(order, store, at) {
  if (!order || order.state !== 'ready_for_dispatch' || order.riderId || isContainedPickup(order)
    || (order.orderType === 'express' && order.fulfillmentMode === 'pickup') || dispatchWorkHeld(store, order)) return null;
  const fallback = new Date(Date.parse(at) + DISPATCH_REOPEN_FALLBACK_MS).toISOString();
  const calendars = [];
  if (order.operatingClock || order.orderType === 'express') calendars.push(operatingHours(store.settings).schedule);
  const night = order.orderType === 'express' && order.expressOrder?.nightWindow;
  const shop = night ? order.shopClock?.schedule || defaultShopSchedule() : order.shopClock?.schedule;
  if (shop) calendars.push(shop);
  const candidates = new Set();
  if (night && night.startsAt > at) candidates.add(new Date(Date.parse(night.startsAt)).toISOString());
  const atMs = Date.parse(at);
  for (const calendar of calendars) {
    const offsetMs = (calendar.utcOffsetMinutes ?? 0) * 60_000;
    const firstDay = Math.floor((atMs + offsetMs) / 86400_000) * 86400_000;
    for (let day = 0; day <= DISPATCH_REOPEN_HORIZON_DAYS; day++) {
      const localDay = firstDay + day * 86400_000;
      const minutes = weeklyWindows(calendar, new Date(localDay).getUTCDay()).map(w => w.opensMinute);
      if (calendar.extension?.day === new Date(localDay).toISOString().slice(0, 10)) minutes.push(calendar.extension.opensMinute);
      for (const minute of minutes) {
        const instant = localDay + minute * 60_000 - offsetMs;
        if (instant > atMs) candidates.add(new Date(instant).toISOString());
      }
    }
  }
  try {
    for (const candidate of [...candidates].sort()) if (availableDispatch(order, store, candidate)) return candidate;
  } catch { /* an invalid calendar: fall back to a re-check */ }
  return fallback;
}
