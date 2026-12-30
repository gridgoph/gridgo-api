// Counts belong to the audience that visited the sign. A later change of
// review status must not move past activity into the live shop's numbers.
export function up(pgm) {
  pgm.sql(`
    ALTER TABLE shop_code_daily_scans ADD COLUMN review_data boolean;
    UPDATE shop_code_daily_scans d SET review_data=u.review_data
      FROM shop_codes c JOIN users u ON u.id=c.shop_id WHERE d.code=c.code;
    ALTER TABLE shop_code_daily_scans ALTER COLUMN review_data SET NOT NULL,
      DROP CONSTRAINT shop_code_daily_scans_pkey,
      ADD PRIMARY KEY (code,review_data,day);

    ALTER TABLE shop_code_first_visits ADD COLUMN review_data boolean;
    UPDATE shop_code_first_visits v SET review_data=u.review_data
      FROM users u WHERE v.client_id=u.id;
    ALTER TABLE shop_code_first_visits ALTER COLUMN review_data SET NOT NULL;
    CREATE INDEX shop_code_arrivals_idx ON shop_code_first_visits(shop_id,review_data);
  `);
}

export function down() {
  throw new Error('Merging live and review sign counts would lose their history.');
}
