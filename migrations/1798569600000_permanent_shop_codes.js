/** The sign outlives the account. Never cascade a shop deletion into this registry. */
export function up(pgm) {
  pgm.sql(`
    CREATE SEQUENCE shop_code_number MINVALUE 0 MAXVALUE 6759999 START 0 NO CYCLE;
    CREATE FUNCTION next_shop_code() RETURNS text LANGUAGE plpgsql VOLATILE AS $$
    DECLARE n integer := nextval('shop_code_number');
    BEGIN
      RETURN chr(65 + (n / 260000 + 6) % 26) || chr(65 + (n / 10000 + 6) % 26)
        || '-' || lpad((n % 10000)::text, 4, '0');
    END $$;
    CREATE TABLE shop_codes (
      shop_id text PRIMARY KEY,
      code text NOT NULL UNIQUE DEFAULT next_shop_code() CHECK (code ~ '^[A-Z]{2}-[0-9]{4}$'),
      target_shop_id text NOT NULL,
      paused boolean NOT NULL DEFAULT false,
      sign_status text NOT NULL DEFAULT 'not_ordered'
        CHECK (sign_status IN ('not_ordered','requested','printing','installed')),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE FUNCTION protect_shop_code() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP <> 'UPDATE' OR (OLD.shop_id, OLD.code, OLD.created_at)
          IS DISTINCT FROM (NEW.shop_id, NEW.code, NEW.created_at) THEN
        RAISE EXCEPTION 'shop codes are permanent';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER shop_code_permanent BEFORE UPDATE OR DELETE ON shop_codes
      FOR EACH ROW EXECUTE FUNCTION protect_shop_code();
    CREATE TRIGGER shop_code_no_truncate BEFORE TRUNCATE ON shop_codes
      FOR EACH STATEMENT EXECUTE FUNCTION protect_shop_code();
    ALTER TABLE shop_codes ENABLE ALWAYS TRIGGER shop_code_permanent;
    ALTER TABLE shop_codes ENABLE ALWAYS TRIGGER shop_code_no_truncate;

    CREATE FUNCTION assign_shop_code() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO shop_codes (shop_id,target_shop_id)
        SELECT NEW.user_id, NEW.user_id
        WHERE NOT EXISTS (SELECT FROM shop_codes WHERE shop_id=NEW.user_id)
        ON CONFLICT (shop_id) DO NOTHING;
      RETURN NEW;
    END $$;
    CREATE TRIGGER shop_code_on_approval AFTER INSERT OR UPDATE OF status,kind ON approval_cases
      FOR EACH ROW WHEN (NEW.kind='supplier' AND NEW.status='approved')
      EXECUTE FUNCTION assign_shop_code();
    INSERT INTO shop_codes (shop_id,target_shop_id)
      SELECT user_id,user_id FROM approval_cases
      WHERE kind='supplier' AND status='approved' ORDER BY user_id;

    CREATE TABLE shop_code_daily_scans (
      code text NOT NULL REFERENCES shop_codes(code),
      day date NOT NULL,
      scans bigint NOT NULL CHECK (scans > 0),
      PRIMARY KEY (code,day)
    );
    CREATE TABLE shop_code_first_visits (
      client_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      code text NOT NULL REFERENCES shop_codes(code),
      shop_id text NOT NULL,
      visited_at timestamptz NOT NULL
    );
    CREATE INDEX shop_code_first_visits_code_idx ON shop_code_first_visits(code);
  `);
}

export function down() {
  throw new Error('Permanent shop codes cannot be recycled. Use a forward migration.');
}
