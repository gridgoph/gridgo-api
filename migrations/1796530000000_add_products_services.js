/**
 * Add products services (gridgo-supplier#347) get their own reference table.
 * No released binary reads it, so a rollback to an older image never sees a
 * v2 service in its template picker or save routes, and nothing a v1 template
 * row contains can turn it into one. Additive only; no row is rewritten.
 *
 * No foreign key to the taxonomy, on purpose: an older binary does not know
 * this table, so its taxonomy delete must never be refused by a reference it
 * cannot see. The current binary refuses such a delete itself (409
 * catalog_entry_in_use), and the read path hides a service whose subcategory
 * or category is gone or inactive.
 */
export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE add_products_services (
      id text PRIMARY KEY,
      subcategory_code text NOT NULL,
      active boolean NOT NULL DEFAULT true,
      version integer NOT NULL CHECK (version > 0),
      data jsonb NOT NULL
    );
    CREATE INDEX add_products_services_subcategory ON add_products_services(subcategory_code);
  `);
}
export async function down() {
  throw new Error("Forward only: Add products services and team edits must be retained.");
}
