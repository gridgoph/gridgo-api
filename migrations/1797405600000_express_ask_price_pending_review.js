export function up(pgm) {
  pgm.sql(`
    -- Extend only the no-card transition from awaiting_prices. The separate
    -- discussing/price_sent branch and its later price-lowering guard stay intact.
    DO $$
    DECLARE definition text; updated text;
    BEGIN
      SELECT pg_get_functiondef('guard_express_price_discussion()'::regprocedure) INTO definition;
      updated := replace(definition,
        $old$IF current_status IN ('timed_out','declined','cancelled')$old$,
        $new$IF current_status IN ('timed_out','declined','pending_review','cancelled')$new$);
      IF updated = definition THEN RAISE EXCEPTION 'Ask price review transition patch did not apply'; END IF;
      EXECUTE updated;
    END $$;
  `);
}

export async function down() { throw new Error('Forward-only migration'); }
