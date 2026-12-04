export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE order_change_requests ADD CONSTRAINT order_change_signed_express_fee_check
      CHECK (fee_minor >= 0 OR (data ? 'expressReplacement' AND total_minor > 0));
    ALTER TABLE order_change_requests DROP CONSTRAINT order_change_requests_fee_minor_check;
    ALTER TABLE order_change_payments DROP CONSTRAINT order_change_payments_fee_minor_check;

    CREATE OR REPLACE FUNCTION check_order_change_money() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE target text; change order_change_requests%ROWTYPE; payment order_change_payments%ROWTYPE; payout order_change_payouts%ROWTYPE;
    DECLARE principal numeric; fee numeric; terms jsonb;
    BEGIN
      IF TG_TABLE_NAME='order_change_requests' THEN target:=NEW.id; ELSE target:=NEW.change_id; END IF;
      SELECT * INTO change FROM order_change_requests WHERE id=target;
      SELECT * INTO payment FROM order_change_payments WHERE change_id=target;
      SELECT * INTO payout FROM order_change_payouts WHERE change_id=target;
      principal := (change.data->>'originalPrincipalMinor')::numeric + change.extra_principal_minor;
      fee := gridgo_service_fee(principal, change.data->'feeSchedule');
      terms := change.data->'expressReplacement';
      IF terms IS NULL THEN
        fee := fee - gridgo_service_fee((change.data->>'originalPrincipalMinor')::numeric, change.data->'feeSchedule');
      ELSE
        IF change.total_minor <= 0 OR change.extra_principal_minor <= 0
          OR NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=change.order_id AND o.data->>'orderType'='express'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.data#>'{expressOrder,fileReplacements}') r
              WHERE r->>'id'=terms->>'id' AND r->'payment'->>'changeId'=change.id)) THEN
          RAISE EXCEPTION 'Express supplement requires matching replacement' USING ERRCODE='23514'; END IF;
        fee := fee - LEAST(fee, round(principal * (terms->>'organizationDiscountRateBps')::numeric / 10000))
          - (terms->>'memberPerkMinor')::numeric - (terms->>'originalServiceFeeMinor')::numeric;
      END IF;
      IF change.fee_minor IS DISTINCT FROM fee THEN
        RAISE EXCEPTION 'change fee must match frozen incremental schedule' USING ERRCODE='23514'; END IF;
      IF change.line_item_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM order_line_items WHERE id=change.line_item_id AND order_id=change.order_id) THEN
        RAISE EXCEPTION 'change line belongs to another order' USING ERRCODE='23514'; END IF;
      IF payment.id IS NOT NULL OR (change.status='applied' AND change.total_minor>0) THEN
        IF payment.id IS NULL OR change.status<>'applied' OR payment.order_id<>change.order_id OR payment.amount_minor<>change.total_minor
          OR payment.principal_minor<>change.extra_principal_minor OR payment.fee_minor<>change.fee_minor
          OR payment.proof_file_id IS DISTINCT FROM change.data->'payment'->>'proofFileId'
          OR payment.reference IS DISTINCT FROM change.data->'payment'->>'reference' THEN
          RAISE EXCEPTION 'applied priced change requires matching collection' USING ERRCODE='23514'; END IF;
      END IF;
      IF payout.id IS NOT NULL THEN
        IF payment.id IS NULL OR payout.order_id<>change.order_id OR payout.supplier_id<>change.supplier_id OR payout.amount_minor<>payment.principal_minor
          OR NOT EXISTS (SELECT 1 FROM payout_milestones p JOIN orders o ON o.id=p.order_id WHERE p.order_id=change.order_id
            AND p.code=CASE WHEN o.payout_plan_version=4 THEN 'delivered' WHEN o.payout_plan_version=2 THEN 'issue_window' ELSE 'retention' END AND p.status='released')
          OR EXISTS (SELECT 1 FROM refund_settlements WHERE order_id=change.order_id AND disposition NOT IN ('delivery_adjustment','price_adjustment')) THEN
          RAISE EXCEPTION 'supplement requires collected funds and final payout stage' USING ERRCODE='23514'; END IF;
      END IF;
      RETURN NULL;
    END; $$;
  `);
}

export async function down() {
  throw new Error('Express supplemental collections are durable; use a forward migration.');
}
