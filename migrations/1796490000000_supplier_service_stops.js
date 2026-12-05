// A staff stop of a supplier service line, kept apart from the line itself.
// The shop can delete, resubmit or recategorize its own line, so the line's
// current row cannot prove that staff stopped it. One row per line and
// category (`id` = `<line>:<category>`, or `<line>:*` when the category is
// unknown): a stop in another category adds a row, and staff making the line
// live clears every row of that line. A null category covers every product.
// No foreign key to supplier_services: the stop must outlive a deleted line.
//
// Locking: the table is created and backfilled first, with plain reads of
// supplier_services, catalogue, audit and approval rows (no lock that blocks
// their writers). The foreign key to users, the only lock that blocks user
// writes, is added last, just before commit, and lock_timeout bounds every
// wait. The backfill is restartable (ON CONFLICT DO NOTHING). Suspensions an
// older API writes during a rollout stay visible as suspended lines, and the
// shop's own routes record their stop before taking a line out of suspension.
export const up = pgm => pgm.sql(`
  SET LOCAL lock_timeout = '5s';
  CREATE TABLE IF NOT EXISTS supplier_service_stops (
    id text PRIMARY KEY,
    supplier_service_id text NOT NULL,
    supplier_id text NOT NULL,
    category_code text,
    subcategory_codes text[] CHECK (subcategory_codes IS NULL OR cardinality(subcategory_codes) > 0),
    stopped_at timestamptz NOT NULL,
    stopped_by text,
    reason text,
    cleared_at timestamptz,
    cleared_by text,
    CHECK (id = supplier_service_id || ':' || COALESCE(category_code, '*')),
    CHECK (cleared_by IS NULL OR cleared_at IS NOT NULL)
  );
  -- Profile reads load only the stops that still hold, through this index.
  CREATE INDEX IF NOT EXISTS supplier_service_stops_supplier_idx ON supplier_service_stops (supplier_id) WHERE cleared_at IS NULL;

  -- Backfill every line staff stopped and did not make live again.
  -- Staff stops: a line suspension (audit supplier_service.suspend) and an
  -- account suspension or rejection (approval_case_events suspendedServiceIds).
  -- Staff restores: verify, restore, and approval publish or restore.
  WITH stop_events AS (
    SELECT entity_id AS line, at, actor_id AS by, data->>'reason' AS reason, NULL::text AS shop
      FROM audit_log WHERE action = 'supplier_service.suspend' AND entity_id IS NOT NULL
    UNION ALL
    SELECT line.value, event.created_at, event.actor_user_id, event.reason, approval.user_id
      FROM approval_case_events event
      JOIN approval_cases approval ON approval.id = event.approval_case_id
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(event.snapshot->'suspendedServiceIds') = 'array'
        THEN event.snapshot->'suspendedServiceIds' ELSE '[]'::jsonb END) line
  ), restore_events AS (
    SELECT entity_id AS line, at FROM audit_log
      WHERE action IN ('supplier_service.verify', 'service.restore') AND entity_id IS NOT NULL
    UNION ALL
    SELECT line.value, event.created_at FROM approval_case_events event
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(event.snapshot->'publishedServiceIds') = 'array' THEN event.snapshot->'publishedServiceIds' ELSE '[]'::jsonb END
        || CASE WHEN jsonb_typeof(event.snapshot->'restoredServiceIds') = 'array' THEN event.snapshot->'restoredServiceIds' ELSE '[]'::jsonb END) line
  ), latest_stop AS (
    SELECT DISTINCT ON (line) line, at, by, reason, shop FROM stop_events ORDER BY line, at DESC
  ), deleted_by AS (
    -- The shop that deleted a line, only when the deleting person points to
    -- exactly one shop (their own supplier account or one active membership).
    -- Anything ambiguous is skipped rather than pinned on a guessed shop.
    SELECT DISTINCT ON (entry.entity_id) entry.entity_id AS line,
      (SELECT CASE WHEN count(*) = 1 THEN min(candidate.shop) END FROM (
        SELECT membership.shop_id AS shop FROM shop_memberships membership
          WHERE membership.user_id = entry.actor_id AND membership.status = 'active'
        UNION SELECT person.id FROM users person WHERE person.id = entry.actor_id AND person.role = 'supplier'
      ) candidate) AS shop
      FROM audit_log entry WHERE entry.action = 'supplier_service.delete' AND entry.entity_id IS NOT NULL
      ORDER BY entry.entity_id, entry.at DESC
  ), candidates AS (
    -- Suspended right now.
    SELECT service.id AS line, service.supplier_id AS shop, service.category_code AS category,
      -- Only a well-formed, calendar-valid timestamp is trusted.
      CASE WHEN service.data->>'suspendedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$'
        AND pg_input_is_valid(service.data->>'suspendedAt', 'timestamptz')
        THEN (service.data->>'suspendedAt')::timestamptz ELSE service.updated_at END AS at,
      service.data->>'suspendedBy' AS by, service.data->>'suspendReason' AS reason, 0 AS priority
    FROM supplier_services service WHERE service.state = 'suspended'
    UNION ALL
    -- Account suspension never restored; resubmission keeps this tag.
    SELECT service.id, service.supplier_id, service.category_code, service.updated_at, NULL, NULL, 1
    FROM supplier_services service
    WHERE service.state NOT IN ('live', 'suspended') AND service.data ? 'approvalSuspensionCaseId'
    UNION ALL
    -- Stopped by staff, not restored since, and not live now: resubmitted,
    -- recategorized or deleted by the shop. A deleted line's category is unknown.
    SELECT stop.line, COALESCE(service.supplier_id, stop.shop, deleted.shop),
      service.category_code, stop.at, stop.by, stop.reason, 2
    FROM latest_stop stop
    LEFT JOIN supplier_services service ON service.id = stop.line
    LEFT JOIN deleted_by deleted ON deleted.line = stop.line
    WHERE COALESCE(service.state, 'deleted') <> 'live'
      AND NOT EXISTS (SELECT 1 FROM restore_events restored WHERE restored.line = stop.line AND restored.at > stop.at)
  ), chosen AS (
    -- One stop per line: the current suspension first, then the newest evidence.
    SELECT DISTINCT ON (line) * FROM candidates
    WHERE shop IS NOT NULL AND EXISTS (SELECT 1 FROM users WHERE users.id = candidates.shop)
    ORDER BY line, priority, at DESC
  )
  INSERT INTO supplier_service_stops (id, supplier_service_id, supplier_id, category_code, subcategory_codes, stopped_at, stopped_by, reason)
  SELECT chosen.line || ':' || COALESCE(chosen.category, '*'), chosen.line, chosen.shop, chosen.category,
    CASE WHEN chosen.category IS NULL THEN NULL ELSE (SELECT array_agg(DISTINCT code ORDER BY code) FROM (
      SELECT item.subcategory_code AS code FROM supplier_catalog_items item
        WHERE item.supplier_service_id = chosen.line AND item.subcategory_code IS NOT NULL
      UNION SELECT 'document_printing' FROM supplier_services service
        WHERE service.id = chosen.line AND jsonb_typeof(service.data->'documentCapabilities') = 'object'
    ) scope) END,
    chosen.at, chosen.by, chosen.reason
  FROM chosen
  ON CONFLICT (id) DO NOTHING;

  -- Last: the only lock on users, held for the rest of this short transaction.
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_service_stops_supplier_id_fkey'
        AND conrelid = 'supplier_service_stops'::regclass) THEN
      ALTER TABLE supplier_service_stops ADD CONSTRAINT supplier_service_stops_supplier_id_fkey
        FOREIGN KEY (supplier_id) REFERENCES users(id) ON DELETE CASCADE;
    END IF;
  END $$;
`);

export async function down() { throw new Error('Forward migrations only'); }
