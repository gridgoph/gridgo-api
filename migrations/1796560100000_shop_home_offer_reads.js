// The shop app's Home reads select the orders a shop was offered by
// shopAcceptance.supplierId. Built concurrently so order writes keep flowing.
const INDEX = 'orders_shop_acceptance_supplier_idx';

export async function up(pgm) {
  pgm.noTransaction();
  // An interrupted concurrent build leaves an invalid index of this name, which
  // IF NOT EXISTS would accept. Drop that one first, still without a write lock.
  const invalid = await pgm.db.select(`SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = '${INDEX}' AND n.nspname = current_schema() AND NOT i.indisvalid`);
  if (invalid.length) pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX};`);
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON orders ((data #>> '{shopAcceptance,supplierId}'))
    WHERE data ? 'shopAcceptance';`);
  // Never record this migration as applied without a usable index.
  pgm.sql(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = '${INDEX}' AND n.nspname = current_schema() AND i.indisvalid AND i.indisready) THEN
      RAISE EXCEPTION '${INDEX} is not valid; drop it and rerun the migration';
    END IF;
  END $$;`);
}

export async function down() { throw new Error('Forward migrations only'); }
