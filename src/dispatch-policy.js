import { deliveryPinPaymentPending } from './delivery-pin-policy.js';
import { operatingHours } from './operating-hours.js';
import { isOpenAt, addOpeningMilliseconds, defaultShopSchedule } from './availability.js';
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

/**
 * The earliest moment hours alone may let this order dispatch again, or null
 * when something other than shop or platform hours blocks it (a hold, a state
 * change) or no opening is found. It is a wake time: the scheduler re-checks
 * the whole order then, so an early answer costs one check, never an offer.
 */
export function dispatchHoursReopenAt(order, store, at) {
  if (!order || order.state !== 'ready_for_dispatch' || order.riderId || isContainedPickup(order)
    || (order.orderType === 'express' && order.fulfillmentMode === 'pickup') || dispatchWorkHeld(store, order)) return null;
  const platform = order.operatingClock || order.orderType === 'express' ? operatingHours(store.settings).schedule : null;
  const night = order.orderType === 'express' && order.expressOrder?.nightWindow;
  const shop = night ? order.shopClock?.schedule || defaultShopSchedule() : order.shopClock?.schedule;
  let t = at;
  try {
    for (let step = 0; step < 32; step++) {
      let next = platform ? addOpeningMilliseconds(platform, t, 0) : t;
      if (!shopDispatchOpen(order, next)) {
        const candidates = [addOpeningMilliseconds(shop, next, 0)];
        if (night && night.startsAt > next) candidates.push(new Date(Date.parse(night.startsAt)).toISOString());
        next = candidates.sort()[0];
      }
      if (availableDispatch(order, store, next)) return next;
      t = next === t ? new Date(Date.parse(t) + 60_000).toISOString() : next;
    }
  } catch { /* an invalid or never-open calendar: no wake time */ }
  return null;
}
