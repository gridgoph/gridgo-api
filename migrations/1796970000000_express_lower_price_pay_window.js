/**
 * A lower price in the unpaid accept-first Express Pay window restarts the client's Pay window
 * (issue 570, decided 11 December 2026), so the client has the full five minutes to pay the new
 * amount. The lowering check admitted no `payBy` change in that stage; it now admits exactly one:
 * `payBy` becomes the change time plus five minutes, recorded on the history row as `payBy` with
 * the deadline it replaced as `previousPayBy`. A lowering that leaves `payBy` alone (the earlier
 * server build) stays valid, so rolling the server back needs no database change.
 * Function-only change: no table, row or setting is rewritten.
 */
export async function up(pgm) {
  pgm.sql(`
    DO $$ DECLARE definition text; updated text; BEGIN
      SELECT pg_get_functiondef('express_price_lowered(orders,orders)'::regprocedure) INTO definition;
      updated := replace(definition,
        $old$ELSE ARRAY['shopExtras','paymentOptions','priceChanges'] END;$old$,
        $new$ELSE ARRAY['shopExtras','paymentOptions','priceChanges','payBy'] END;
      -- In the Pay window the deadline either stays, or restarts from this change with the full window.
      IF NOT accepting AND (new_order.data#>'{expressOrder,payBy}' IS DISTINCT FROM old_order.data#>'{expressOrder,payBy}'
          OR entry ? 'payBy' OR entry ? 'previousPayBy')
        AND (jsonb_typeof(new_order.data#>'{expressOrder,payBy}') IS DISTINCT FROM 'string'
          OR (new_order.data#>>'{expressOrder,payBy}')::timestamptz IS DISTINCT FROM (entry->>'at')::timestamptz + interval '5 minutes'
          OR entry->'payBy' IS DISTINCT FROM new_order.data#>'{expressOrder,payBy}'
          OR entry->'previousPayBy' IS DISTINCT FROM old_order.data#>'{expressOrder,payBy}') THEN RETURN false; END IF;$new$);
      IF updated = definition THEN RAISE EXCEPTION 'pay window restart patch did not apply'; END IF;
      EXECUTE updated;
    END $$;
  `);
}

export async function down() { throw new Error('Forward-only migration'); }
