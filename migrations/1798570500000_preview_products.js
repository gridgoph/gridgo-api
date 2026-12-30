// Drafts and approved versions stay out of every legacy listing index.
// A placed line references its private quote listing, never this editable row.
export function up(pgm) {
  pgm.sql(`
    CREATE TABLE preview_products (
      id text PRIMARY KEY,
      supplier_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      version integer NOT NULL CHECK (version > 0),
      status text NOT NULL CHECK (status IN ('draft','pending','needs_revision','approved')),
      reason text,
      paused boolean NOT NULL DEFAULT false,
      draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
      approved jsonb,
      approved_version integer,
      updated_at timestamptz NOT NULL,
      CHECK ((status = 'needs_revision') = (reason IS NOT NULL)),
      CHECK ((approved IS NULL) = (approved_version IS NULL)),
      CHECK (approved_version BETWEEN 1 AND version),
      CHECK (approved IS NOT NULL OR (NOT paused AND status <> 'approved'))
    );
    CREATE INDEX preview_products_shop ON preview_products(supplier_id, updated_at DESC);
    CREATE INDEX preview_products_status ON preview_products(status, updated_at DESC);

    DO $migration$ DECLARE prior text; BEGIN
      SELECT pg_get_expr(conbin, conrelid) INTO STRICT prior FROM pg_constraint
        WHERE conrelid = 'file_references'::regclass AND conname = 'file_references_reference_type_check';
      ALTER TABLE file_references DROP CONSTRAINT file_references_reference_type_check;
      EXECUTE format('ALTER TABLE file_references ADD CONSTRAINT file_references_reference_type_check CHECK ((%s) OR reference_type = %L)', prior, 'preview_product');
    END $migration$;
  `);
}
export function down() {
  throw new Error('Use a forward migration to preserve product drafts and approvals');
}
