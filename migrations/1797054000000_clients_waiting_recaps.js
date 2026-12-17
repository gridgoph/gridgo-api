// A live look may be refreshed with another job or location, even across
// midnight. Keep its closed matches by Manila day until the event is purged.
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE express_demand_events
      ADD COLUMN closed_matches jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(closed_matches) = 'object');

    CREATE TABLE express_demand_recap_runs (
      missed_day date PRIMARY KEY,
      processed_at timestamptz NOT NULL
    );
  `);
}

export async function down() { throw new Error('Forward migrations only'); }
