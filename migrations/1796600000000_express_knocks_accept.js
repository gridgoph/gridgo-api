// Knock S3/S4 (api#583): record the accept-first Express order created when a
// shop answers "Yes, I'll take it" and snapshot the per-line Express pricing
// that produced `list_price_minor`, so the created order always matches the
// list price shown on the knock screen even if the shop later edits its prices.
// Purely additive nullable columns: instant metadata-only change, no rewrite.
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE express_knocks
      ADD COLUMN order_id text,
      ADD COLUMN pricing_snapshot jsonb CHECK (pricing_snapshot IS NULL OR jsonb_typeof(pricing_snapshot) = 'array');
  `);
}

export async function down() { throw new Error('Forward migrations only'); }
