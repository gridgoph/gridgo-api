/** Checkout preflight counts recent Home Express acceptances across reassignment. */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_express_events_checkout_idx
    ON orders USING gin ((data #> '{expressOrder,events}') jsonb_path_ops)
    WHERE data #> '{expressOrder,events}' IS NOT NULL;`);
}

export async function down() { throw new Error('Forward migrations only'); }
