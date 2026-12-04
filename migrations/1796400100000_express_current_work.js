/** Printer calendars start at current work, even when most orders are terminal. */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_express_current_work_idx ON orders (id)
    WHERE state NOT IN ('picked_up','out_for_delivery','delivered','issue_window_open','completed','cancelled','payout_released');`);
}

export async function down() { throw new Error('Forward migrations only'); }
