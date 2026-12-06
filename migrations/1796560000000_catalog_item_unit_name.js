/**
 * The noun a listing's price is per (gridgo-supplier#347, Add products S2):
 * page, sheet, pc, pack, box, set, shirt, dozen, or a shop's own word of up to
 * 20 characters. Arithmetic still comes from pricing_unit and package_qty; this
 * is only what every price box and the client say. Null means a listing saved
 * before this column, which keeps today's derived wording.
 *
 * Additive and nullable: no row is written. An older binary does not list the
 * column in its upsert, so its saves leave the value as it is.
 */
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE supplier_catalog_items
      ADD COLUMN unit_name text CHECK (unit_name IS NULL OR char_length(unit_name) BETWEEN 1 AND 20);
  `);
}
export async function down() {
  throw new Error("Forward only: a listing's unit name is part of its reviewed price.");
}
