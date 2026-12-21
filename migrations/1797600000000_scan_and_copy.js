export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
    CREATE TABLE supplier_scan_copy_services (
      id text PRIMARY KEY,
      supplier_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      supplier_service_id text NOT NULL REFERENCES supplier_services(id) ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT false,
      max_scan_width_mm integer NOT NULL CHECK (max_scan_width_mm >= 100 AND max_scan_width_mm <= 2000),
      scan_fees_minor jsonb NOT NULL DEFAULT '{}'::jsonb,
      version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      UNIQUE (supplier_id, supplier_service_id)
    );

    CREATE INDEX supplier_scan_copy_services_supplier_idx
      ON supplier_scan_copy_services (supplier_id);

    CREATE INDEX supplier_scan_copy_services_enabled_idx
      ON supplier_scan_copy_services (enabled, max_scan_width_mm)
      WHERE enabled;

    CREATE INDEX orders_scan_copy_active_idx
      ON orders ((data->'scanCopy'->>'status'), created_at)
      WHERE data->>'orderType' = 'scan_copy'
        AND state NOT IN ('cancelled', 'completed', 'payout_released');

    CREATE INDEX orders_scan_copy_all_idx
      ON orders (created_at DESC)
      WHERE data->>'orderType' = 'scan_copy';

    ALTER TABLE refund_requests DROP CONSTRAINT IF EXISTS refund_requests_kind_check;
    ALTER TABLE refund_requests ADD CONSTRAINT refund_requests_kind_check
      CHECK (kind IN ('cancellation', 'complaint', 'delivery_pin', 'shop_move', 'scan_copy_correction'));

    ALTER TABLE refund_settlements DROP CONSTRAINT IF EXISTS price_adjustment_components_check;
    ALTER TABLE refund_settlements ADD CONSTRAINT price_adjustment_components_check
      CHECK (
        disposition <> 'price_adjustment'
        OR (
          delivery_minor = 0
          AND platform_delivery_minor = 0
          AND rider_entitlement_minor = 0
          AND fee_minor >= 0
          AND principal_minor >= 0
          AND (principal_minor > 0 OR fee_minor > 0)
        )
      );

    ALTER TABLE refund_events DROP CONSTRAINT IF EXISTS refund_event_system_replacement_check;
    ALTER TABLE refund_events ADD CONSTRAINT refund_event_system_replacement_check
      CHECK (
        actor_id IS NOT NULL
        OR (kind = 'requested' AND (data ? 'replacementId' OR data ? 'scanCopyNoDropOff'))
      );

    CREATE OR REPLACE FUNCTION check_price_adjustment_request() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (NEW.disposition = 'price_adjustment') IS DISTINCT FROM
         EXISTS (SELECT 1 FROM refund_requests WHERE id = NEW.request_id AND order_id = NEW.order_id AND kind IN ('shop_move', 'scan_copy_correction')) THEN
        RAISE EXCEPTION 'price adjustment requires its own shop-move request' USING ERRCODE = '23514';
      END IF;
      RETURN NULL;
    END;
    $$;
  `);
}

export function down() {
  throw new Error('Forward-only migration');
}
