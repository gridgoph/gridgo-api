export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE refund_events ADD CONSTRAINT refund_event_system_replacement_check
      CHECK (actor_id IS NOT NULL OR (kind='requested' AND data ? 'replacementId'));
    ALTER TABLE refund_events ALTER COLUMN actor_id DROP NOT NULL;
  `);
}

export async function down() {
  throw new Error('System-requested refund events are durable; use a forward migration.');
}
