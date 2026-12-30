export function up(pgm) {
  pgm.sql(`
    CREATE TABLE shop_photo_albums (
      shop_id text NOT NULL REFERENCES supplier_profiles(user_id) ON UPDATE CASCADE ON DELETE CASCADE,
      review_data boolean NOT NULL,
      version integer NOT NULL CHECK (version > 0),
      PRIMARY KEY (shop_id, review_data)
    );
    CREATE TABLE shop_photos (
      shop_id text NOT NULL,
      review_data boolean NOT NULL,
      slot text NOT NULL CHECK (slot IN ('front','inside','work')),
      file_id text PRIMARY KEY REFERENCES files(file_id),
      status text NOT NULL CHECK (status IN ('pending','approved','rejected')),
      submitted_at timestamptz NOT NULL,
      submitted_by text NOT NULL REFERENCES users(id),
      reason text,
      FOREIGN KEY (shop_id, review_data) REFERENCES shop_photo_albums(shop_id, review_data)
        ON UPDATE CASCADE ON DELETE CASCADE,
      CHECK (CASE WHEN status='rejected' THEN reason IS NOT NULL AND length(btrim(reason)) BETWEEN 1 AND 500
        ELSE reason IS NULL END)
    );
    -- One live picture and at most one replacement per slot.
    CREATE UNIQUE INDEX shop_photo_slot ON shop_photos(shop_id,review_data,slot,(status='approved'));
    CREATE INDEX shop_photo_queue ON shop_photos(review_data,submitted_at,file_id) WHERE status='pending';
  `);
}

export function down() {
  throw new Error('Preserve photo review decisions and private file references.');
}
