export const shorthands = undefined;

export function up(pgm) {
  // No inferred equipment, price copies or rewrites of existing profiles.
  pgm.sql(`ALTER TABLE supplier_profiles ADD COLUMN paper_preferences jsonb
    CHECK (paper_preferences IS NULL OR jsonb_typeof(paper_preferences) = 'object')`);
}

export function down() {
  throw new Error('Forward-only migration');
}
