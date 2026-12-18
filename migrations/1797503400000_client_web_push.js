// A client's website browser can hold a subscription beside the shop dashboard's.
// The default stays `supplier`, so the previous API image keeps registering shops.
export const up = pgm => pgm.sql(`
  ALTER TABLE web_push_subscriptions
    DROP CONSTRAINT web_push_subscriptions_app_role_check,
    ADD CONSTRAINT web_push_subscriptions_app_role_check CHECK (app_role IN ('supplier', 'client'));
`);
export const down = pgm => pgm.sql(`
  DELETE FROM web_push_subscriptions WHERE app_role = 'client';
  ALTER TABLE web_push_subscriptions
    DROP CONSTRAINT web_push_subscriptions_app_role_check,
    ADD CONSTRAINT web_push_subscriptions_app_role_check CHECK (app_role = 'supplier');
`);
