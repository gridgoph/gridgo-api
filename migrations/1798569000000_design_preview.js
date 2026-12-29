/** Keep the private roster out of settings, user projections and exports. */
export function up(pgm) {
  pgm.sql(`
    CREATE TABLE design_preview_accounts (
      user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export function down() {
  throw new Error('Use a forward migration to change the design preview roster');
}
