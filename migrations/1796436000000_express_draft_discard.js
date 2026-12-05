export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE client_carts
      DROP CONSTRAINT client_carts_state_check,
      DROP CONSTRAINT client_carts_check2,
      ADD CONSTRAINT client_carts_checkout_state_check CHECK (
        (state = 'draft' AND checked_out_order_id IS NULL AND checked_out_at IS NULL)
        OR (state = 'discarded' AND order_type IS NOT DISTINCT FROM 'express'
            AND checked_out_order_id IS NULL AND checked_out_at IS NULL)
        OR (state = 'checked_out' AND checked_out_order_id IS NOT NULL AND checked_out_at IS NOT NULL)
      );
  `);
}

export async function down() { throw new Error('Forward-only migration'); }
