/**
 * Same day on an Add products Plans table (gridgo-supplier#347, server part 4;
 * CEO answer of 6 December 2026: "ready before the shop closes today").
 *
 * A listing saved with Same day keeps today's two-hour production time in its
 * turnaround columns, so an older binary reads it exactly as before. This flag
 * says that the promise is the shop's closing time today instead: Express
 * offers the listing only when the two-hour finish fits before closing.
 *
 * Additive and nullable: no row is written. An older binary does not list the
 * column in its upsert, so its saves leave the value as it is.
 */
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE supplier_catalog_items
      ADD COLUMN ready_by_close boolean CHECK (ready_by_close IS NULL OR ready_by_close);
  `);
}
export async function down() {
  throw new Error("Forward only: a listing's Same day promise is part of its saved ready time.");
}
