export function up(pgm) {
  pgm.sql(`
    CREATE TABLE shop_setup_reminders (
      shop_id text PRIMARY KEY REFERENCES supplier_profiles(user_id) ON UPDATE CASCADE ON DELETE CASCADE,
      snoozed_until timestamptz NOT NULL
    );
  `);
}

export function down(pgm) {
  pgm.sql('DROP TABLE shop_setup_reminders');
}
