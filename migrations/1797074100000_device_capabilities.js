export async function up(pgm) {
  pgm.sql(`
    CREATE FUNCTION valid_device_capabilities(tokens text[]) RETURNS boolean
    LANGUAGE sql IMMUTABLE STRICT AS $$
      SELECT cardinality(tokens) <= 16 AND coalesce(array_ndims(tokens), 1) = 1
        AND NOT EXISTS (
          SELECT FROM unnest(tokens) AS t(token)
          WHERE token IS NULL OR token COLLATE "C" !~ '^[a-z][a-z0-9_]{0,39}$'
        )
    $$;
    ALTER TABLE device_tokens ADD COLUMN capabilities text[] NOT NULL DEFAULT '{}'
      CHECK (valid_device_capabilities(capabilities));
  `);
}

export async function down() { throw new Error('Forward migrations only'); }
