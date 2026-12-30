// A delivery is the audience snapshot and read marker for one person.
// Keep it outside the compatibility store and every notification channel.
export function up(pgm) {
  pgm.sql(`
    CREATE TABLE team_chat_messages (
      shop_id text NOT NULL REFERENCES users(id),
      position bigint GENERATED ALWAYS AS IDENTITY,
      id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      sender_id text NOT NULL REFERENCES users(id),
      sender_first_name text NOT NULL,
      body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
      created_at timestamptz NOT NULL,
      PRIMARY KEY (shop_id, position)
    );
    CREATE TABLE team_chat_deliveries (
      shop_id text NOT NULL,
      user_id text NOT NULL REFERENCES users(id),
      review_data boolean NOT NULL,
      thread_id text NOT NULL,
      position bigint NOT NULL,
      unread boolean NOT NULL,
      PRIMARY KEY (shop_id, user_id, review_data, thread_id, position),
      FOREIGN KEY (shop_id, position) REFERENCES team_chat_messages(shop_id, position)
    );
    CREATE INDEX team_chat_unread ON team_chat_deliveries(shop_id, user_id, review_data, thread_id, position)
      WHERE unread;
    CREATE TABLE team_chat_presence (
      shop_id text NOT NULL REFERENCES users(id),
      user_id text NOT NULL REFERENCES users(id),
      review_data boolean NOT NULL,
      last_active_at timestamptz NOT NULL,
      PRIMARY KEY (shop_id, user_id)
    );
  `);
}

export function down() {
  throw new Error('Use a forward migration to change team chats');
}
