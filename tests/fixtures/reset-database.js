/** Test-owner DDL only. Runtime SQL cannot purge the permanent audit ledger. */
export async function resetDatabase(database, sql) {
  if (!process.env.DATABASE_URL || !new URL(process.env.DATABASE_URL).pathname.includes('test')) throw new Error('Test database required');
  // Promotion configuration is independent of users and operational settings.
  if (/\bplatform_settings\b/.test(sql) && !/\bpromotion_settings\b/.test(sql)) sql = sql.replace(/TRUNCATE\s+/i, 'TRUNCATE promotion_settings, ');
  // A full domain reset also owns independent configuration tables. They have
  // no user FK, so CASCADE alone leaves the previous desk fixture behind.
  if (/\busers\b/.test(sql) && /\bplatform_settings\b/.test(sql)) {
    for (const table of ['rider_commission_periods', 'rider_payout_runs', 'shop_leaderboard_months', 'supplier_signups', 'staff_roles', 'season_windows', 'tester_program_settings', 'express_demand_recap_runs']) {
      if (!new RegExp(`\\b${table}\\b`).test(sql)) sql = sql.replace(/TRUNCATE\s+/i, `TRUNCATE ${table}, `);
    }
    // The seeded catalogue has no user FK either, and its codes would clash with a fixture's.
    if (!/\btaxonomy_categories\b/.test(sql)) sql = sql.replace(/TRUNCATE\s+/i, 'TRUNCATE taxonomy_categories, ');
  }
  if (/\busers\b/.test(sql) && !/\baudit_log\b/.test(sql)) sql = sql.replace(/TRUNCATE\s+/i, 'TRUNCATE audit_log, ');
  // Add products services have no foreign key to the taxonomy (an older binary
  // must be able to delete taxonomy rows), so CASCADE no longer clears them.
  if ((/\b(taxonomy_subcategories|taxonomy_categories|product_templates)\b/.test(sql) || (/\busers\b/.test(sql) && /\bplatform_settings\b/.test(sql)))
      && !/\badd_products_services\b/.test(sql)) sql = sql.replace(/TRUNCATE\s+/i, 'TRUNCATE add_products_services, ');
  const clearSigns = /\busers\b/.test(sql) && /\bplatform_settings\b/.test(sql);
  await database.transaction(async () => {
    if (clearSigns) {
      await database.query('ALTER TABLE shop_codes DISABLE TRIGGER shop_code_no_truncate');
      await database.query('TRUNCATE shop_code_first_visits, shop_code_daily_scans, shop_codes');
      await database.query('ALTER TABLE shop_codes ENABLE ALWAYS TRIGGER shop_code_no_truncate');
      // A full test reset must reproduce the same seeded registry in both
      // save-path runs. This independent sequence has no owning column, so
      // TRUNCATE ... RESTART IDENTITY does not reset it.
      await database.query('ALTER SEQUENCE shop_code_number RESTART WITH 0');
    }
    for (const table of ['cash_journals','cash_entries','cash_accounts','cash_requests','cash_reservations','cash_incidents','cash_incident_resolutions']) await database.query(`ALTER TABLE ${table} DISABLE TRIGGER cash_no_truncate`);
    await database.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_truncate');
    await database.query('ALTER TABLE rider_commission_periods DISABLE TRIGGER rider_commission_period_no_truncate');
    await database.query('ALTER TABLE acknowledgement_receipts DISABLE TRIGGER acknowledgement_receipts_no_truncate');
    await database.query(sql);
    for (const table of ['cash_journals','cash_entries','cash_accounts','cash_requests','cash_reservations','cash_incidents','cash_incident_resolutions']) await database.query(`ALTER TABLE ${table} ENABLE ALWAYS TRIGGER cash_no_truncate`);
    await database.query('ALTER TABLE acknowledgement_receipts ENABLE ALWAYS TRIGGER acknowledgement_receipts_no_truncate');
    await database.query('ALTER TABLE audit_log ENABLE ALWAYS TRIGGER audit_log_no_truncate');
    await database.query('ALTER TABLE rider_commission_periods ENABLE ALWAYS TRIGGER rider_commission_period_no_truncate');
  });
}
