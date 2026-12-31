// The live catalogue and its seeded values stay untouched.
export const up = pgm => pgm.sql(`
  CREATE TABLE preview_big_order_limits (
    service_id text PRIMARY KEY REFERENCES add_products_services(id),
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
    version integer NOT NULL CHECK (version > 1)
  )
`);

export const down = () => { throw new Error('Forward-only big order policy migration'); };
