// A staff stop of a supplier service line, kept apart from the line itself.
// The shop can delete, resubmit or recategorize its own line, so the line's
// current row cannot prove that staff stopped it. One row per line: a later
// stop replaces the earlier one, and staff making the line live clears it.
// No foreign key to supplier_services: the stop must outlive a deleted line.
export const up = pgm => pgm.sql(`
  CREATE TABLE supplier_service_stops (
    supplier_service_id text PRIMARY KEY,
    supplier_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_code text NOT NULL,
    subcategory_codes text[] CHECK (subcategory_codes IS NULL OR cardinality(subcategory_codes) > 0),
    stopped_at timestamptz NOT NULL,
    stopped_by text,
    reason text,
    cleared_at timestamptz,
    cleared_by text,
    CHECK (cleared_by IS NULL OR cleared_at IS NOT NULL)
  );
  CREATE INDEX supplier_service_stops_supplier_idx ON supplier_service_stops (supplier_id) WHERE cleared_at IS NULL;

  -- Every line suspended today is a staff stop. Its scope is the product
  -- families its listings name (plus Documents for a declared document line);
  -- a line with neither keeps the whole category.
  INSERT INTO supplier_service_stops (supplier_service_id, supplier_id, category_code, subcategory_codes, stopped_at, stopped_by, reason)
  SELECT service.id, service.supplier_id, service.category_code,
    (SELECT array_agg(DISTINCT code ORDER BY code) FROM (
      SELECT item.subcategory_code AS code FROM supplier_catalog_items item
        WHERE item.supplier_service_id = service.id AND item.subcategory_code IS NOT NULL
      UNION SELECT 'document_printing' WHERE jsonb_typeof(service.data->'documentCapabilities') = 'object'
    ) scope),
    CASE WHEN service.data->>'suspendedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$'
      THEN (service.data->>'suspendedAt')::timestamptz ELSE service.updated_at END,
    service.data->>'suspendedBy', service.data->>'suspendReason'
  FROM supplier_services service
  WHERE service.state = 'suspended';
`);

export async function down() { throw new Error('Forward migrations only'); }
