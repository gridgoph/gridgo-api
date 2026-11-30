/** Group timer candidates and cross-group cooldowns, including inactive members. */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql("CREATE INDEX CONCURRENTLY IF NOT EXISTS express_group_members_pending_sweep_idx ON express_group_members (group_id) WHERE jsonb_array_length(COALESCE(data->'pushPending','[]'))>0;");
  pgm.sql('CREATE INDEX CONCURRENTLY IF NOT EXISTS express_group_members_user_sweep_idx ON express_group_members (user_id, group_id);');
  pgm.sql("CREATE INDEX CONCURRENTLY IF NOT EXISTS express_groups_order_sweep_idx ON express_groups ((data->>'orderId'), id) WHERE data->>'orderId' IS NOT NULL;");
  pgm.sql('CREATE INDEX CONCURRENTLY IF NOT EXISTS group_sweep_change_payments_order_idx ON order_change_payments (order_id);');
  pgm.sql('CREATE INDEX CONCURRENTLY IF NOT EXISTS group_sweep_refund_requests_order_idx ON refund_requests (order_id);');
}
export async function down() { throw new Error('Forward migrations only'); }
