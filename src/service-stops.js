// A staff stop of a shop (`supplier_service_stops`, one row per shop). The shop
// owns its line rows and may delete, resubmit, withdraw or move them, so only
// this record proves that staff stopped it. Any staff suspension of one of its
// lines sets the stop; staff making one of its lines live again or reinstating
// it clears the stop. Ask price uses it shop-level: product, category and
// listings play no part. Contract: docs/EXPRESS_API.md#ask-price-b5d1c667-eff9504f.

const held = (store, supplierId) => (store.supplierServiceStops || []).find(row => row.supplierId === supplierId && !row.clearedAt);

/**
 * Whether staff have stopped the shop: an uncleared stop record, or any of its
 * lines suspended right now (which also covers a suspension an older server
 * wrote without a record during a rollout).
 */
export function shopStopped(store, supplierId) {
  return Boolean(held(store, supplierId))
    || (store.supplierServices || []).some(row => row.supplierId === supplierId && row.state === 'suspended');
}

/**
 * Record a stop in the same transaction as a staff suspension. Call at every
 * staff path that suspends a line. A stop that still holds keeps its first
 * time, actor and reason; after staff cleared it, a new stop starts fresh.
 */
export function recordServiceStop(store, service, { at, actorId = null, reason = null }) {
  if (held(store, service.supplierId)) return;
  const stops = store.supplierServiceStops ||= [];
  const stop = { supplierId: service.supplierId, supplierServiceId: service.id, stoppedAt: at, stoppedBy: actorId, reason,
    clearedAt: null, clearedBy: null };
  const index = stops.findIndex(row => row.supplierId === service.supplierId);
  if (index < 0) stops.push(stop); else stops[index] = stop;
}

/**
 * Before a shop route takes a suspended line out of suspension (resubmit,
 * withdraw, delete or move), make sure the stop is on record. This captures a
 * suspension that an older server wrote without a record during a rollout.
 */
export function keepStopBeforeShopChange(store, service, at) {
  if (service.state !== 'suspended') return;
  recordServiceStop(store, service, { at: service.suspendedAt || at, actorId: service.suspendedBy ?? null, reason: service.suspendReason ?? null });
}

/** Lift the shop's stop. Call only where staff make a line live or reinstate it. */
export function clearServiceStop(store, service, { at, actorId = null }) {
  const stop = held(store, service.supplierId);
  if (stop) Object.assign(stop, { clearedAt: at, clearedBy: actorId });
}
