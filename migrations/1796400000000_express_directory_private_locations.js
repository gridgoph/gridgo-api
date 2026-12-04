/** Fast existence checks when a public map location coincides with a private pickup. */
export async function up(pgm) {
  pgm.noTransaction();
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_private_home_pins_idx ON orders USING gin
    ((COALESCE(data->'homePrinterHistory','[]'::jsonb) || COALESCE(data->'homePrinter','[]'::jsonb)) jsonb_path_ops)
    WHERE data ?| ARRAY['homePrinter','homePrinterHistory'];`);
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_pickup_pin_supplier_idx
    ON orders (pickup_lat,pickup_lng,supplier_id);`);
}

export async function down() { throw new Error('Forward migrations only'); }
