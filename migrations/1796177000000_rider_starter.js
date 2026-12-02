export const up = pgm => pgm.sql(`
  ALTER TABLE rider_documents DROP CONSTRAINT rider_documents_kind_check;
  ALTER TABLE rider_documents ADD CONSTRAINT rider_documents_kind_check
    CHECK (kind IN ('drivers_license','drivers_license_back','plate_photo','or_cr','selfie','motorcycle_photo','resume'));

  CREATE TABLE rider_payout_accounts (
    rider_id text PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    qr_file_id text NOT NULL UNIQUE REFERENCES files(file_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    account_name text NOT NULL CHECK (length(btrim(account_name)) BETWEEN 1 AND 120),
    holder text NOT NULL CHECK (holder IN ('mine','family','other')),
    consent_wording text NOT NULL CHECK (length(btrim(consent_wording)) > 0),
    version integer NOT NULL CHECK (version > 0),
    updated_at timestamptz NOT NULL
  );

  DO $migration$ DECLARE prior text; BEGIN
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT prior FROM pg_constraint
      WHERE conrelid = 'file_references'::regclass AND conname = 'file_references_reference_type_check';
    ALTER TABLE file_references DROP CONSTRAINT file_references_reference_type_check;
    EXECUTE format('ALTER TABLE file_references ADD CONSTRAINT file_references_reference_type_check CHECK ((%s) OR reference_type = %L)', prior, 'rider_payout_account');
  END $migration$;

  CREATE INDEX orders_starter_rider_acceptances_idx ON orders USING gin ((data->'starterRiderAcceptances'))
    WHERE data ? 'starterRiderAcceptances';
`);
export const down = () => { throw new Error('Forward-only Starter rider migration'); };
