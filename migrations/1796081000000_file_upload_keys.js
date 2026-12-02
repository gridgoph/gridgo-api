export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE file_upload_keys (
      owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      uploader_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose text NOT NULL,
      key_hash text NOT NULL,
      request_hash text NOT NULL,
      file_id text NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, uploader_id, purpose, key_hash),
      UNIQUE (file_id)
    );
    CREATE TABLE artwork_preview_queue (
      file_id text PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
      queued_at timestamptz NOT NULL
    );
    CREATE INDEX artwork_preview_queue_order_idx ON artwork_preview_queue(queued_at, file_id);
  `);
}

export async function down() { throw new Error('Forward migrations only'); }
