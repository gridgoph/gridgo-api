/** Profile edits that keep the shop calendar do not affect production durations. */
export async function up(pgm) {
  pgm.sql(`
    SELECT pg_advisory_xact_lock(hashtext('gridgo-domain-mutation'));
    DROP TRIGGER supplier_profiles_production_normalization ON supplier_profiles;
    CREATE TRIGGER supplier_profiles_production_normalization
      AFTER INSERT OR DELETE ON supplier_profiles
      FOR EACH ROW EXECUTE FUNCTION mark_production_normalization_pending();
    CREATE TRIGGER supplier_profiles_truncate_production_normalization
      AFTER TRUNCATE ON supplier_profiles
      FOR EACH STATEMENT EXECUTE FUNCTION mark_production_normalization_pending();
    CREATE TRIGGER supplier_profiles_schedule_production_normalization
      AFTER UPDATE ON supplier_profiles
      FOR EACH ROW WHEN (
        OLD.user_id IS DISTINCT FROM NEW.user_id OR OLD.schedule IS DISTINCT FROM NEW.schedule
      ) EXECUTE FUNCTION mark_production_normalization_pending();
  `);
}

export async function down() { throw new Error('Forward migrations only'); }
