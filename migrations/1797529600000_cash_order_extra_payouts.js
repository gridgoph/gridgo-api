/**
 * An extra the client paid online may be paid to a shop that took the order
 * itself in cash. That base share is never released, so it cannot be the gate:
 * the job must have reached the client instead. Every other order keeps the
 * final-stage rule. The cash test mirrors shopPaidInCash at this version.
 */
export async function up(pgm) {
  pgm.sql(`
    CREATE FUNCTION order_shop_paid_in_cash(target text) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT COALESCE((SELECT COALESCE(jsonb_typeof(o.data->'cash')='object',false) OR COALESCE(
        (SELECT p.data->>'confirmationSource'='counter_cash' FROM order_payments p WHERE p.order_id=o.id AND p.code='initial'
          AND p.status='confirmed' AND p.data->>'confirmationSource'<>''),
        o.data->>'paymentMethod' IS DISTINCT FROM 'qr_manual' AND (COALESCE(o.data->>'paymentMethod'='counter_cash',false)
          OR COALESCE(o.data#>'{clientPayment,methods}' @> '["counter_cash"]',false)
          OR COALESCE(o.data#>>'{expressOrder,paymentRelease,method}'='cash_at_pickup',false)))
        FROM orders o WHERE o.id=target),false);
    $$;

    DO $patch$ DECLARE definition text; stage_rule text; cash_rule text;
    BEGIN
      stage_rule:='OR NOT EXISTS (SELECT 1 FROM payout_milestones p JOIN orders o ON o.id=p.order_id WHERE p.order_id=change.order_id
            AND p.code=CASE WHEN o.payout_plan_version=4 THEN ''delivered'' WHEN o.payout_plan_version=2 THEN ''issue_window'' ELSE ''retention'' END AND p.status=''released'')';
      cash_rule:=stage_rule||'
            AND NOT (order_shop_paid_in_cash(change.order_id) AND EXISTS (SELECT 1 FROM orders o WHERE o.id=change.order_id
              AND o.state IN (''delivered'',''issue_window_open'',''completed'',''payout_released'')))';
      SELECT pg_get_functiondef('check_order_change_money()'::regprocedure) INTO definition;
      IF position(stage_rule IN definition)=0 THEN RAISE EXCEPTION 'supplement payout rule changed; review the cash order exception'; END IF;
      EXECUTE replace(definition,stage_rule,cash_rule);
    END $patch$;
  `);
}

export async function down() { throw new Error('Forward-only migration'); }
