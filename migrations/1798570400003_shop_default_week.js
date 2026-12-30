export function up(pgm) {
  pgm.sql('ALTER TABLE supplier_profiles ADD COLUMN week_from_default boolean NOT NULL DEFAULT false');
}

export function down(pgm) {
  pgm.sql('ALTER TABLE supplier_profiles DROP COLUMN week_from_default');
}
