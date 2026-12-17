// Admin big order queue index (gridgo-api#562). Partial index over orders
// marked as big orders (`data ? 'bigOrder'`), built concurrently so live order
// writes keep flowing. Purely additive; rewrites no rows.
const INDEX = 'orders_big_order_idx';

export async function up(pgm) {
  pgm.noTransaction();
  const invalid = await pgm.db.select(`SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = '${INDEX}' AND n.nspname = current_schema() AND NOT i.indisvalid`);
  if (invalid.length) pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX};`);
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON orders ((data->'bigOrder'->>'status'), created_at DESC, id DESC)
    WHERE data ? 'bigOrder';`);
  pgm.sql(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = '${INDEX}' AND n.nspname = current_schema() AND i.indisvalid AND i.indisready) THEN
      RAISE EXCEPTION '${INDEX} is not valid; drop it and rerun the migration';
    END IF;
  END $$;`);
}

export async function down() { throw new Error('Forward migrations only'); }
