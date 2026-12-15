// Keep legacy settings and uses intact. Each card replaces the previous code.
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE client_carts ADD COLUMN member_perk_choice text REFERENCES organization_memberships(id);
    CREATE TABLE member_card_codes (
      membership_id text PRIMARY KEY REFERENCES organization_memberships(id) ON DELETE CASCADE,
      membership_version integer NOT NULL,
      token_hash text UNIQUE NOT NULL,
      expires_at timestamptz NOT NULL
    );

    ALTER TABLE organization_partners ADD COLUMN monthly_budget_cap_minor bigint
      CHECK (monthly_budget_cap_minor BETWEEN 1 AND 9007199254740991);
    ALTER TABLE orders ADD CONSTRAINT monthly_perk_excludes_vouchers CHECK (
      data->'memberPerk'->>'maxOrdersPerMonth' IS NULL OR
        (COALESCE((data->>'voucherDiscountMinor')::bigint, 0) = 0 AND NOT (data ? 'voucher'))
    ) NOT VALID;

    CREATE OR REPLACE FUNCTION guard_member_perk_use() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE perk member_perk_settings%ROWTYPE; used bigint; spent numeric;
      monthly jsonb; member organization_memberships%ROWTYPE; cap bigint; limit_count integer;
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'member perk uses are a ledger' USING ERRCODE = '23514';
      END IF;
      IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.membership_id, NEW.organization_user_id, NEW.client_id, NEW.term, NEW.amount_minor, NEW.created_at, NEW.data->'month')
          IS DISTINCT FROM ROW(OLD.membership_id, OLD.organization_user_id, OLD.client_id, OLD.term, OLD.amount_minor, OLD.created_at, OLD.data->'month')
          OR OLD.status = 'returned' AND NEW.status <> 'returned'
          OR OLD.status = 'confirmed' AND NEW.status = 'reserved' THEN
          RAISE EXCEPTION 'member perk use is immutable' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.status = 'returned' OR EXISTS (SELECT 1 FROM member_perk_uses u WHERE u.id = NEW.id) THEN RETURN NEW; END IF;
      SELECT data->'monthlyPerk', monthly_budget_cap_minor INTO monthly, cap FROM organization_partners WHERE user_id = NEW.organization_user_id FOR UPDATE;
      SELECT * INTO member FROM organization_memberships m WHERE m.id = NEW.membership_id
        AND m.organization_user_id = NEW.organization_user_id AND m.client_id = NEW.client_id
        AND m.term = NEW.term AND m.status = 'active' FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'member perk needs an active membership' USING ERRCODE = '23514'; END IF;
      IF member.data->>'monthlyPerkTerm' = NEW.term THEN
        limit_count := 4;
        IF monthly->'enabled' IS DISTINCT FROM 'true'::jsonb OR cap IS NULL OR NEW.created_at >= member.term_ends_at
          OR NEW.created_at >= (monthly->>'endsAt')::timestamptz
          OR NEW.data->>'month' IS DISTINCT FROM to_char(NEW.created_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM') THEN
          RAISE EXCEPTION 'invalid monthly perk' USING ERRCODE = '23514';
        END IF;
        SELECT count(*) INTO used FROM member_perk_uses u WHERE u.membership_id = NEW.membership_id
          AND u.data->>'month' = NEW.data->>'month' AND u.status <> 'returned';
      ELSE
        SELECT * INTO perk FROM member_perk_settings WHERE id IN (NEW.organization_user_id, 'standard')
          ORDER BY (id = 'standard') LIMIT 1;
        IF NOT FOUND OR NOT perk.enabled OR NEW.amount_minor > perk.amount_minor OR NEW.data ? 'month' THEN
          RAISE EXCEPTION 'member perk is not set' USING ERRCODE = '23514';
        END IF;
        cap := perk.budget_cap_minor;
        limit_count := perk.max_orders_per_term;
        SELECT count(*) INTO used FROM member_perk_uses u WHERE u.membership_id = NEW.membership_id
          AND u.term = NEW.term AND u.status <> 'returned';
      END IF;
      SELECT COALESCE(sum(u.amount_minor), 0) INTO spent FROM member_perk_uses u
        WHERE u.organization_user_id = NEW.organization_user_id AND u.status <> 'returned';
      IF used >= limit_count THEN RAISE EXCEPTION 'member perk limit reached' USING ERRCODE = '23514'; END IF;
      IF spent + NEW.amount_minor > cap THEN RAISE EXCEPTION 'member perk budget reached' USING ERRCODE = '23514'; END IF;
      RETURN NEW;
    END $$;
  `);
}
export async function down() { throw new Error('Forward-only partner membership migration'); }
