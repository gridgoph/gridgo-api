/**
 * Express Plans gain the 36x42 sheet that Davao shops call A0 (CEO answer Q6,
 * gridgo-supplier#347, Add products S3). An Add products Plans table writes
 * its A0 box to both `a0` and `36x42`.
 *
 * Widens only the paper-size check of supplier_catalog_express_prices. No row
 * is written or changed: no listing gains a 36x42 price until its shop saves
 * a table. The rest of the check (documents papers and tiers, plan types and
 * inks, whole pesos) is unchanged.
 */
export async function up(pgm) {
  pgm.sql(`
    DO $$
    DECLARE name text;
    BEGIN
      FOR name IN
        SELECT con.conname FROM pg_constraint con
        WHERE con.conrelid = 'supplier_catalog_express_prices'::regclass AND con.contype = 'c'
          AND pg_get_constraintdef(con.oid) LIKE '%plan_type%'
      LOOP
        EXECUTE format('ALTER TABLE supplier_catalog_express_prices DROP CONSTRAINT %I', name);
      END LOOP;
    END $$;
    ALTER TABLE supplier_catalog_express_prices ADD CONSTRAINT supplier_catalog_express_prices_paper_check
      CHECK ((plan_type='' AND paper_size IN ('a4','short','long','a3') AND tier_code IN ('bw','light','full'))
        OR (plan_type='whiteprint' AND paper_size IN ('20x30','24x36','30x40','a2','a1','a0','36x42') AND tier_code IN ('bw','colour'))
        OR (plan_type IN ('blue_ink','blue_paper') AND paper_size IN ('20x30','24x36','30x40','a2','a1','a0','36x42') AND tier_code='blue'));
  `);
}
export async function down() {
  throw new Error("Forward only: 36x42 Express prices are reviewed shop prices.");
}
