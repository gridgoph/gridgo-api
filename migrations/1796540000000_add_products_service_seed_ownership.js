/**
 * Seed ownership for Add products services. `seeded_version` is the row
 * version the seed last wrote; a staff save writes a new version and clears
 * it, so a catalogue revision can tell a seed-owned row from one staff ever
 * saved without inferring it from content. Nullable and additive: rows the
 * first seed wrote stay null and are proven by their initial version and the
 * absence of a staff-save audit entry instead.
 */
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE add_products_services
      ADD COLUMN seeded_version integer CHECK (seeded_version IS NULL OR seeded_version > 0);
  `);
}
export async function down() {
  throw new Error("Forward only: seed ownership of Add products services must be retained.");
}
