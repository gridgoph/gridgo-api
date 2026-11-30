/** Seek active calls without reading retained call history on each second tick. */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql("CREATE INDEX CONCURRENTLY IF NOT EXISTS order_calls_active_sweep_idx ON order_calls (id) WHERE state IN ('ringing','accepted');");
}
export async function down() { throw new Error('Forward migrations only'); }
