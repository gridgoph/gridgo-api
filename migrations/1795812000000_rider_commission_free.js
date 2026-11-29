export const up = pgm => pgm.sql(`
  CREATE TABLE rider_commission_periods (
    person_key text PRIMARY KEY CHECK (person_key ~ '^[0-9a-f]{64}$'),
    first_completed_at timestamptz NOT NULL,
    start_date date NOT NULL,
    end_at timestamptz NOT NULL,
    reminder_queued_at timestamptz,
    CHECK (start_date = (first_completed_at AT TIME ZONE 'Asia/Manila')::date),
    CHECK (end_at = ((start_date + 8)::timestamp AT TIME ZONE 'Asia/Manila') - interval '1 millisecond')
  );
  CREATE INDEX rider_commission_reminder_due ON rider_commission_periods(end_at) WHERE reminder_queued_at IS NULL;

  -- Recover the original date only. Historical fares and payouts stay untouched.
  INSERT INTO rider_commission_periods(person_key,first_completed_at,start_date,end_at)
  SELECT encode(sha256(convert_to(u.clerk_user_id,'UTF8')),'hex'), min(c.at),
    (min(c.at) AT TIME ZONE 'Asia/Manila')::date,
    (((min(c.at) AT TIME ZONE 'Asia/Manila')::date + 8)::timestamp AT TIME ZONE 'Asia/Manila') - interval '1 millisecond'
  FROM orders o
  CROSS JOIN LATERAL (SELECT COALESCE(o.data#>>'{deliveryEvidence,riderId}',o.rider_id) AS rider_id,
    COALESCE((o.data#>>'{deliveryEvidence,recordedAt}')::timestamptz,
      (SELECT (e->>'at')::timestamptz FROM jsonb_array_elements(COALESCE(o.data->'timeline','[]')) e
       WHERE e->>'state'='delivered' ORDER BY (e->>'at')::timestamptz LIMIT 1),
      o.issue_window_opened_at) AS at) c
  JOIN users u ON u.id=c.rider_id
  WHERE (o.fulfillment_mode='delivery' OR (o.fulfillment_mode='pickup'
    AND COALESCE(o.data->>'orderType','')<>'express' AND o.payment_plan NOT IN ('pickup_full_online','pickup_downpayment_store')))
    AND c.at IS NOT NULL AND u.clerk_user_id IS NOT NULL
    AND (o.data#>>'{cashProgress,noShowApprovedAt}' IS NULL OR o.data#>>'{deliveryEvidence,recordedAt}' IS NOT NULL)
    AND NOT u.review_data AND NOT o.review_data
  GROUP BY u.clerk_user_id;

  CREATE FUNCTION protect_rider_commission_period() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'rider commission period is permanent' USING ERRCODE='23514'; END IF;
    IF NEW.person_key IS DISTINCT FROM OLD.person_key OR NEW.first_completed_at IS DISTINCT FROM OLD.first_completed_at
      OR NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.end_at IS DISTINCT FROM OLD.end_at
      OR OLD.reminder_queued_at IS NOT NULL AND NEW.reminder_queued_at IS DISTINCT FROM OLD.reminder_queued_at THEN
      RAISE EXCEPTION 'rider commission period is immutable' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER rider_commission_period_immutable BEFORE UPDATE OR DELETE ON rider_commission_periods
    FOR EACH ROW EXECUTE FUNCTION protect_rider_commission_period();
  CREATE TRIGGER rider_commission_period_no_truncate BEFORE TRUNCATE ON rider_commission_periods
    FOR EACH STATEMENT EXECUTE FUNCTION protect_rider_commission_period();

  CREATE OR REPLACE FUNCTION protect_order_delivery_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE benefit jsonb := NEW.data->'riderCommissionFree'; permitted boolean := false;
    leg_benefit jsonb := NEW.data#>'{cashProgress,redelivery,riderCommissionFree}';
  BEGIN
    IF OLD.data->'riderCommissionFree' IS NOT NULL AND benefit IS DISTINCT FROM OLD.data->'riderCommissionFree' THEN
      RAISE EXCEPTION 'completed rider benefit is immutable' USING ERRCODE='23514'; END IF;
    IF OLD.data#>'{cashProgress,redelivery,riderCommissionFree}' IS NOT NULL
      AND leg_benefit IS DISTINCT FROM OLD.data#>'{cashProgress,redelivery,riderCommissionFree}' THEN
      RAISE EXCEPTION 'completed redelivery benefit is immutable' USING ERRCODE='23514'; END IF;
    IF leg_benefit IS NOT NULL AND OLD.data#>'{cashProgress,redelivery,riderCommissionFree}' IS NULL THEN
      IF NOT EXISTS(SELECT 1 FROM rider_commission_periods p JOIN users u ON u.id=NEW.rider_id
        WHERE p.person_key=encode(sha256(convert_to(u.clerk_user_id,'UTF8')),'hex')
          AND p.start_date=(leg_benefit->>'commissionFreeStartDate')::date
          AND p.end_at=(leg_benefit->>'commissionFreeEndDate')::timestamptz
          AND (leg_benefit->>'completedAt')::timestamptz BETWEEN p.first_completed_at AND p.end_at)
        OR OLD.state NOT IN ('picked_up','out_for_delivery') OR NEW.state NOT IN ('delivered','issue_window_open')
        OR OLD.data#>>'{cashProgress,redelivery,deliveredAt}' IS NOT NULL
        OR NEW.data#>>'{cashProgress,redelivery,deliveredAt}' IS DISTINCT FROM leg_benefit->>'completedAt'
        OR NEW.data#>>'{deliveryEvidence,recordedAt}' IS DISTINCT FROM leg_benefit->>'completedAt'
        OR NEW.data#>>'{cashProgress,redelivery,riderId}' IS DISTINCT FROM NEW.rider_id
        OR (NEW.data#>>'{cashProgress,redelivery,riderCommissionBps}')::integer IS DISTINCT FROM 10000
        OR (leg_benefit->>'previousRateBps')::integer IS DISTINCT FROM (OLD.data#>>'{cashProgress,redelivery,riderCommissionBps}')::integer THEN
        RAISE EXCEPTION 'invalid redelivery completion benefit' USING ERRCODE='23514'; END IF;
    END IF;
    IF benefit IS NOT NULL AND OLD.data->'riderCommissionFree' IS NULL THEN
      SELECT EXISTS(SELECT 1 FROM rider_commission_periods p JOIN users u ON u.id=NEW.rider_id
        WHERE p.person_key=encode(sha256(convert_to(u.clerk_user_id,'UTF8')),'hex')
          AND p.start_date=(benefit->>'commissionFreeStartDate')::date
          AND p.end_at=(benefit->>'commissionFreeEndDate')::timestamptz
          AND (benefit->>'completedAt')::timestamptz BETWEEN p.first_completed_at AND p.end_at) INTO permitted;
      permitted := permitted AND OLD.state IN ('picked_up','out_for_delivery')
        AND NEW.state IN ('awaiting_collection','delivered','issue_window_open')
        AND OLD.rider_id IS NOT DISTINCT FROM NEW.rider_id
        AND OLD.data#>>'{deliveryEvidence,recordedAt}' IS NULL
        AND NEW.data#>>'{deliveryEvidence,riderId}'=NEW.rider_id
        AND NEW.data#>>'{deliveryEvidence,recordedAt}'=benefit->>'completedAt'
        AND (benefit->>'previousRateBps')::integer=OLD.rider_commission_bps
        AND NEW.rider_commission_bps=10000;
      IF permitted IS NOT TRUE THEN RAISE EXCEPTION 'invalid rider completion benefit' USING ERRCODE='23514'; END IF;
    END IF;
    IF OLD.commercial_committed_at IS NOT NULL AND NEW.commercial_committed_at IS NOT NULL
      AND NEW.rider_commission_bps IS DISTINCT FROM OLD.rider_commission_bps AND NOT permitted THEN
      RAISE EXCEPTION 'committed delivery split is immutable' USING ERRCODE='23514', CONSTRAINT='orders_delivery_snapshot_immutable';
    END IF;
    RETURN NEW;
  END $$;

  CREATE OR REPLACE FUNCTION protect_job_delivery_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.delivery_fee_minor IS DISTINCT FROM OLD.delivery_fee_minor OR
      (NEW.rider_commission_bps IS DISTINCT FROM OLD.rider_commission_bps AND NOT (
        NEW.rider_commission_bps=10000 AND EXISTS(SELECT 1 FROM orders o WHERE o.id=NEW.order_id
          AND o.data->'riderCommissionFree' IS NOT NULL AND o.rider_commission_bps=10000
          AND o.data#>>'{riderCommissionFree,completedAt}'=o.data#>>'{deliveryEvidence,recordedAt}'
          AND o.state IN ('awaiting_collection','delivered','issue_window_open')))) THEN
      RAISE EXCEPTION 'job delivery split is immutable' USING ERRCODE='23514', CONSTRAINT='order_jobs_delivery_snapshot_immutable'; END IF;
    RETURN NEW;
  END $$;

  CREATE OR REPLACE FUNCTION cash_snapshot_guard() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE field text;
  BEGIN
    IF OLD.data->'cash' IS NOT NULL AND NEW.data->'cash' IS DISTINCT FROM OLD.data->'cash' THEN
      RAISE EXCEPTION 'cash snapshot is immutable' USING ERRCODE='23514'; END IF;
    FOREACH field IN ARRAY ARRAY['shopPaidAt','shopReceiptFileId','collectedAt','noShowApprovedAt','returnFileId','noShowRiderId','repaymentConfirmedAt'] LOOP
      IF OLD.data->'cashProgress'->field IS NOT NULL AND OLD.data->'cashProgress'->field IS DISTINCT FROM NEW.data->'cashProgress'->field THEN
        RAISE EXCEPTION 'cash custody facts are immutable' USING ERRCODE='23514'; END IF;
    END LOOP;
    IF OLD.data#>>'{cashProgress,redelivery,paidAt}' IS NOT NULL THEN
      FOREACH field IN ARRAY ARRAY['id','pickup','dropoff','feeMinor','riderCommissionBps','riderPayoutMinor','platformDeliveryShareMinor','payment','paidAt'] LOOP
        IF OLD.data->'cashProgress'->'redelivery'->field IS DISTINCT FROM NEW.data->'cashProgress'->'redelivery'->field
          AND NOT (field IN ('riderCommissionBps','riderPayoutMinor','platformDeliveryShareMinor')
            AND OLD.data#>'{cashProgress,redelivery,riderCommissionFree}' IS NULL
            AND NEW.data#>'{cashProgress,redelivery,riderCommissionFree}' IS NOT NULL
            AND OLD.data#>>'{cashProgress,redelivery,deliveredAt}' IS NULL
            AND NEW.data#>>'{cashProgress,redelivery,riderCommissionBps}'='10000'
            AND NEW.data#>>'{cashProgress,redelivery,riderPayoutMinor}'=NEW.data#>>'{cashProgress,redelivery,feeMinor}'
            AND NEW.data#>>'{cashProgress,redelivery,platformDeliveryShareMinor}'='0') THEN
          RAISE EXCEPTION 'paid redelivery terms are immutable' USING ERRCODE='23514'; END IF;
      END LOOP;
    END IF;
    RETURN NEW;
  END $$;

  -- All other cash shape/custody checks remain in force; the rate is configured.
  DO $patch$ DECLARE definition text; updated text; BEGIN
    SELECT pg_get_functiondef('validate_cash_order(text)'::regprocedure) INTO definition;
    updated := replace(definition,'o.rider_commission_bps<>8000','o.rider_commission_bps NOT BETWEEN 0 AND 10000');
    IF updated=definition THEN RAISE EXCEPTION 'cash configured-rate patch failed'; END IF;
    EXECUTE updated;
  END $patch$;
  ALTER TABLE cash_journals DROP CONSTRAINT cash_kind_check;
  ALTER TABLE cash_journals ADD CONSTRAINT cash_kind_check CHECK(kind IN
    ('topup_pending','topup_confirmed','topup_rejected','wallet_reserved','wallet_released','gridgo_share_debited',
    'shop_paid','cash_collected','no_show_returned','no_show_repaid','remedy_paid','shop_recovery_created','voucher_funded',
    'redelivery_paid','redelivery_settled','cash_incident_opened','cash_incident_resolution','commission_free_credit'));
  CREATE UNIQUE INDEX cash_commission_free_once ON cash_journals(order_id) WHERE kind='commission_free_credit';
`);
export const down = () => { throw new Error('Rider commission periods require a forward migration'); };
