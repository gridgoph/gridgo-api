/** Partial indexes for the exhausted-order re-offer probes in src/dispatch-probes.js. Additive only. */
export async function up(pgm) {
  pgm.noTransaction();
  const exhausted = `state = 'ready_for_dispatch' AND rider_id IS NULL AND data#>>'{dispatchOffer,status}' = 'exhausted'`;
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_dispatch_retry_at ON orders ((data#>>'{dispatchOffer,retryAt}'))
    WHERE ${exhausted} AND data#>>'{dispatchOffer,retryAt}' IS NOT NULL;`);
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_dispatch_retry_riders ON orders USING gin ((data->'dispatchOffer'->'retryRiders'))
    WHERE ${exhausted};`);
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_dispatch_retry_held ON orders (id)
    WHERE ${exhausted} AND data->'dispatchOffer' ? 'retryHeld';`);
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_dispatch_exhausted_legacy ON orders (id)
    WHERE ${exhausted} AND NOT data->'dispatchOffer' ? 'exhaustedNoticeAt';`);
}

export async function down() { throw new Error('Forward migrations only'); }
