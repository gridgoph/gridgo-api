// The permanent code owner is known at activation, before the app posts its
// installation and claim. Existing accounts deliberately have no binding.
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE client_profiles ADD COLUMN signup_inviter_id text
      REFERENCES tester_invite_codes(client_id) CHECK (signup_inviter_id <> user_id);

    CREATE FUNCTION guard_signup_inviter() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'signup inviter is immutable' USING ERRCODE = '23514';
    END $$;
    CREATE TRIGGER signup_inviter_guard BEFORE UPDATE OF signup_inviter_id ON client_profiles
      FOR EACH ROW WHEN (OLD.signup_inviter_id IS DISTINCT FROM NEW.signup_inviter_id)
      EXECUTE FUNCTION guard_signup_inviter();
  `);
}

export async function down() { throw new Error('Signup attribution is forward-only'); }
