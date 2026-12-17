// Release notices per store track (docs/RELEASE_ANNOUNCEMENTS_API.md#tracks).
// release_announcements gains the track in its deduplication key: an existing
// Play notice was a closed-testing (alpha) notice and an existing iOS notice a
// TestFlight one, so a retry of either stays a no-op. The table holds a few
// rows per release; the rewrite of its primary key is instant.
// release_store_tracks is new and tiny: one row per (app, channel, track), the
// highest build each track has carried and fully made available.
// An API image from before tracks inserts store notices without one. The trigger
// gives them the track they always meant, so that image keeps working between
// this migration and its replacement, or after an image-only rollback, and the
// new image still recognises the notice as already sent.
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE release_announcements ADD COLUMN track text NOT NULL DEFAULT '';
    UPDATE release_announcements SET track = CASE channel WHEN 'play' THEN 'alpha' WHEN 'ios' THEN 'testflight' ELSE '' END;
    ALTER TABLE release_announcements
      ADD CONSTRAINT release_announcements_track_check CHECK (
        (channel = 'apk' AND track = '')
        OR (channel = 'play' AND track IN ('internal','alpha','beta','production'))
        OR (channel = 'ios' AND track IN ('testflight','app_store'))),
      DROP CONSTRAINT release_announcements_pkey,
      ADD PRIMARY KEY (app, version, channel, track);

    CREATE FUNCTION release_announcement_default_track() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      NEW.track := CASE NEW.channel WHEN 'play' THEN 'alpha' WHEN 'ios' THEN 'testflight' ELSE '' END;
      RETURN NEW;
    END $$;
    CREATE TRIGGER release_announcements_default_track BEFORE INSERT ON release_announcements
      FOR EACH ROW WHEN (NEW.track = '') EXECUTE FUNCTION release_announcement_default_track();

    CREATE TABLE release_store_tracks (
      app text NOT NULL CHECK (app IN ('client','supplier','rider')),
      channel text NOT NULL CHECK (channel IN ('play','ios')),
      track text NOT NULL,
      carried_build integer CHECK (carried_build BETWEEN 1 AND 999999999),
      available_build integer CHECK (available_build BETWEEN 1 AND 999999999),
      updated_at timestamptz NOT NULL,
      PRIMARY KEY (app, channel, track),
      CHECK ((channel = 'play' AND track IN ('internal','alpha','beta','production'))
        OR (channel = 'ios' AND track IN ('testflight','app_store'))),
      CHECK (available_build IS NULL OR available_build <= carried_build)
    );
  `);
}

export async function down(pgm) {
  pgm.sql(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM release_announcements WHERE track NOT IN ('', 'alpha', 'testflight')) THEN
        RAISE EXCEPTION 'Store release announcement deduplication history must be retained';
      END IF;
    END $$;
    DROP TABLE release_store_tracks;
    DROP TRIGGER release_announcements_default_track ON release_announcements;
    DROP FUNCTION release_announcement_default_track();
    ALTER TABLE release_announcements
      DROP CONSTRAINT release_announcements_pkey,
      DROP CONSTRAINT release_announcements_track_check,
      ADD PRIMARY KEY (app, version, channel);
    ALTER TABLE release_announcements DROP COLUMN track;
  `);
}
