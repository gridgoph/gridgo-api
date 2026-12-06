import { activeOrderSql } from './order-removal.js';

/*
  Cheap due probes for exhausted orders that may be offered again
  (docs/RIDER_MAP_HOME_API.md#offer-pool-and-rotation). Each is a separate
  query so it keeps its own partial index (migration 1796540000000); none of
  them is ORed into the indexed expiry probe. With nothing due they read no
  order rows outside their index.
*/
const EXHAUSTED = `state = 'ready_for_dispatch' AND rider_id IS NULL AND data#>>'{dispatchOffer,status}' = 'exhausted'`;

/** $1 now: the scheduler's own re-offer is due. */
export const DISPATCH_RETRY_DUE_SQL = `SELECT 1 FROM orders WHERE ${EXHAUSTED}
  AND data#>>'{dispatchOffer,retryAt}' <= $1 AND ${activeOrderSql('orders.id')} LIMIT 1`;

/** A re-offer parked by a hold or closed hours: the lifecycle tick checks whether it can run again. */
export const DISPATCH_RETRY_HELD_SQL = `SELECT 1 FROM orders WHERE ${EXHAUSTED}
  AND data->'dispatchOffer' ? 'retryHeld' AND ${activeOrderSql('orders.id')} LIMIT 1`;

/** $1 now, $2 rider: that rider's own re-offer is due on their offer read. */
export const RIDER_REOFFER_DUE_SQL = `SELECT 1 FROM orders WHERE ${EXHAUSTED}
  AND data->'dispatchOffer'->'retryRiders' ? $2::text
  AND data->'dispatchOffer'->'retryRiders'->>$2::text <= $1 AND ${activeOrderSql('orders.id')} LIMIT 1`;

/** An exhausted order written before re-offers existed; converted on first reconcile. */
export const LEGACY_EXHAUSTED_SQL = `SELECT 1 FROM orders WHERE ${EXHAUSTED}
  AND NOT data->'dispatchOffer' ? 'exhaustedNoticeAt' AND ${activeOrderSql('orders.id')} LIMIT 1`;
