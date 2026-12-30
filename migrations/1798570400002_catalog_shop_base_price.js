export function up(pgm) {
  pgm.sql('ALTER TABLE supplier_catalog_items ADD COLUMN shop_base_price_set boolean NOT NULL DEFAULT false');
}

export function down(pgm) {
  pgm.sql('ALTER TABLE supplier_catalog_items DROP COLUMN shop_base_price_set');
}
