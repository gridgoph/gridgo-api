export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
    CREATE TABLE preview_market_prices (
      review_data boolean PRIMARY KEY,
      enabled boolean NOT NULL DEFAULT true,
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      rates jsonb NOT NULL CHECK (jsonb_typeof(rates) = 'object')
    );
    INSERT INTO preview_market_prices(review_data, rates)
      SELECT audience, '{"a4":{"bw":500,"light":1000,"full":1000},"a3":{"bw":2000,"light":4500,"full":4500}}'::jsonb
      FROM (VALUES(false),(true)) audiences(audience);

    CREATE TABLE preview_market_shops (
      shop_id text PRIMARY KEY REFERENCES supplier_profiles(user_id) ON DELETE CASCADE,
      existing boolean NOT NULL DEFAULT false,
      checked_at timestamptz,
      reminded_at timestamptz
    );
    INSERT INTO preview_market_shops(shop_id, existing)
      SELECT p.user_id, true FROM supplier_profiles p
      JOIN approval_cases a ON a.user_id=p.user_id AND a.kind='supplier' AND a.status='approved';
  `);
}

export function down() {
  throw new Error('Forward-only migration');
}
