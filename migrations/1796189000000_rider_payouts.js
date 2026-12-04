export const up = pgm => pgm.sql(`
  CREATE TABLE rider_payout_runs (
    payout_date date NOT NULL,
    review_data boolean NOT NULL,
    cutoff_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL CHECK (created_at >= cutoff_at),
    PRIMARY KEY (payout_date, review_data)
  );

  CREATE TABLE rider_payouts (
    id text PRIMARY KEY,
    payout_date date NOT NULL,
    review_data boolean NOT NULL,
    rider_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    status text NOT NULL CHECK (status IN ('pending', 'paid', 'failed')),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    qr_file_id text REFERENCES files(file_id) ON DELETE RESTRICT,
    account_name text,
    account_holder text CHECK (account_holder IN ('mine', 'family', 'other')),
    account_version integer CHECK (account_version > 0),
    reference text,
    receipt_file_id text UNIQUE REFERENCES files(file_id) ON DELETE RESTRICT,
    failure_code text CHECK (failure_code IN ('missing_payout_qr', 'transfer_failed')),
    failure_reason text,
    decided_at timestamptz,
    decided_by text REFERENCES users(id) ON DELETE RESTRICT,
    FOREIGN KEY (payout_date, review_data) REFERENCES rider_payout_runs(payout_date, review_data),
    UNIQUE (payout_date, review_data, rider_id),
    UNIQUE (id, review_data, rider_id),
    CHECK (num_nonnulls(qr_file_id, account_name, account_holder, account_version) IN (0, 4)),
    CHECK ((status = 'pending' AND qr_file_id IS NOT NULL AND decided_at IS NULL AND decided_by IS NULL
                 AND reference IS NULL AND receipt_file_id IS NULL AND failure_code IS NULL AND failure_reason IS NULL)
        OR (status = 'paid' AND qr_file_id IS NOT NULL AND decided_at IS NOT NULL AND decided_by IS NOT NULL
                AND reference IS NOT NULL AND receipt_file_id IS NOT NULL AND failure_code IS NULL AND failure_reason IS NULL)
        OR (status = 'failed' AND decided_at IS NOT NULL AND reference IS NULL AND receipt_file_id IS NULL
                AND failure_code IS NOT NULL AND CASE failure_code
                  WHEN 'missing_payout_qr' THEN qr_file_id IS NULL AND decided_by IS NULL AND failure_reason IS NULL
                  WHEN 'transfer_failed' THEN qr_file_id IS NOT NULL AND decided_by IS NOT NULL AND failure_reason IS NOT NULL
                END))
  );
  CREATE UNIQUE INDEX rider_payout_transfer_reference ON rider_payouts (review_data, upper(reference)) WHERE status = 'paid';
  CREATE INDEX rider_payouts_rider_history ON rider_payouts (rider_id, payout_date DESC, id DESC);
  CREATE INDEX rider_payouts_failed_attempts ON rider_payouts (review_data, decided_at) WHERE status = 'failed';

  CREATE TABLE rider_delivery_earnings (
    order_id text PRIMARY KEY REFERENCES orders(id) ON DELETE RESTRICT,
    rider_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    review_data boolean NOT NULL,
    completed_at timestamptz NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    commission_free boolean NOT NULL,
    last_payout_id text,
    FOREIGN KEY (last_payout_id, review_data, rider_id) REFERENCES rider_payouts(id, review_data, rider_id),
    UNIQUE (order_id, review_data, rider_id)
  );
  CREATE INDEX rider_delivery_earnings_wallet ON rider_delivery_earnings (rider_id, completed_at DESC);
  CREATE INDEX rider_delivery_earnings_cutoff ON rider_delivery_earnings (review_data, completed_at) WHERE last_payout_id IS NULL;
  CREATE INDEX rider_delivery_earnings_last_payout ON rider_delivery_earnings (last_payout_id) WHERE last_payout_id IS NOT NULL;

  CREATE TABLE rider_payout_items (
    payout_id text NOT NULL,
    order_id text NOT NULL,
    review_data boolean NOT NULL,
    rider_id text NOT NULL,
    PRIMARY KEY (payout_id, order_id),
    FOREIGN KEY (payout_id, review_data, rider_id) REFERENCES rider_payouts(id, review_data, rider_id),
    FOREIGN KEY (order_id, review_data, rider_id) REFERENCES rider_delivery_earnings(order_id, review_data, rider_id)
  );

  DO $migration$ DECLARE prior text; BEGIN
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT prior FROM pg_constraint
      WHERE conrelid = 'file_references'::regclass AND conname = 'file_references_reference_type_check';
    ALTER TABLE file_references DROP CONSTRAINT file_references_reference_type_check;
    EXECUTE format('ALTER TABLE file_references ADD CONSTRAINT file_references_reference_type_check CHECK ((%s) OR reference_type = %L)', prior, 'rider_payout');
  END $migration$;
`);

export const down = () => { throw new Error('Forward-only rider payouts migration'); };
