/** Applied-change payout projections are scoped to their order. */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql('CREATE INDEX CONCURRENTLY IF NOT EXISTS order_change_payouts_order_read_idx ON order_change_payouts (order_id);');
}
export async function down() { throw new Error('Forward migrations only'); }
