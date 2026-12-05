// A staff stop of a shop, kept apart from its service lines. Ask price treats
// it as shop-level: while a shop holds a stop staff have not cleared, it gets
// no Ask price pin, send or answer, whatever the product. The shop can delete,
// resubmit, withdraw or move its own lines, so the line rows cannot prove a
// stop; this row can. One row per shop (keyed by the shop owner): a staff
// suspension of any of its lines sets it, and staff making one of its lines
// live again or reinstating it clears it. `supplier_service_id` names the line
// that started the stop, for staff; it has no foreign key, so the stop
// outlives a deleted line.
//
// The backfill is exported because it also runs after deploy
// (`npm run backfill:service-stops`), to catch a suspension that the old
// server made while the new one rolled out. It is idempotent: it adds a stop
// for a shop without one, reopens a cleared stop only on evidence of a staff
// stop after the clear, and never clears or rewrites a held stop.
export const SERVICE_STOP_BACKFILL_SQL = `
  -- The owner of a line its shop deleted: the deletion's audit snapshot, else
  -- the deleting person when they point to exactly one shop (their own
  -- supplier account or one active membership). Ambiguity names no shop.
  WITH deleted_by AS (
    SELECT DISTINCT ON (entry.entity_id) entry.entity_id AS line,
      COALESCE(entry.data->'before'->>'supplierId', (SELECT CASE WHEN count(*) = 1 THEN min(candidate.shop) END FROM (
        SELECT membership.shop_id AS shop FROM shop_memberships membership
          WHERE membership.user_id = entry.actor_id AND membership.status = 'active'
        UNION SELECT person.id FROM users person WHERE person.id = entry.actor_id AND person.role = 'supplier'
      ) candidate)) AS shop
      FROM audit_log entry WHERE entry.action = 'supplier_service.delete' AND entry.entity_id IS NOT NULL
      ORDER BY entry.entity_id, entry.at DESC
  ), stop_events AS (
    -- A staff line suspension. The audit snapshot names the owner first.
    SELECT COALESCE(entry.data->'before'->>'supplierId', entry.data->'after'->>'supplierId', service.supplier_id, deleted.shop) AS shop,
      entry.entity_id AS line, entry.at, entry.actor_id AS by, entry.data->>'reason' AS reason, false AS standing
      FROM audit_log entry
      LEFT JOIN supplier_services service ON service.id = entry.entity_id
      LEFT JOIN deleted_by deleted ON deleted.line = entry.entity_id
      WHERE entry.action = 'supplier_service.suspend' AND entry.entity_id IS NOT NULL
    UNION ALL
    -- An account suspension or rejection that suspended lines.
    SELECT approval.user_id, line.value, event.created_at, event.actor_user_id, event.reason, false
      FROM approval_case_events event
      JOIN approval_cases approval ON approval.id = event.approval_case_id
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(event.snapshot->'suspendedServiceIds') = 'array'
        THEN event.snapshot->'suspendedServiceIds' ELSE '[]'::jsonb END) line
    UNION ALL
    -- A legacy verification suspension writes no line audit of its own. A
    -- shop route that later changed one of the shop's lines while it was still
    -- suspended (its audit snapshot records the state and owner) confirms it,
    -- even when the line is gone now. The stop is timed by that recorded
    -- suspension, never by the shop's change. Without one, the time is
    -- unknown: the epoch marker, earliest of all, so it blocks a shop with no
    -- staff clearance on record and never outlasts or reopens a clear.
    SELECT change.shop, change.entity_id, COALESCE(verification.at, 'epoch'::timestamptz), verification.actor_id, verification.reason, false
      FROM (SELECT entry.entity_id, entry.at,
          COALESCE(entry.data->'before'->>'supplierId', service.supplier_id, deleted.shop) AS shop
        FROM audit_log entry
        LEFT JOIN supplier_services service ON service.id = entry.entity_id
        LEFT JOIN deleted_by deleted ON deleted.line = entry.entity_id
        WHERE entry.action IN ('supplier_service.delete', 'supplier_service.submit', 'supplier_service.withdraw', 'supplier_service.update')
          AND entry.entity_id IS NOT NULL AND entry.data->'before'->>'state' = 'suspended') change
      LEFT JOIN LATERAL (SELECT legacy.at, legacy.actor_id, legacy.data->>'reason' AS reason FROM audit_log legacy
        WHERE legacy.action = 'user.verification' AND legacy.entity_id = change.shop
          AND legacy.data->'detail'->>'to' IN ('suspended', 'rejected') AND legacy.at <= change.at
        ORDER BY legacy.at DESC LIMIT 1) verification ON true
    UNION ALL
    -- Suspended right now: it stands until staff act, whatever came before.
    SELECT service.supplier_id, service.id,
      -- Only a well-formed, calendar-valid timestamp is trusted.
      CASE WHEN service.data->>'suspendedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$'
        AND pg_input_is_valid(service.data->>'suspendedAt', 'timestamptz')
        THEN (service.data->>'suspendedAt')::timestamptz ELSE service.updated_at END,
      service.data->>'suspendedBy', service.data->>'suspendReason', true
      FROM supplier_services service WHERE service.state = 'suspended'
    UNION ALL
    -- An account suspension never restored; resubmission keeps this tag. It is
    -- timed by the case's recorded staff suspension, never by a shop edit of
    -- the line (the epoch marker when none is recorded), and like any past
    -- stop it yields to a later staff clear.
    SELECT service.supplier_id, service.id, COALESCE(event.at, 'epoch'::timestamptz), event.by, event.reason, false
      FROM supplier_services service
      LEFT JOIN LATERAL (SELECT tagged.created_at AS at, tagged.actor_user_id AS by, tagged.reason FROM approval_case_events tagged
        WHERE tagged.approval_case_id = service.data->>'approvalSuspensionCaseId' AND tagged.to_status IN ('suspended', 'rejected')
        ORDER BY tagged.created_at DESC LIMIT 1) event ON true
      WHERE service.state NOT IN ('live', 'suspended') AND service.data ? 'approvalSuspensionCaseId'
  ), clear_events AS (
    -- Staff making a line live again (verify, restore) or reinstating it.
    SELECT COALESCE(entry.data->'after'->>'supplierId', entry.data->'before'->>'supplierId', service.supplier_id) AS shop, entry.at
      FROM audit_log entry LEFT JOIN supplier_services service ON service.id = entry.entity_id
      WHERE entry.action IN ('supplier_service.verify', 'service.restore') AND entry.entity_id IS NOT NULL
    UNION ALL
    SELECT approval.user_id, event.created_at
      FROM approval_case_events event JOIN approval_cases approval ON approval.id = event.approval_case_id
      WHERE (jsonb_typeof(event.snapshot->'publishedServiceIds') = 'array' AND jsonb_array_length(event.snapshot->'publishedServiceIds') > 0)
         OR (jsonb_typeof(event.snapshot->'restoredServiceIds') = 'array' AND jsonb_array_length(event.snapshot->'restoredServiceIds') > 0)
  ), last_clear AS (
    SELECT shop, max(at) AS at FROM clear_events WHERE shop IS NOT NULL GROUP BY shop
  ), chosen AS (
    -- A stop holds when it stands now or no staff clear came after it. The
    -- earliest such stop with a known time is kept, as the API keeps the first
    -- stop while it holds; an unknown-time stop only when none is known. On a
    -- rerun a stop after the row's own clear comes first.
    SELECT DISTINCT ON (stop.shop) stop.shop, stop.line, stop.at, stop.by, stop.reason
      FROM stop_events stop
      LEFT JOIN last_clear clear ON clear.shop = stop.shop
      LEFT JOIN supplier_service_stops existing ON existing.supplier_id = stop.shop
      WHERE stop.shop IS NOT NULL AND EXISTS (SELECT 1 FROM users WHERE users.id = stop.shop)
        AND (stop.standing OR clear.at IS NULL OR stop.at > clear.at)
      ORDER BY stop.shop, (existing.cleared_at IS NOT NULL AND stop.at <= existing.cleared_at), stop.at = 'epoch'::timestamptz, stop.at, stop.line
  )
  INSERT INTO supplier_service_stops AS existing (supplier_id, supplier_service_id, stopped_at, stopped_by, reason)
  SELECT shop, line, at, by, reason FROM chosen
  ON CONFLICT (supplier_id) DO UPDATE SET supplier_service_id = EXCLUDED.supplier_service_id, stopped_at = EXCLUDED.stopped_at,
    stopped_by = EXCLUDED.stopped_by, reason = EXCLUDED.reason, cleared_at = NULL, cleared_by = NULL
    WHERE existing.cleared_at IS NOT NULL AND existing.cleared_at < EXCLUDED.stopped_at`;

// Locking: the table is created and backfilled first, with plain reads of
// supplier_services, audit and approval rows (no lock that blocks their
// writers). The foreign key to users, the only lock that blocks user writes,
// is added last, just before commit, and lock_timeout bounds every wait. Every
// step is safe to run again.
export const up = pgm => pgm.sql(`
  SET LOCAL lock_timeout = '5s';
  CREATE TABLE IF NOT EXISTS supplier_service_stops (
    supplier_id text PRIMARY KEY,
    supplier_service_id text,
    stopped_at timestamptz NOT NULL,
    stopped_by text,
    reason text,
    cleared_at timestamptz,
    cleared_by text,
    CHECK (cleared_by IS NULL OR cleared_at IS NOT NULL)
  );
  ${SERVICE_STOP_BACKFILL_SQL};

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
