// Knock (api#583, piece S2): a client with an Express draft asks one shop that
// is closed by its weekly hours to take the job. One row per knock. It holds
// the client for the per-client limits, never for the shop: no route returns a
// client's identity, point, file or address to anyone but that client. The job
// snapshot is product, size, colour, quantity and fulfilment only; the list
// price is the shop's own price for the job; the distance is rounded.
// A new, empty table: additive, no rewrite of an existing table. Its two foreign
// keys take a brief SHARE ROW EXCLUSIVE lock on users while they are created
// (no scan: the new table is empty), as earlier migrations that reference users.
export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE express_knocks (
      id text PRIMARY KEY,
      client_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      supplier_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      -- The Express draft (client_carts.id) the job came from. Not a foreign
      -- key: a checked-out or discarded draft keeps its knock history.
      cart_id text NOT NULL,
      facts jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
      list_price_minor bigint NOT NULL CHECK (list_price_minor BETWEEN 0 AND 9007199254740991),
      distance_meters integer NOT NULL CHECK (distance_meters >= 0),
      status text NOT NULL CHECK (status IN ('waiting','accepted','declined','expired','withdrawn')),
      created_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      answered_at timestamptz,
      answered_by text,
      closed_at timestamptz,
      CHECK (expires_at > created_at),
      CHECK ((status = 'waiting') = (closed_at IS NULL)),
      CHECK ((status IN ('accepted','declined')) = (answered_at IS NOT NULL))
    );
    -- The client's limits: today's count and the last knock on one shop.
    CREATE INDEX express_knocks_client_idx ON express_knocks (client_id, created_at DESC);
    -- The expiry sweep reads only waiting knocks by their end.
    CREATE INDEX express_knocks_waiting_idx ON express_knocks (expires_at) WHERE status = 'waiting';
    -- The shop's knocks (shop side, a later piece).
    CREATE INDEX express_knocks_supplier_idx ON express_knocks (supplier_id, status, created_at DESC);
    -- One waiting knock per client and shop, whatever the race.
    CREATE UNIQUE INDEX express_knocks_one_waiting_idx ON express_knocks (client_id, supplier_id) WHERE status = 'waiting';
  `);
}

export async function down() { throw new Error('Forward migrations only'); }
