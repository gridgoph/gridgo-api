export const up = pgm => pgm.sql(`
  CREATE TABLE order_flow_requests (
    id text PRIMARY KEY,
    client_id text NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
    supplier_id text REFERENCES users(id) ON UPDATE CASCADE,
    version integer NOT NULL CHECK (version > 0),
    status text NOT NULL CHECK (status IN ('waiting','discussing','agreed','expired','declined','ordered')),
    offer_minor bigint CHECK (offer_minor BETWEEN 1 AND 9007199254740991),
    unit_minor bigint CHECK (unit_minor BETWEEN 1 AND 9007199254740991),
    order_id text UNIQUE REFERENCES orders(id) DEFERRABLE INITIALLY DEFERRED,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    data jsonb NOT NULL,
    CHECK ((status = 'ordered') = (order_id IS NOT NULL))
  );
  CREATE INDEX order_flow_client_idx ON order_flow_requests (client_id, updated_at DESC);
  CREATE INDEX order_flow_shop_idx ON order_flow_requests (supplier_id, updated_at DESC);
  DO $migration$ DECLARE prior text; BEGIN
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT prior FROM pg_constraint
      WHERE conrelid = 'file_references'::regclass AND conname = 'file_references_reference_type_check';
    ALTER TABLE file_references DROP CONSTRAINT file_references_reference_type_check;
    EXECUTE format('ALTER TABLE file_references ADD CONSTRAINT file_references_reference_type_check CHECK ((%s) OR reference_type = %L)', prior, 'order_flow_request');
  END $migration$;
`);
export const down = () => { throw new Error('Forward-only order flow migration'); };
