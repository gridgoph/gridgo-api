// Clients waiting (api#583, piece S5): one row per client while they look for
// Express printing, so a closed shop's waiting clients can be counted beyond
// its daily alert budget. The row holds the job facts and the point the client
// searched from; never a name, file or contact detail. It is not part of the
// domain store graph: POST /express/demand writes it under its own lock and the
// alert job reads it by time window. Rows are purged 48 hours after they end.
export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE express_demand_events (
      id text PRIMARY KEY,
      client_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      review_data boolean NOT NULL DEFAULT false,
      product_type text NOT NULL CHECK (product_type IN ('documents','plans')),
      fulfillment_mode text NOT NULL CHECK (fulfillment_mode IN ('pickup','delivery')),
      facts jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
      lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
      lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
      created_at timestamptz NOT NULL,
      last_seen_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      evaluated_at timestamptz,
      matched_shop_ids text[] NOT NULL DEFAULT '{}',
      -- Rounded distance per matched shop, fixed when matched: a shop that moves
      -- its point cannot re-measure the client from somewhere else.
      matched_distances jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(matched_distances) = 'object'),
      CHECK (last_seen_at >= created_at AND expires_at > last_seen_at)
    );
    -- The read and the alert job select the live window by expiry.
    CREATE INDEX express_demand_events_expires_idx ON express_demand_events (expires_at);
    -- One client's live row, found on every repeat look.
    CREATE INDEX express_demand_events_client_idx ON express_demand_events (client_id, expires_at DESC);
    -- Rows the alert job has not looked at yet.
    CREATE INDEX express_demand_events_pending_idx ON express_demand_events (created_at) WHERE evaluated_at IS NULL;
  `);
}

export async function down() { throw new Error('Forward migrations only'); }
