/**
 * Shop Home (/me/shop-status) counts the Express offers made to one shop,
 * including offers on orders that later moved to another shop. Index that
 * lookup so the read does not scan every order. Built concurrently: no write
 * lock on orders while it builds.
 */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_shop_acceptance_supplier_idx
    ON orders ((data #>> '{shopAcceptance,supplierId}')) WHERE data ? 'shopAcceptance';`);
}
export async function down() { throw new Error('Forward migrations only'); }
