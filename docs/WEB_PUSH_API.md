# Browser Web Push

The shop dashboard and the client website use standard encrypted Web Push with
VAPID, independent of Firebase and native APNs credentials. All routes require a
verified Clerk bearer and a PostgreSQL membership: shop access for the dashboard,
`client` for the website. Ordinary account-standing restrictions apply. Each site
requests browser notification permission in response to an explicit user action,
and owns its manifest, service worker and install experience; the API does not
send notifications to an unregistered browser.

## Which role a browser gets

A subscription belongs to one person in one role. The request's `X-GRIDGO-Role`
header selects the role and the server checks that membership. Body fields never
choose the role or the person.

| Request | Subscription |
| --- | --- |
| `X-GRIDGO-Role: client`, caller holds `client` | `client` |
| `X-GRIDGO-Role: supplier`, or no header, caller has shop access | `supplier` |
| `X-GRIDGO-Role: client` without a `client` membership | `403 forbidden` |
| No header, caller has no shop access (clients included) | `403 forbidden` |
| `X-GRIDGO-Role` of a rider or staff role, even when the caller also has shop or client access | `403 forbidden` |

The last row covers the public key and subscribe. Unsubscribe and `/auth/logout`
keep working from any workspace for a caller with shop access, because the
dashboard also signs out from its staff workspaces.

The client website must therefore send `X-GRIDGO-Role: client` on all three
routes. A person who is both a shop and a client gets only shop notices in the
dashboard browser and only client notices on the website. Account-wide notices
that name no role, such as an announcement to everyone, reach both, as they do
on phones. The dashboard's requests and answers have not changed.

## Registration contract

`GET /web-push/public-key` returns `200 { "publicKey": "<base64url P-256 public key>" }`.
Use this value as the Push API `applicationServerKey`, with `userVisibleOnly: true`.
Only the public key is returned. Missing or invalid server configuration returns
`503 { "error": "web_push_unavailable" }`.

`POST /web-push/subscribe` accepts:

```json
{
  "subscription": {
    "endpoint": "https://web.push.apple.com/<opaque value>",
    "expirationTime": null,
    "keys": { "p256dh": "<browser public key>", "auth": "<browser auth secret>" }
  }
}
```

The subscription is the browser's `PushSubscription.toJSON()` value. The API fixes
`userId` to the authenticated identity and `appRole` to the checked role above,
regardless of request fields. Success is always `200 { "ok": true }`; endpoints and encryption
keys are never returned. The HTTP User-Agent is retained up to 512 characters.
Invalid input returns `400 invalid_web_push_subscription`.

Only HTTPS port 443 URLs without credentials or fragments are accepted, on
`web.push.apple.com`, `fcm.googleapis.com`, `updates.push.services.mozilla.com`, or
subdomains of `notify.windows.com`. This prevents callers using the delivery
worker to request arbitrary internal URLs. The transport does not follow redirects.
The `p256dh` must be a valid uncompressed P-256 point; `auth` is 16 bytes.

An endpoint is unique across users. Re-registering identical keys for the same
user refreshes the User-Agent and update time, preserving queued notifications.
A new owner, a new role or changed keys replaces the subscription id and removes its pending
work, so a shared browser cannot receive the previous account's queued events.
Re-register on every authenticated launch and after browser subscription changes.

`POST /web-push/unsubscribe` accepts `{ "endpoint": "<subscription endpoint>" }`.
It deletes only the caller's registration and queued work. Success is idempotent
`200 { "ok": true }`, including for another account's or an absent endpoint.
Invalid endpoint shape returns `400 invalid_web_push_endpoint`.

Before ending the Clerk session, either unsubscribe or call existing
`POST /auth/logout` with `{ "webPushEndpoint": "<subscription endpoint>" }`.
The logout hook needs no role header and also supports an identity whose
membership was removed. Each site should call the browser subscription's `unsubscribe()` as well.
There is no anonymous Web Push registration or device-discovery endpoint.
Unauthenticated requests return `401`; a role the caller does not hold returns
`403 forbidden`. Suspended or removed accounts get `403 account_suspended` or
`403 account_removed`.

A client's browser subscriptions are also deleted when a Super Admin sets the
account to `removed`, and when its deletion request is marked done. Suspension
keeps the subscription but nothing is sent until the account is active again.

## Delivery and privacy

Every durable notification eligible for the matching app also queues a row for
each eligible browser subscription in the **same** `notification_push_outbox`,
inside the notification's domain transaction. `save()` kicks its single-flight
worker after commit; the lifecycle tick remains the retry backstop. Web Push works
when FCM/APNs are disabled. A Web Push failure never fails its triggering mutation.
Native and browser destinations have independent attempts and outcomes.

The existing `deviceAcceptsNotification`, `notificationVisible`, and
`pushMessageFor` rules apply to browsers too: role/membership/order access,
`push: false`, deleted notifications, season suppression and upstream reminder
quiet windows are preserved. Delivery rechecks ownership and visibility from a
fresh snapshot per batch. Retries use the shared exponential backoff, eight-attempt
limit, five-minute lease and 48-hour outbox expiry. Each provider request has a
10-second timeout and a one-hour delivery TTL. HTTP 404/410 deletes the dead
subscription and cascades its outbox records. Other failures retain it for retry.

For `express_knock` and version 3 `printer_demand`, the provider `Topic` groups
pending pushes by shop and alert type. It is the first 32 base64url characters
of the SHA-256 digest of the native collapse key. These pushes also include a
top-level `tag` of `gridgo-desk:<topic>`. Pass it to `showNotification` to replace
an already displayed alert. Older workers can ignore it. Keep using
`data.notificationId` for navigation and as the fallback when `tag` is absent.

The encrypted JSON payload is:

```json
{
  "title": "GRIDGO update",
  "body": "Open GRIDGO for the latest update.",
  "data": {
    "notificationId": "notification_opaque_id",
    "type": "event_type",
    "orderId": "order_opaque_id",
    "at": "2026-10-16T00:00:00.000Z"
  },
  "url": "/supplier/jobs/order_opaque_id"
}
```

The example is a shop browser; a client browser differs only as described in
[Client website](#client-website).

`data` contains only the existing allowlist; absent fields are omitted. Ordinary
private events use fixed lock-screen copy, never customer names, payment amounts,
artwork or provider response bodies. Public announcement copy follows the existing
native-push policy. For a shop, `url` is `/supplier/jobs/<encoded orderId>` for order events, otherwise
`/supplier`; it is never a caller-controlled redirect. The service worker should display the notification
and focus/open this portal URL on click; authenticated portal navigation may use
the allowlisted identifiers. Always constrain click destinations to its own origin.

`web_push_subscriptions` stores private endpoints/keys and owner, role, User-Agent,
created/updated times, last success/failure times and a sanitized failure code.
It is separate from the route compatibility store, so unrelated domain saves
cannot overwrite delivery telemetry. `/health.push.webPush.status` reports
`configured` or `misconfigured`; it does not certify browser delivery. Native
`/ops/push/stats` reach aggregates remain device-token-only.

## Client website

A client browser receives the notices the client's phone app receives: order
updates, shop, rider and support chat, knock answers, calls, announcements to
clients or to everyone, and season notices that the phone fan-out created. The
same order, membership and expiry checks run again at send time, and the account
must be active. Review-data clients follow the same rules, with `[Review data]`
before the title. App-release notices and Google Play testing invitations are
never sent to a client browser.

Payload for the website service worker:

| Field | Value |
| --- | --- |
| `title`, `body` | Fixed private words, except announcements and season notices, which carry their public text. Never a name, address, price or file name. A knock answer names the shop on a phone; a browser shows `GRIDGO update`. |
| `data` | The same allowlist: `notificationId`, `type`, `orderId` when there is one, `at` |
| `url` | `/order/<encoded orderId>/details` when there is an `orderId`, otherwise `/alerts`. Always `/alerts` for a `group_` type, even with an `orderId`: only the host may open the group's order. |
| `tag` | Not sent for client notices. Use `data.notificationId` as the tag. |

There is no image. The service worker should call `showNotification` with `title`
and `body`, and on click focus or open `url` on its own origin. Accept only the two
shapes above and open `/alerts` for anything else. This also covers the minutes of
a deploy when the previous API image may send a client browser a `/supplier` path.
`/alerts` loads the full notice, with its group, chat or voucher link, from
`GET /notifications?role=client`. An incoming call uses a delivery TTL of zero, so
a closed browser never rings late.

Website steps:

1. `GET /web-push/public-key`, then `pushManager.subscribe` after the person taps.
2. `POST /web-push/subscribe` with `{ "subscription": <toJSON()> }`, again on each signed-in launch.
3. To turn alerts off, `POST /web-push/unsubscribe` with `{ "endpoint": "..." }`.
4. On sign-out, `POST /auth/logout` with `{ "webPushEndpoint": "..." }` before ending the Clerk session.

Any gateway in front of the website must pass these routes to the API.

## VAPID persistence and dependency

See [deployment](DEPLOYMENT.md#browser-web-push) for environment overrides,
automatic database-backed keys, backups and rotation. Migration
`1792058200000_web_push` must run before the API; no boot-time DDL is performed.
Migration `1797503400000_client_web_push` allows `app_role = 'client'`. The column
default stays `supplier`, so the previous API image keeps working after it runs.

`web-push` 3.6.7 is the additional direct runtime dependency approved for this
feature. It implements the interoperable VAPID signing and Web Push encryption
protocols ([upstream documentation](https://github.com/web-push-libs/web-push)),
avoiding custom cryptography. It is lockfile-pinned, pure JavaScript, and requires
no compiler or image changes. FCM continues using `node:crypto` and `fetch`.
