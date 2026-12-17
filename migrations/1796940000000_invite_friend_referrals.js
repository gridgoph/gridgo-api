// Invite a friend (api#596): one referral row per invited client account,
// counted at sign-up with the inviter's existing personal code and rewarded
// after the friend's first confirmed payment. Additive only: a new table, a
// new voucher campaign purpose, and no rewrite of existing rows. The release
// switch `inviteFriend` ships off, so nothing writes here until it is on
// (or an operator runs the reviewed one-time mapping command).
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE voucher_campaigns DROP CONSTRAINT voucher_campaigns_purpose_check;
    ALTER TABLE voucher_campaigns ADD CONSTRAINT voucher_campaigns_purpose_check CHECK
      (purpose IN ('manual','survey','founding_tester','tester_referral','founding_launch','friend_pass','tester_bug_report','express_friend_pass','invite_friend'));

    CREATE TABLE client_referrals (
      id text PRIMARY KEY,
      inviter_id text NOT NULL REFERENCES users(id),
      client_id text NOT NULL UNIQUE REFERENCES users(id),
      code text NOT NULL,
      source text NOT NULL CHECK (source IN ('link','mapped')),
      tester_invite_id text UNIQUE REFERENCES tester_invites(id),
      legacy_reward_id text UNIQUE REFERENCES tester_rewards(id),
      installation_id uuid,
      status text NOT NULL CHECK (status IN ('counted','paused','rewarded','not_counted','cancelled')),
      reason text,
      created_at timestamptz NOT NULL,
      first_order_id text,
      first_paid_at timestamptz,
      amount_minor bigint CHECK (amount_minor IS NULL OR amount_minor > 0),
      rewarded_at timestamptz,
      voucher_id text UNIQUE REFERENCES vouchers(id),
      inviter_voucher_id text UNIQUE REFERENCES vouchers(id),
      cancelled_at timestamptz,
      cancelled_by text,
      cancel_reason text,
      updated_at timestamptz NOT NULL,
      FOREIGN KEY (inviter_id, code) REFERENCES tester_invite_codes(client_id, code),
      CHECK (client_id <> inviter_id),
      CHECK ((source = 'mapped') = (tester_invite_id IS NOT NULL)),
      CHECK (legacy_reward_id IS NULL OR source = 'mapped'),
      CHECK ((voucher_id IS NULL) = (inviter_voucher_id IS NULL)),
      CHECK ((voucher_id IS NULL) = (amount_minor IS NULL)),
      CHECK (voucher_id IS NULL OR legacy_reward_id IS NULL),
      CHECK ((rewarded_at IS NULL) = (voucher_id IS NULL AND legacy_reward_id IS NULL)),
      CHECK (status <> 'rewarded' OR rewarded_at IS NOT NULL),
      CHECK (status NOT IN ('counted','paused','not_counted') OR rewarded_at IS NULL),
      CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
      CHECK (cancelled_at IS NULL OR length(btrim(COALESCE(cancel_reason, ''))) > 0),
      CHECK ((first_paid_at IS NULL) = (first_order_id IS NULL)),
      CHECK (status <> 'not_counted' OR reason IS NOT NULL)
    );
    CREATE INDEX client_referrals_inviter ON client_referrals(inviter_id, created_at);
    CREATE INDEX client_referrals_counted ON client_referrals(client_id) WHERE status = 'counted';

    CREATE FUNCTION guard_client_referral() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'referral history is immutable' USING ERRCODE = '23514'; END IF;
      IF ROW(OLD.id, OLD.inviter_id, OLD.client_id, OLD.code, OLD.source, OLD.tester_invite_id, OLD.legacy_reward_id, OLD.installation_id, OLD.created_at)
          IS DISTINCT FROM ROW(NEW.id, NEW.inviter_id, NEW.client_id, NEW.code, NEW.source, NEW.tester_invite_id, NEW.legacy_reward_id, NEW.installation_id, NEW.created_at)
        OR (OLD.status IN ('cancelled', 'not_counted') AND ROW(OLD.status, OLD.reason, OLD.cancelled_at, OLD.cancel_reason, OLD.rewarded_at)
          IS DISTINCT FROM ROW(NEW.status, NEW.reason, NEW.cancelled_at, NEW.cancel_reason, NEW.rewarded_at))
        OR (OLD.first_paid_at IS NOT NULL AND ROW(OLD.first_paid_at, OLD.first_order_id) IS DISTINCT FROM ROW(NEW.first_paid_at, NEW.first_order_id))
        OR (OLD.rewarded_at IS NOT NULL AND ROW(OLD.rewarded_at, OLD.amount_minor, OLD.voucher_id, OLD.inviter_voucher_id)
          IS DISTINCT FROM ROW(NEW.rewarded_at, NEW.amount_minor, NEW.voucher_id, NEW.inviter_voucher_id)) THEN
        RAISE EXCEPTION 'referral history is immutable' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER client_referral_guard BEFORE UPDATE OR DELETE ON client_referrals FOR EACH ROW EXECUTE FUNCTION guard_client_referral();

    CREATE FUNCTION guard_client_referral_vouchers() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.voucher_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vouchers WHERE id = NEW.voucher_id AND client_id = NEW.client_id AND value_minor = NEW.amount_minor) THEN
        RAISE EXCEPTION 'referral voucher owner mismatch' USING ERRCODE = '23514'; END IF;
      IF NEW.inviter_voucher_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vouchers WHERE id = NEW.inviter_voucher_id AND client_id = NEW.inviter_id AND value_minor = NEW.amount_minor) THEN
        RAISE EXCEPTION 'referral inviter voucher owner mismatch' USING ERRCODE = '23514'; END IF;
      IF NEW.tester_invite_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tester_invites WHERE id = NEW.tester_invite_id AND client_id = NEW.client_id AND inviter_id = NEW.inviter_id) THEN
        RAISE EXCEPTION 'referral mapping mismatch' USING ERRCODE = '23514'; END IF;
      IF NEW.legacy_reward_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tester_rewards WHERE id = NEW.legacy_reward_id AND kind = 'referral' AND client_id = NEW.client_id AND inviter_id = NEW.inviter_id) THEN
        RAISE EXCEPTION 'referral legacy reward mismatch' USING ERRCODE = '23514'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER client_referral_vouchers AFTER INSERT OR UPDATE ON client_referrals
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_client_referral_vouchers();
  `);
}

export async function down() { throw new Error('Referral history is forward-only'); }
