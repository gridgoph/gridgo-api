# GRIDGO API production deployment

Apply `1796019000000_express_display_gaps` before the Express display additions.
It adds default delivery-minimum and payment-gateway display settings with
database validation, preserving configured values and all historical money.
See [Express display fields](EXPRESS_API.md#delivery-minimum-and-additive-map-fields).

Apply `1795812000000_rider_commission_free` before deploying the rider incentive
API. It preserves historical payouts and records a permanent first-delivery
period per Clerk identity. The Super Admin setting `riderCommissionFreeEnabled`
defaults **off in production**; enable it only after the release owner approves
giving up GRIDGO's delivery commission. Explicit development/test environments
default on. Existing dates never restart when the setting changes. See
[Rider commission-free period](RIDER_COMMISSION_FREE_API.md).

Apply both shop-selection/invite migrations (`1795272000000` and
`1795272100000`) before deploying the shared-account shop release. The second
is required for older API processes to claim, revoke or replace newly issued
24-hour invites during a mixed-version deploy or rollback; issued deadlines and
consumption guards are preserved. See [Shop teams](SHOP_TEAM_API.md#validation-and-rollout).

After applying the session-observation migration, run
`npm run backfill:last-sign-ins` with the intended deployment database to recover
historical observations from GRIDGO's `staff.sign_in` audit evidence. The command
is idempotent and preserves newer timestamps; it does not contact Clerk. Accounts
without a sign-in audit stay unchanged. See [Clerk-only identity](../README.md#clerk-only-identity).

From the production compose directory, use the shipped API image and its database environment:

```bash
docker compose run --rm --no-deps api npm run backfill:last-sign-ins
```

Sessions already live at deploy may record their first post-deploy request rather than their original sign-in time.

This runbook is authoritative for the PostgreSQL 17 and Clerk-only production service at `gridgo-api.talasora.com`. CI builds and smoke-tests the image for each pull request into `main`, `dev` or an `fm/**` branch, each push to `main` and each manual run, but publishes to `ghcr.io/gridgoph/gridgo-api` (immutable `sha-...` plus `latest`) and invokes the server's restricted `api` deploy command only after a default-branch merge; feature-branch builds never push an image. CI never writes compose or secret files to the server.

The PostgreSQL/Clerk cutover starts from the captain-authorized empty state. Do not restore `store.json`, write a JSON importer, recreate demo users, or copy development Clerk credentials into production.

## 1. Services and private networks

`deploy/docker-compose.yml` defines:

- `gridgo-api` on `gridgo-edge` and private `gridgo-api-storage`;
- `gridgo-postgres` on `gridgo-api-storage` only, with no `ports` entry;
- `gridgo-minio` on the storage/edge networks, also with no host port;
- one-shot `migrate`, `seed`, and `minio-init` services.

The database files live only on the explicitly named volume `gridgo_postgres_data`. Replacing the API or PostgreSQL container does not replace the volume. PostgreSQL must never join `gridgo-edge` or receive a public/host port.

MinIO bytes remain on `gridgo_minio_data`. The database stores file metadata and private object keys, never blobs.

The API keeps idle HTTP connections open for 130 seconds and sets its headers
timeout to 135 seconds. Keep the upstream pool's idle timeout below 130 seconds
([Caddy defaults to two minutes](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#the-http-transport))
so Caddy retires sockets before the API closes them.

Caddy should stream `POST /files` to `gridgo-api:8787` without request buffering.
If Caddy applies a body limit on that route, set it above the API's 100,000,000-byte
multipart limit so Caddy can pass through the API's structured size refusals.
The public Cloudflare path budgets 100,000,000 bytes for the entire request body.
The API caps artwork and eligible proofs at 99,000,000 bytes to leave room for
multipart framing. See [File upload intake](STORAGE_API.md#post-files--streamed-upload).

The API image carries Alpine `fontconfig`, `font-urw-base35` and `font-dejavu`.
The image installs `deploy/99-gridgo-pdf-fonts.conf` so Helvetica/Arial resolve
to Nimbus Sans, Times to Nimbus Roman, Courier to Nimbus Mono PS, Symbol to
Standard Symbols PS and ZapfDingbats to D050000L. These URW substitutes preserve
standard PDF metrics, including bold/italic selection; DejaVu remains the
fallback for other families. Without installed substitutes, text can silently
disappear from artwork previews and prepared print PDFs while shapes remain.
Embedded fonts continue to use the document's own glyphs. CI installs the Ubuntu
equivalents (`fontconfig`, `fonts-urw-base35`, `fonts-dejavu-core`) and checks text
pixels in source pages, previews and prepared print pages inside the built image
as uid 1001 before publication. The image check asserts the family/style matches
and compares the non-embedded Helvetica fixture against an isolated URW-only
render, while embedded-font raster pixels remain independent of substitutes.

## 2. Required environment and secret files

Install four files beside the production compose file and set mode `0600`. Values below are placeholders, not deployable secrets.

`postgres.env` is read only by PostgreSQL:

```dotenv
POSTGRES_DB=gridgo
POSTGRES_USER=gridgo_api
POSTGRES_PASSWORD=<unique high-entropy database password>
```

`gridgo-api.env` is read by API/migrate/seed:

```dotenv
# Complete private container-network URL. URL-encode special password characters.
DATABASE_URL=postgresql://gridgo_api:<url-encoded-password>@gridgo-postgres:5432/gridgo

# Clerk Production instance. All are mandatory; never use Development sk_test_ here.
CLERK_SECRET_KEY=<production sk_live_ secret>
CLERK_ISSUER=https://<production-instance>.clerk.accounts.dev
CLERK_AUTHORIZED_PARTIES=https://<production-instance>.clerk.accounts.dev,https://gridgo-dash.talasora.com,<landing origin for the support desk>,<exact mobile parties>
# Signing secret for POST /webhooks/clerk (Svix). Required for dashboard name/email edits to reach GRIDGO without a shop opening the app.
CLERK_WEBHOOK_SIGNING_SECRET=whsec_<production signing secret>

# Bucket-scoped MinIO identity; must match minio.env.
MINIO_ACCESS_KEY=<bucket user>
MINIO_SECRET_KEY=<bucket secret>

# Optional. Enable only when the edge respects origin cache headers and
# revalidates on every reuse. See docs/STORAGE_API.md, Revalidated public catalogue photos.
# GRIDGO_CATALOG_MEDIA_ORIGIN=https://gridgo-api.talasora.com

# Optional public support desk (landing /support). Firstmate installs these
# after the API merge; they are not required to boot. Never put EMAIL_* in a
# VITE_* or public payload. The desk signs in with Clerk: the landing origin
# must be in CLERK_AUTHORIZED_PARTIES, and only these verified primary emails
# may read tickets and issue reports (empty = desk answers 503).
# EMAIL_USER=<gmail address>
# EMAIL_PASSWORD=<gmail app password>
# SUPPORT_DESK_ALLOWED_EMAILS=<comma-separated desk emails>
# EARLY_ACCESS_TEAM_EMAIL=<team inbox for new tester alerts; docs/EARLY_ACCESS_API.md>

# Optional Super Admin Tracker (docs/TRACKER_API.md). Empty token = the tracker
# answers 503 tracker_not_configured; nothing else is affected. The GitHub token
# is fine-grained with Issues read/write on the tracker repos and never reaches
# a browser. Empty repos = the five gridgoph/gridgo-{api,web,client,supplier,rider}.
# Empty firstmate token = the /firstmate/tracker routes answer 404.
GITHUB_TRACKER_TOKEN=
GITHUB_TRACKER_REPOS=
FIRSTMATE_TRACKER_TOKEN=
# Optional automated app releases (docs/RELEASE_ANNOUNCEMENTS_API.md).
# Same value as the RELEASE_ANNOUNCE_TOKEN repository secret in all three apps.
RELEASE_ANNOUNCE_TOKEN=
```

`minio.env` is read by MinIO and its initializer:

```dotenv
MINIO_ROOT_USER=<root user>
MINIO_ROOT_PASSWORD=<root password>
MINIO_ACCESS_KEY=<same bucket user as gridgo-api.env>
MINIO_SECRET_KEY=<same bucket secret as gridgo-api.env>
```

`fcm-service-account.json` is the Firebase service account for project `gridgo-c2ce9`. The compose file mounts it read-only at `/run/secrets/fcm-service-account.json`. It must be readable by uid/gid 1001 and must never be committed or printed.

Native APNs is optional and separate from the Firebase credential. To enable it, install a private `.p8` file readable by uid 1001, mount it read-only into the API container, and set `GRIDGO_APNS_KEY_FILE` to that container path in `gridgo-api.env`. Set `GRIDGO_APNS_KEY_ID` and `GRIDGO_APNS_TEAM_ID`, plus the bundle topics `GRIDGO_APNS_CLIENT_TOPIC`, `GRIDGO_APNS_SUPPLIER_TOPIC`, and `GRIDGO_APNS_RIDER_TOPIC` for the apps being served. `GRIDGO_APNS_TOPIC` is the fallback for registrations without a matching app role; a fresh anonymous registration has no app role. Without a matching/fallback topic, delivery reports `apns_topic_missing`. Set `GRIDGO_APNS_SANDBOX=true` only for development APNs tokens; the default is production. The committed compose file does not mount an APNs key automatically. Device provider selection is defined in [Operational Model v2](OPERATIONAL_MODEL_V2_API.md#device-registration-model).

Sign in with Apple account-deletion revocation requires a separate **Sign in with
Apple** P-256 `.p8` key from Apple Developer (an APNs key is insufficient). Set
these server-only variables in `gridgo-api.env`; never commit or print keys:

```dotenv
GRIDGO_APPLE_TEAM_ID=<Apple Developer Team ID>
GRIDGO_APPLE_KEY_ID=<Sign in with Apple key ID>
GRIDGO_APPLE_PRIVATE_KEY=<PEM private key with literal \n separators>
GRIDGO_APPLE_CLIENT_IDS=<client bundle ID>,<supplier bundle ID>,<rider bundle ID>
# Optional JSON overrides, keyed by exact bundle ID. Complete key pairs only.
GRIDGO_APPLE_SIGNING_KEYS={"ph.gridgo.supplier":{"keyId":"<supplier key ID>","privateKey":"<PEM with \n separators>"},"ph.gridgo.rider":{"keyId":"<rider key ID>","privateKey":"<PEM with \n separators>"}}
```

Use the exact native iOS bundle IDs configured in Apple Developer and Clerk,
without a Team ID prefix or web Services ID. The apps do not need to share one
Sign in with Apple primary group: configure each bundle's key for its existing
Apple group. `GRIDGO_APPLE_KEY_ID`/`GRIDGO_APPLE_PRIVATE_KEY` are the default
pair; `GRIDGO_APPLE_SIGNING_KEYS` optionally overrides the **whole pair** for
each named bundle. An incomplete/invalid override fails for that app rather
than mixing its fields with the default. The default may be empty when every
served bundle has its own override. Only the requested app's pair is validated;
an unavailable pair for one bundle returns `503 apple_revocation_not_configured`
for that app while other configured apps keep working. Invalid JSON/non-object
override configuration is a global configuration error. All keys use the same
`GRIDGO_APPLE_TEAM_ID`. PEM strings may use JSON `\n` escapes or literal `\\n`
separators. Keep the secret JSON on one line in the env file (single-quote the
value when needed to preserve JSON escaping), and never place it in app config.

Validate that each app's native subject matches that user's verified Clerk Apple
external account in the intended instance. Separate signing keys do not translate
Apple subjects across groups; never fall back to email. Changing developer teams
requires Apple's identity migration procedure.

Migration `1792539400000` must run before serving this release. Missing/invalid
configuration leaves startup and deletion-request filing available; revocation
returns `503 apple_revocation_not_configured`. Existing completed revocation
retries can still return their stored result. No Apple token values are persisted.
Allow outbound HTTPS to `appleid.apple.com` for keys, token exchange and revocation.
`GRIDGO_APPLE_API_URL` is exclusively a `NODE_ENV=test` loopback mock override;
leave it unset in real deployments. Apps must implement the follow-up flow in
[Apple revocation API](APPLE_REVOCATION_API.md) before App Store submission;
deploying this API alone does not update their deletion screens.

`/health` keeps the FCM report at `push` and adds the separate APNs report at `push.apns`. Each may report `configured`, `disabled`, or `misconfigured`; FCM also reports `available` after successful delivery or `unavailable` after provider/transport failures. `configured` therefore means "credential parsed, nothing sent by this process yet"; FCM spells that out with `sentSinceBoot: false`, `bootedAt`, per-process `sinceBoot: {accepted, pruned, failed}` counters, `lastAcceptedAt`, `lastFailureAt`/`lastFailureCode`, and `lastValidatedAt` (the stale-token sweep's last accepted dry run, which proves the credential before any real push). These reset on every deploy; the durable history is [`GET /ops/push/stats`](OPERATIONAL_MODEL_V2_API.md#get-opspushstats). The top-level push status is not an aggregate: FCM can be disabled while APNs is configured. APNs `configured` confirms key parsing, not topic validity or physical delivery. Runtime topic/provider errors are recorded on claimed-device outbox attempts; see [Realtime events](REALTIME_EVENTS.md#delivery-durability-and-scope) for retry and expiry behavior.

Configuration fixed in compose includes `NODE_ENV`, `HOST`, `PORT`, exact dashboard CORS origin, private/public MinIO origins, bucket, region, TTL, and upload timeout. Optional runtime tuning variables belong in `gridgo-api.env` only when needed:

```dotenv
DATABASE_POOL_MAX=10
DATABASE_CONNECT_TIMEOUT_MS=5000
DATABASE_IDLE_TIMEOUT_MS=30000
# Stale push-token sweep cadence; 0 disables it.
GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS=3600000
# Keep OFF until production dry-run counts are reviewed (docs/STORAGE_API.md).
GRIDGO_FILE_RETENTION_DELETE_ENABLED=false
```

Local `.env` also uses `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PORT`, and a loopback `DATABASE_URL`. `POSTGRES_PORT` is intentionally local-only; production has no database port mapping.

The support desk uses only Clerk sessions and `SUPPORT_DESK_ALLOWED_EMAILS`. Remove retired desk username/password/JWT-secret settings from deployment configuration; startup never seeds a password desk administrator. The legacy `support_admins` table remains unused for schema compatibility.

There is no `AUTH_MODE`, `STORE_PATH`, demo password, `GRIDGO_*_PASSWORD`, or local session configuration. Leaving one of the required Clerk/database values out makes the process refuse before listening; errors name variable names but never values.

Apply migration `1795274000000_early_access_apps` before deploying the per-app
early-access API or website form. It defaults existing sign-ups to `customer`
and retains consent/grant history. Shop grants use the existing supplier Play
settings (`app=supplier`, default opt-in URL ending in `ph.gridgo.supplier`).
Optional automatic Group enrollment reuses `PLAY_TESTER_GROUP_SUPPLIER` and the
three `PLAY_TESTER_GOOGLE_*` credentials; empty configuration keeps manual staff
enrollment. Shop iPhone requests are notify-only and cannot be granted.

Shop early access is server-disabled by default (`shopEarlyAccessEnabled=false`,
including a missing setting). The checked-in compose runs one stable `gridgo-api`
container; its Node process owns the early-access mail worker. There is no separate
worker service. The old API can still run while the migration one-shot completes.
Deploy first, confirm `/health.commit` and replacement of that API container,
confirm no old replica/ad-hoc API/mail process uses the database, then let Super
Admin enable the flag with `PATCH /settings` using current `expectedVersion` and
a reason. Customer early access stays open throughout.

Before rollback below this release, disable shop early access and require no
ungranted shop rows. Granted shop rows also break old email-only customer reads,
so an old binary is safe only with no shop rows or shop mail intents at all.
Never delete consent/history for rollback; once shop data exists, keep app-aware
code and roll forward or use a customer-scoped compatibility release. Keep the
new worker for already queued mail even after disabling the flag. Repeating a
new-code shop grant repairs an unscoped legacy grant with an audited supplier
link and one corrective mail; do this only after old processes are gone.
See [Early access](EARLY_ACCESS_API.md) for the website/desk contract, activation
handshake and repair semantics.

## 3. Clean cutover procedure

Firstmate supplies production values and performs these steps during the cutover window. This repository task does not execute them.

1. Copy the reviewed `deploy/docker-compose.yml` to `~/gridgo/api/docker-compose.yml`. A merge does not copy it.
2. Install the four secret files above with correct ownership/mode.
3. Pull the reviewed image and PostgreSQL 17 image. The MinIO and `mc` images are GRIDGO's own private `ghcr.io/gridgoph/{minio,mc}` packages pinned by digest (`docs/STORAGE_API.md#minio-images`); they need the same GHCR login as the API image.
4. Start only PostgreSQL and wait for its healthcheck.
5. Run all ordered forward migrations.
6. Run the idempotent reference seed.
7. Create/sign into the first identity in the Clerk Production instance and bootstrap it once as Super Admin.
8. Start MinIO/init and the API, then verify health and browser boundaries.

Representative operator commands from `~/gridgo/api`:

```bash
docker compose pull api migrate seed postgres
docker compose up -d postgres
docker compose run --rm migrate
docker compose run --rm seed
docker compose run --rm --no-deps api npm run bootstrap-admin -- --clerk-user-id user_...
docker compose up -d --remove-orphans
```

The seed inserts only catalog, the four-category taxonomy, zones, and operational settings. It creates no user, supplier service, order, file, payment, credit, claim, issue, audit, notification, ping, escalation, proof, or device registration.

Production compose contains no `seed-dev` service. Development seed entry points
refuse production mode, missing environment declarations, and live Clerk keys
before any external access. Never override these checks to populate production.
Migration `1791158400000` retires four fixed sample identities only when they have
no order or money history; read [the retirement preflight and verification](DEMO_SHOP_RETIREMENT.md)
before promoting that migration. Installing the updated compose remains an
operator step because CI does not copy it to the server.

Do not run bootstrap until the Clerk user ID and instance are independently checked. The command succeeds only while no `ops_admin` or `super_admin` exists, records an audit entry plus an immutable completion row, and then closes permanently even if roles later change. This one-time CLI bootstrap is the only first-administrator path: there is no HTTP bootstrap route and no redeemable bootstrap token.

## 4. Identity and role operations

Every authenticated request verifies a Clerk session JWT against the configured secret/JWK, exact issuer, and authorized-party allowlist. `users.clerk_user_id` is unique. Ordinary routes return `401` for a verified but unmapped Clerk subject.

`POST /auth/clerk/activate` is the client-only first-use provisioning path. It loads the Clerk user and creates `role=client`; its body cannot choose a role and it never merges identities by email. Fixed supplier and rider enrollment routes are the only self-service role-application paths, hard-code the membership selected by their URL, and require `Idempotency-Key`. The database role is authoritative and no `gridgo_role` token/public-metadata value grants access. Exact enrollment methods and bodies are owned by `docs/OPERATIONAL_MODEL_V2_API.md`.

Identity onboarding is:

1. create or invite the identity through Clerk;
2. have a client call `/auth/clerk/activate`, or have a supplier/rider call the matching fixed enrollment route; an already-mapped identity keeps its existing memberships;
3. have a rider attach the five required documents, accept the document privacy consent and explicitly submit the pending case (apply `1795793000000_rider_document_review` before deploying the rider onboarding API; existing approved riders retain their work eligibility);
4. Operations completes supplier/rider verification before matching or dispatch; apart from the first-administrator CLI bootstrap, Operations and administrator memberships still require audited assignment through `PATCH /users/:id/role`.

`POST /auth/login` and `/auth/signup` are gone. Mobile/dashboard clients must send their Clerk JWT directly. `POST /auth/logout` only releases a named phone registration; the client terminates its Clerk session using the Clerk SDK.

## 5. Migrations and releases

Migrations are ordered files under `migrations/` and run through `node-pg-migrate`:

```bash
npm run migrate
```

`npm run migrate` passes `--no-check-order`. Work merged to `main` ahead of `dev` can apply a later-dated migration first (production applied `1792058200000_web_push` before nine earlier-dated `dev` migrations), and the default order check would then refuse every pending older file. Each migration must therefore stay independent of later-dated migrations that may have been applied before it.

The API never executes DDL at boot. It checks database connectivity and the migrated `platform_settings` table before listening. A missing schema produces a specific instruction to run migrations.

Every deployment runs `migrate` and `seed` before API start through compose dependencies. Forward migrations must be compatible with the image being deployed. Roll back application code by pinning `GRIDGO_API_TAG` to a prior immutable `sha-...` tag only when that image understands the already-forward database schema; database rollback requires a tested backup restore, not a down migration guess.

Migration `1796490000000_supplier_service_stops` creates and backfills
`supplier_service_stops`, one Ask price stop per shop that has a suspended line
now, or a staff suspension with no later staff reinstatement of that shop:
a line suspension or account suspension on record, an account-suspension tag
never restored, or a shop change to a line its audit snapshot records as
suspended (which recovers a legacy verification suspension of a line the shop
has since deleted). It reads plainly, adds
its only lock on `users` (the foreign key) last, just before commit, and bounds
every lock wait with a 5 s `lock_timeout`; if it times out, rerun `migrate`.

The old server keeps serving while the migration runs, and the suspensions it
writes have no stop record. One that is still in place is covered at once,
because Ask price treats any suspended line as a stop. One the shop undoes
through the old server before the new one serves is caught by a second
backfill run. After `/health.commit` shows the new release and no old API
container remains, run from the production compose directory:

```bash
docker compose run --rm --no-deps api npm run backfill:service-stops
```

It prints `{"stopsWritten":n}`. It is idempotent: it adds a stop for a shop
without one and reopens a cleared stop only on a staff suspension after that
clear, never on a shop's own edit, move or deletion (a derived stop is always
timed by the recorded staff suspension; evidence with no recorded time gets
the epoch as an unknown, earliest time, so it blocks only a shop with no staff
clearance on record); it never clears or rewrites a held stop. Keep both Ask price switches
off until this rerun is done.

## 6. Durability and transaction model

All HTTP mutations run in PostgreSQL transactions. A transaction-scoped advisory lock serializes route-compatible object-graph mutations across API processes. Order transitions, payment confirmation/rejection, payout milestone movement, final payout release, credits, claims, and issue-created holds commit with their audit/notification rows or roll back together.

Push/SSE durability and after-commit delivery follow [Realtime events](REALTIME_EVENTS.md#delivery-durability-and-scope). Apply the notification outbox and `device_token_checks` forward migrations before starting this version; startup never creates them.

CI's image smoke test creates a named PostgreSQL volume, migrates/seeds it, writes a marker, replaces the API container, proves the marker through the API, recreates the PostgreSQL container on the same volume, and proves the marker again. Do not weaken or remove this test.

## 7. Health verification

```bash
curl -fsS https://gridgo-api.talasora.com/health | jq
```

Required fields:

- `ok: true`;
- `commit` equals the merged Git SHA and `builtAt` is present;
- `database.status: "available"`;
- `storage.status: "available"` after MinIO initialization;
- inspect FCM and APNs health independently as described in §2; neither report certifies physical handset delivery.

The database failure state is visible even when SQL-backed route loading is impossible because `/health` checks it independently. The container healthcheck fails when `ok` is false.

Verify exact CORS behavior:

```bash
curl -si -H 'Origin: https://gridgo-dash.talasora.com' https://gridgo-api.talasora.com/health
curl -si -H 'Origin: https://not-gridgo.example' https://gridgo-api.talasora.com/health
```

The first response echoes the dashboard origin; the second is `403 origin_not_allowed`.

### Checkout amount check

This release makes `cart.version` cover the amounts a client was shown
(`docs/ORDER_MATCH_API.md`, "The approved amounts are the ones placed"). No migration.

- **At the deploy:** a client with a basket already open is asked to approve once more, even if
  no price moved. The app reads the basket again and the next approval works.
- **Before relying on it:** no old API container may remain. An old process still accepts an
  approval without comparing amounts, and clients that reach both versions can be asked
  repeatedly. Check `/health.commit` and that the old container has stopped.
- **Rollback:** redeploy the earlier image; the data needs nothing. The amount check stops, the new
  expected amounts are ignored, and each open basket is asked to approve once more.

### Request correlation

The API echoes a caller's UUID or 32-character hexadecimal `X-Request-Id`.
It generates a UUID for missing or invalid values. Send the same opaque ID
through the client and proxy and use `request_id` to find the API log entry.
Logs use fixed route names or templates and record timings, status and whether
the response closed early. Order, dispatch, file and shop board identifiers
use `:id` even for word-shaped IDs. The fallback template masks segments
outside the lowercase letter and hyphen convention. The query string is
omitted and paths deeper than eight segments log as `/:other`.
Group `POST /orders/:id/transition` by the optional `transition` field to
separate shop acceptance (`supplier_accepted` or `payment_authorized`), `production`, `supplier_self_qc`
and `ready_for_dispatch`. This is the requested step, so check status for
success. For `GET /notifications/stream` the elapsed time includes the open
connection. Use phase timings for setup and measure event delivery separately.

A request that loaded the complete store (every table, rather than its own
targeted rows) adds `full=<n> cached=<n>` after the timings: how many complete
loads it made, and how many of those the complete-store cache answered without
reading the tables again. Only read-only Repeatable Read request snapshots use
that cache; a mutation (READ COMMITTED) always reads the tables live. It is
keyed by PostgreSQL's MVCC snapshot, so any committed row change, from any
process, makes the next complete load read again (`src/postgres-store.js`,
`completeRowCache`). A cache hit still decodes and hydrates a private store. Count
`full - cached` for actual complete database reads, including locked writes.
A full read right after a write is expected.

`TRUNCATE` and table-rewriting `ALTER TABLE` are not MVCC-safe, so a request
snapshot that began before such a commit could be answered with rows the table
no longer holds. Ordinary deployments are unaffected: they run `migrate` and
then replace the API container, which starts with an empty cache. For such
maintenance against a long-running API, set `GRIDGO_COMPLETE_STORE_CACHE=off`
in `gridgo-api.env` and recreate the API first, or recreate the API right after
the DDL commits. Any other value leaves the cache on.

`GET /dispatch/offers` lines end with three more fields:
`caller=<8 hex>` (the first 8 hex characters of SHA-256 of the caller's user
id: it joins one caller's reads and names no one), `offers=<n>` (offers in
the answer), and `offers_not_returned=<n>` (the caller's live offered
reservations that the read loaded but did not answer). They are counted from
rows the read already loaded, with no extra query. A rider whose app shows no
card while `offers=1` was answered points at the app; `offers=0` with
`offers_not_returned` above zero points at server visibility.

To find a user's tag, run this in PostgreSQL:
`SELECT left(encode(sha256(convert_to(id, 'UTF8')), 'hex'), 8) FROM users WHERE id = '…';`.
The tag is 32 bits, so two users can share one (about a 1% chance somewhere
among ten thousand users): use it to join one rider's reads in a known time
window, not as an identity.

`Server-Timing` reports milliseconds through the first response headers.
`auth` covers verification and authorization preparation, `pool` and `lock`
cover transaction connection checkout and advisory lock acquisition, `load`
and `save` cover store work, and `commit` covers SQL commits. Load and save
can include transaction phases. `work` is the remaining time, including
body parsing, routing, projection and signing. The log's total measures
through response finish or early close. Deferred operations after headers
are outside the header timings. Allowed browser origins can use both headers.

## 8. PostgreSQL backup

Back up PostgreSQL and MinIO together closely enough to meet the captain's recovery-point objective. A database file-metadata record without its matching object (or vice versa) requires reconciliation.

Create a custom-format logical backup without printing credentials:

```bash
install -m 700 -d ~/gridgo/backups
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_path="$HOME/gridgo/backups/gridgo-${stamp}.dump"
docker exec gridgo-postgres pg_dump -U gridgo_api -d gridgo -Fc > "$backup_path"
chmod 600 "$backup_path"
```

Back up the MinIO volume using the coordinated procedure for that host, encrypt both artifacts, copy them off-host, and retain multiple dated sets. Test restores regularly.

For a volume-level PostgreSQL backup, stop API writers and PostgreSQL cleanly first. Never archive live PostgreSQL data files from a running container as though they were ordinary files.

## 9. Restore drill

Restore only into an empty isolated PostgreSQL 17 database first:

1. create a new empty database/volume;
2. run `pg_restore --clean --if-exists --no-owner` against it;
3. restore the matching MinIO backup;
4. point an isolated API container at the restored database;
5. verify `/health`, authenticated role boundaries, a known order/payment/payout, and a signed file download;
6. promote the restored volume only after captain approval.

Example inside an isolated PostgreSQL container:

```bash
pg_restore -U gridgo_api -d gridgo --clean --if-exists --no-owner /backup/gridgo.dump
```

A production restore is destructive. Confirm the exact target container/database and retain the pre-restore backup before proceeding.

## 10. Credential rotation

- Database password: schedule downtime, update `postgres.env` and the complete URL-encoded `DATABASE_URL` in `gridgo-api.env`, rotate the PostgreSQL role password, then recreate migrate/seed/API. Never log the URL.
- Clerk secret: rotate in the matching Clerk Production instance, replace only `CLERK_SECRET_KEY`, and recreate API/migrate/seed as applicable. Issuer/authorized parties must remain matched to the same instance.
- MinIO bucket credentials: create/attach the new bucket user first, update both env files, recreate API, verify file operations, then revoke the old user.
- FCM service account: replace the mode-0600 file atomically and recreate API; missing/broken push configuration does not block database/API startup.

## 11. Capacity and future geography

Money is `BIGINT` minor units and application writes are checked against JavaScript's safe integer range. Location/pickup/dropoff columns are `DOUBLE PRECISION` with coordinate constraints. Current SQL queries filter pings by `order_id` and time; no spatial index is justified. Introduce PostGIS only with a forward migration when matching requires database-side radius/nearest-neighbor queries.

## Organization email verification

Organization applications require `EMAIL_USER` and `EMAIL_PASSWORD` for one-time email codes. Without them, the request-code endpoint returns `503 organization_email_not_configured`; other API routes remain available. Apply migration `1791504000000` before deploying this API. Roll out the client/dashboard checklist consumers together: old name-only applications can no longer be submitted or newly approved. See [Organization accounts](ORGANIZATION_ACCOUNTS_API.md) for the request bodies and legacy-account upgrade path.

## Optional voice relay (coturn)

[Voice calls](CALLS_API.md) work without a paid calling provider. For reliable
carrier/NAT traversal, an operator can install a self-hosted TURN relay. This
repository only supplies the **disabled-by-default** `calls` compose profile;
normal deploys never start coturn. No production ports or services are changed
by the API release. Audio is encrypted WebRTC traffic; the API stores no audio.

The optional service uses the upstream
[coturn 4.18.0-r0 image](https://github.com/coturn/coturn/releases/tag/docker%2F4.18.0-r0).
It joins only its own `turn-edge` network, never `gridgo-api-storage` or the proxy
network. The operator must review host capacity/bandwidth and firewall policy,
choose DNS/public IP, install a TLS certificate and pin the reviewed image digest
before enabling it. Do not enable the profile as a side effect of migration.

Install a mode-0600 `turnserver.conf` beside production compose, readable by the
container's service user, and `turn-certs/fullchain.pem` / `turn-certs/privkey.pem`.
Example configuration (replace every placeholder):

```ini
listening-port=3478
tls-listening-port=5349
min-port=49160
max-port=49200
realm=turn.example.test
server-name=turn.example.test
external-ip=<public IPv4 address>
use-auth-secret
static-auth-secret=<high entropy shared secret>
fingerprint
cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
no-tcp-relay
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
user-quota=4
total-quota=100
max-bps=64000
bps-capacity=6400000
log-file=stdout
simple-log
```

Address exclusions use `denied-peer-ip`; loopback is denied by default. Do not enable `no-auth`,
loopback peers, `server-relay`, web admin or the CLI. Keep TURN logs restricted;
they can contain network addresses. The example quotas need capacity review.

API `gridgo-api.env` must contain matching configuration:

```dotenv
STUN_URLS=stun:turn.example.test:3478
TURN_URLS=turn:turn.example.test:3478?transport=udp,turn:turn.example.test:3478?transport=tcp,turns:turn.example.test:5349?transport=tcp
TURN_SHARED_SECRET=<same high entropy shared secret>
TURN_CREDENTIAL_TTL_SECONDS=600
```

The profile declares 3478 UDP/TCP, 5349 TCP, and UDP relay range 49160–49200.
An operator must authorize these exposures explicitly, align firewall/NAT rules
and the external address, and then use `docker compose --profile calls up -d coturn`.
Port mappings preserve the relay range. Certificate renewal requires coturn to
reload/restart as an operator action. Keep API/TURN clocks synchronized for
expiry checks. Secret rotation must update both sides together; it invalidates
new uses of previously issued credentials.

Before releasing app call buttons, use two physical phones across Wi-Fi and
mobile data, force relay transport for one test, and verify audio, expiry,
authentication refusal, cancellation, timeout/missed push, app background/resume,
reassignment and hangup at pickup/delivery. Test IPv6/carrier combinations used
by riders. STUN-only operation is an explicit degraded mode and cannot prove
carrier connectivity. This backend task does not perform that production rollout.

## Online extras on cash orders

Apply migration `1797529600000_cash_order_extra_payouts` before deploying. It only
lets an extra's payout be recorded on a cash order after the handover; the running
version never writes such a row, so it is safe to apply first. Without it, recording
such a transfer fails and rolls back. After the deploy, the next balance update adds
past confirmed extras to the shops' owed balances.

## Browser Web Push

Apply migrations `1792058200000_web_push` and `1797503400000_client_web_push` before deploying. With **all three** VAPID
variables absent, the API generates one P-256 VAPID pair under the domain advisory
lock and persists it in PostgreSQL `web_push_vapid`. Concurrent starts and later
container replacements reuse that row. The fallback subject is
`https://gridgo-api.talasora.com`. This needs no new server secret file, compose
change, Firebase setup, or APNs key. Only data is initialized at boot, never schema.

Operators may instead supply a complete explicit configuration in `gridgo-api.env`:

```dotenv
VAPID_PUBLIC_KEY=<base64url public key>
VAPID_PRIVATE_KEY=<base64url private key>
VAPID_SUBJECT=mailto:<operator-contact-address>
```

The complete environment triple takes precedence over the database. Partial,
invalid, or mismatched configuration disables Web Push and makes its registration
and public-key routes return `503 web_push_unavailable`; it does not rotate or
replace the database key, disable native push, or prevent API startup. Check
`/health.push.webPush.status` independently of FCM/APNs. `configured` means keys are
loaded, not that a browser has received a notification.

The database VAPID private key and browser endpoint/auth keys are secrets: retain
them in protected encrypted PostgreSQL backups and never expose them to clients,
logs or analytics. A database restore must retain this key row to keep existing
subscriptions usable. To move to environment-managed credentials without breaking
subscriptions, securely transfer the existing key pair and subject through the
operator's secret-management procedure. Changing the key pair requires browsers
to unsubscribe and subscribe again with the newly returned public key; switching
back from environment keys to a different stored pair has the same consequence.
Do not delete the key row on deploy or seed.

The supplier portal and client website origins must already be in `CLERK_AUTHORIZED_PARTIES` and the
API CORS allowlist. In production the portal uses HTTPS; the portal release
supplies its service worker, manifest, explicit permission action, and iPhone
Home Screen install instructions. Allow outbound HTTPS to Apple, Google, Mozilla
and Windows browser push services. Browser subscription lifecycle, logout cleanup,
payload/click contract and endpoint restrictions are in [Web Push API](WEB_PUSH_API.md).

## Scheduling release 1

Apply `1792417000000_scheduling_tiers` before deploying the API. It adds optional cart tier selection and immutable order tier snapshots; no live promise or fee is rewritten. [Scheduling](SCHEDULING_API.md) documents the additive app contract and existing Super Admin settings path.

## Scheduling release 2

Apply `1792501000000_production_time_choice` before the companion shop editors.
It converts usable Express listing durations to exact hours and adds persisted
production-time confirmation reasons; orders, jobs, snapshots and listed tier
prices are unchanged. Check the reminder queue through
`GET /ops/catalog-items?productionTimeReview=required`. The additive editor,
shared-calendar preview and shop-scoped bulk contract are in
[Scheduling](SCHEDULING_API.md#release-2-one-production-time-question).
Also apply `1792501100000_production_time_review_evidence`. It repairs reminder
classification on databases that already applied the initial conversion,
without replaying that conversion or changing orders/prices. Older correction
audits without historical day-length evidence are conservatively flagged;
the scheduling contract documents those cases and confirmed-reminder preservation.

The repair also covers inherited Express listings whose original mode was lost:
pre-release listing audit provenance is preferred; otherwise matching service
correction evidence plus the converted row shape triggers conservative review.
Duration confirmations now carry an explicit audit marker even for unchanged
legacy saves. Older Express-only audit differences are not confirmations; proven
reason clearing remains protected. Historical empty audit details cannot prove
an unchanged save's intent (see `docs/SCHEDULING_API.md`).

## Targeted read indexes and interrupted builds

Migration `1793275200000_client_bootstrap_reads` builds five indexes with
individual `CREATE INDEX CONCURRENTLY IF NOT EXISTS` commands. Migration
`1793600000000_production_sweep_reads` builds two more the same way:
`notifications_order_type_idx` and `file_references_reference_id_idx`.
Migration `1793847000000_saved_library_reads` adds `files_saved_library_idx`
for the existing 50-file My files page; `1793847100000_saved_library_quota` adds
`files_saved_quota_idx` for its saved/reserved-byte aggregate. Both use the same
concurrent build procedure. Migration `1793892000000_operations_queue_reads`
adds `claims_status_idx`, `issues_status_idx`, `issues_client_idx`,
`escalations_order_idx` and `orders_arrived_packed_idx` through individual
concurrent builds for filtered Operations queues and packed-arrival counts.
Migration `1794157000000_order_removal_history_indexes` adds
`credit_ledger_order_refs_idx`, `voucher_reservations_order_refs_idx`,
`voucher_redemptions_order_refs_idx` and `voucher_ledger_order_refs_idx` with the
same concurrent procedure. These GIN `jsonb_path_ops` indexes support batched
order-reference containment on Super Admin detail/list reads without scanning
unrelated financial history; no retained snapshot is rewritten.
Migration `1794173000000_staff_desk_reads` adds the catalogue staff-page,
service-owner, assignment/latest-fix, received-sample and reschedule/hub-desk
indexes. `1794173100000_staff_retention_reads` adds the private announcement
image-reference lookup. Both use the same individual concurrent build procedure.
Migration `1794173200000_staff_cursor_collation` adds the ICU comparison used
only for opaque staff-catalogue cursors containing non-identifier characters;
normal generated-ID cursors retain the existing page index/collation.
`1794173300000_staff_report_reads` concurrently adds the pricing date-range
and monthly-completion candidate indexes.
Migration `1794180600000_scoped_save_positions` creates transactional collection
counts for exact audit/inbox append ordinals and conservative order/file/inbox
layout health. Its initial counts run once under the domain lock and table locks; statement triggers
maintain them for inserts, updates, deletes and truncates, including bulk
statements. Logical order removals adjust the visible inbox count and invalidate
the order/inbox layout markers. `1794180610000_review_payment_normalization` marks old
review order/basket payments as simulated (and confirmed review payments with
`confirmationSource: review_data`); amounts, statuses and snapshots are retained.
`1794180620000_scoped_save_queries` builds the confirmed-payment reference/proof,
unusual-reference fallback, pending pin, approved catalogue family, approved-fault and pending-colour probe
indexes individually with the same concurrent procedure. These migrations must
precede the scoped matching/cart-line release; boot never repairs their schema
or data. Checkout retains the full compatibility writer. See
[Scoped saves](SCOPED_SAVES.md) for the approved maintenance timing change.
`1794186800000_production_normalization_pending` adds the singleton normalization
invalidation marker and statement triggers on its seven source tables. It takes
the domain lock and initializes the marker dirty, so existing compatibility
duration corrections run through the next full audited request or the one-second
upkeep sweep. Only a complete synchronized writer clears it. Apply this migration
before the revised scoped-save code; it adds no index or new duration formula.
Migration `1796188800000_shop_profile_duration_invalidation` keeps the profile
trigger focused on changes that can affect duration, including the calendar.
Migration `1796188900000_checkout_home_work_read` builds the Home Express order
event index concurrently. It supports the checkout preflight's weekly acceptance
count even when a job has since changed shops. Use the interrupted index-build
procedure above if `orders_express_events_checkout_idx` is invalid.
Migration `1794190500000_staff_list_pages` adds the opt-in staff list keyset/filter
indexes with the same individual concurrent build procedure. See
[staff pagination](STAFF_LIST_PAGINATION_API.md) for route coverage and legacy compatibility.
Migration `1794217000000_reschedule_request_counts` initializes exact per-shop/global
reschedule totals once under the domain lock and order/removal table locks.
Transition-table triggers maintain insert/update deltas per statement; deletion,
logical removal and truncate triggers preserve visibility and rollback semantics.
`1794217010000_mixed_list_pages`, `1794217020000_aggregate_page_indexes`,
`1794217030000_colour_worker_reads` and `1794217040000_ranking_clock_reads`
add individual concurrent indexes for mixed lists, aggregate pages, finished-order
clock summaries and selected colour-source/cart-reference probes. Basket
page indexes are partial so unpaged queries retain their legacy enumeration.
Apply all five before this release; no schema repair occurs at boot.
Apply `npm run migrate` (node-pg-migrate up) to the dev database after merge and before running this API release.
`pgm.noTransaction()` makes node-pg-migrate leave its default single transaction
for these migrations only. Earlier migrations and completed index builds can
therefore remain committed if a later build fails. HTTP mutation transactions,
advisory locks, audit and notification commits are unchanged.
The existing unique partial `voucher_one_reservation` index already supports
reserved-voucher queries; the order-reference GIN indexes serve a separate lookup.

A cancelled concurrent build can leave an invalid index. `IF NOT EXISTS` only
checks its name and does not repair it. Before retrying an interrupted run,
ensure that failed migrator has exited, then run this recovery as the database
owner. Keep psql autocommit enabled: no `BEGIN` or `--single-transaction`.
`\gexec` executes each generated rebuild as a separate top-level command.
The rebuild also works if an earlier retry already recorded the migration while
skipping an invalid index. See [PostgreSQL concurrent index recovery](https://www.postgresql.org/docs/17/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY).

```sh
docker exec -i gridgo-postgres psql -X -v ON_ERROR_STOP=1 -U gridgo_api -d gridgo <<'SQL'
SELECT c.relname, i.indisvalid, i.indisready
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname IN (
  'users_bootstrap_email_idx', 'users_bootstrap_unusual_email_idx',
  'tester_invites_unmatched_idx', 'promotion_invites_pending_idx',
  'promotion_invites_client_idx', 'notifications_order_type_idx',
  'file_references_reference_id_idx', 'files_saved_library_idx', 'files_saved_quota_idx',
  'claims_status_idx', 'issues_status_idx', 'issues_client_idx',
  'escalations_order_idx', 'orders_arrived_packed_idx',
  'credit_ledger_order_refs_idx', 'voucher_reservations_order_refs_idx',
  'voucher_redemptions_order_refs_idx', 'voucher_ledger_order_refs_idx',
  'catalog_staff_page_idx', 'supplier_services_owner_idx',
  'location_pings_assignment_latest_idx', 'location_pings_received_samples_idx',
  'orders_reschedule_desk_idx', 'orders_hub_escalation_desk_idx',
  'orders_hub_unclaimed_desk_idx', 'notifications_image_reference_idx',
  'orders_pricing_created_idx', 'orders_pricing_completed_idx', 'orders_pricing_timeline_idx',
  'payments_save_reference_idx', 'payments_save_proof_idx', 'payments_save_unusual_idx',
  'pin_save_reference_idx', 'pin_save_unusual_idx', 'orders_save_pending_pin_idx',
  'files_save_pending_colour_idx', 'issues_save_fault_idx', 'catalog_save_approved_family_idx',
  'staff_profiles_page_idx', 'staff_invites_page_idx',
  'staff_roles_page_idx', 'voucher_campaigns_page_idx',
  'vouchers_client_page_idx', 'vouchers_client_status_page_idx',
  'orders_hub_escalation_page_idx', 'orders_hub_unclaimed_page_idx',
  'production_lapses_page_idx', 'supplier_services_page_idx',
  'supplier_services_owner_page_idx', 'supplier_services_state_page_idx',
  'supplier_services_owner_state_page_idx', 'supplier_profiles_page_idx',
  'orders_reschedule_page_idx', 'orders_reschedule_filter_page_idx',
  'refund_requests_page_idx', 'refund_requests_status_page_idx',
  'users_page_idx', 'memberships_role_page_idx',
  'claims_page_idx', 'claims_status_page_idx',
  'escalations_page_idx', 'escalations_status_page_idx',
  'season_windows_page_idx',
  'vouchers_client_expiry_idx', 'orders_reschedule_supplier_page_idx',
  'orders_reschedule_status_page_idx', 'refund_requests_client_page_idx', 'orders_reschedule_count_idx',
  'orders_mixed_page_idx',
  'orders_client_id_mixed_page_idx',
  'orders_supplier_id_mixed_page_idx',
  'orders_rider_id_mixed_page_idx',
  'orders_review_data_mixed_page_idx',
  'baskets_mixed_page_idx',
  'baskets_client_id_mixed_page_idx',
  'issues_mixed_page_idx',
  'issues_client_id_mixed_page_idx',
  'issues_order_id_mixed_page_idx',
  'issues_status_mixed_page_idx',
  'credits_mixed_page_idx',
  'credits_user_id_mixed_page_idx',
  'performance_history_page_idx',
  'performance_no_fault_context_idx',
  'promotion_invites_history_page_idx',
  'promotion_claims_history_page_idx',
  'ranking_review_totals_idx',
  'ranking_listing_prices_idx',
  'files_pending_colour_position_idx',
  'cart_lines_artwork_source_idx',
  'cart_lines_artwork_attachments_idx',
  'ranking_finished_orders_idx',
  'order_calls_active_sweep_idx',
  'express_group_members_pending_sweep_idx', 'express_group_members_user_sweep_idx',
  'express_groups_order_sweep_idx', 'group_sweep_change_payments_order_idx',
  'group_sweep_refund_requests_order_idx'
) ORDER BY c.relname;

SELECT format('REINDEX INDEX CONCURRENTLY %I.%I;', n.nspname, c.relname)
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND NOT i.indisvalid AND c.relname IN (
  'users_bootstrap_email_idx', 'users_bootstrap_unusual_email_idx',
  'tester_invites_unmatched_idx', 'promotion_invites_pending_idx',
  'promotion_invites_client_idx', 'notifications_order_type_idx',
  'file_references_reference_id_idx', 'files_saved_library_idx', 'files_saved_quota_idx',
  'claims_status_idx', 'issues_status_idx', 'issues_client_idx',
  'escalations_order_idx', 'orders_arrived_packed_idx',
  'credit_ledger_order_refs_idx', 'voucher_reservations_order_refs_idx',
  'voucher_redemptions_order_refs_idx', 'voucher_ledger_order_refs_idx',
  'catalog_staff_page_idx', 'supplier_services_owner_idx',
  'location_pings_assignment_latest_idx', 'location_pings_received_samples_idx',
  'orders_reschedule_desk_idx', 'orders_hub_escalation_desk_idx',
  'orders_hub_unclaimed_desk_idx', 'notifications_image_reference_idx',
  'orders_pricing_created_idx', 'orders_pricing_completed_idx', 'orders_pricing_timeline_idx',
  'payments_save_reference_idx', 'payments_save_proof_idx', 'payments_save_unusual_idx',
  'pin_save_reference_idx', 'pin_save_unusual_idx', 'orders_save_pending_pin_idx',
  'files_save_pending_colour_idx', 'issues_save_fault_idx', 'catalog_save_approved_family_idx',
  'staff_profiles_page_idx', 'staff_invites_page_idx',
  'staff_roles_page_idx', 'voucher_campaigns_page_idx',
  'vouchers_client_page_idx', 'vouchers_client_status_page_idx',
  'orders_hub_escalation_page_idx', 'orders_hub_unclaimed_page_idx',
  'production_lapses_page_idx', 'supplier_services_page_idx',
  'supplier_services_owner_page_idx', 'supplier_services_state_page_idx',
  'supplier_services_owner_state_page_idx', 'supplier_profiles_page_idx',
  'orders_reschedule_page_idx', 'orders_reschedule_filter_page_idx',
  'refund_requests_page_idx', 'refund_requests_status_page_idx',
  'users_page_idx', 'memberships_role_page_idx',
  'claims_page_idx', 'claims_status_page_idx',
  'escalations_page_idx', 'escalations_status_page_idx',
  'season_windows_page_idx',
  'vouchers_client_expiry_idx', 'orders_reschedule_supplier_page_idx',
  'orders_reschedule_status_page_idx', 'refund_requests_client_page_idx', 'orders_reschedule_count_idx',
  'orders_mixed_page_idx',
  'orders_client_id_mixed_page_idx',
  'orders_supplier_id_mixed_page_idx',
  'orders_rider_id_mixed_page_idx',
  'orders_review_data_mixed_page_idx',
  'baskets_mixed_page_idx',
  'baskets_client_id_mixed_page_idx',
  'issues_mixed_page_idx',
  'issues_client_id_mixed_page_idx',
  'issues_order_id_mixed_page_idx',
  'issues_status_mixed_page_idx',
  'credits_mixed_page_idx',
  'credits_user_id_mixed_page_idx',
  'performance_history_page_idx',
  'performance_no_fault_context_idx',
  'promotion_invites_history_page_idx',
  'promotion_claims_history_page_idx',
  'ranking_review_totals_idx',
  'ranking_listing_prices_idx',
  'files_pending_colour_position_idx',
  'cart_lines_artwork_source_idx',
  'cart_lines_artwork_attachments_idx',
  'ranking_finished_orders_idx',
  'order_calls_active_sweep_idx',
  'express_group_members_pending_sweep_idx', 'express_group_members_user_sweep_idx',
  'express_groups_order_sweep_idx', 'group_sweep_change_payments_order_idx',
  'group_sweep_refund_requests_order_idx'
)
\gexec
SQL

cd ~/gridgo/api
docker compose run --rm --no-deps migrate
```

The retry retains valid indexes, creates missing ones and records the migration
if it was still pending. Re-run the first query afterwards: every listed index whose migration has run
must be present with `indisvalid = true` and `indisready = true`. Do not remove
or fake a `pgmigrations` row to recover an index build.

## PostgreSQL query statistics

The production `postgres:17-alpine` image includes both
`pg_stat_statements.so` and `extension/pg_stat_statements.control`; no custom
database image or new API dependency is required. Verify the installed image
before the maintenance window:

```sh
docker exec gridgo-postgres sh -c 'ls "$(pg_config --pkglibdir)/pg_stat_statements.so" "$(pg_config --sharedir)/extension/pg_stat_statements.control"'
docker exec gridgo-postgres psql -U gridgo_api -d gridgo -c 'SHOW shared_preload_libraries'
```

The server and local compose files preload `pg_stat_statements`. CI does not
install the server compose file: an operator must copy this change and recreate
only PostgreSQL during an approved maintenance window (the named volume stays).
If other preload libraries are configured, retain them in the comma-separated
`shared_preload_libraries` value. No API boot code changes database settings.

If the installed server compose file lacks that setting, install the reviewed
`postgres.command` from `deploy/docker-compose.yml` (preserving any other preload
libraries), then run these exact commands during the maintenance window:

```sh
cd ~/gridgo/api
docker compose up -d --wait --no-deps --force-recreate postgres
docker exec gridgo-postgres pg_isready -U gridgo_api -d gridgo
docker exec gridgo-postgres psql -U gridgo_api -d gridgo -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'
```

The recreation reuses `gridgo_postgres_data`; do not remove the volume. The
extension is enabled separately in each database an operator wants to measure.

Migration `1793600100000_pg_stat_statements` runs `CREATE EXTENSION IF NOT
EXISTS pg_stat_statements` in the GRIDGO database when the server ships the
extension and the migrator may create it; otherwise it only leaves a notice and
changes nothing. It cannot set `shared_preload_libraries` or restart PostgreSQL:
until the preload above is installed, the extension exists but its view reports
that the library is not loaded. If the migration only left a notice, a database
administrator enables the extension in the GRIDGO database after the restart, once:

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SHOW shared_preload_libraries;
SELECT calls, rows, mean_exec_time, total_exec_time, query
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC LIMIT 20;
```

Retain the statistics for before/after comparisons; do not reset them during a
release. Query text is normalized, but access to these statistics remains an
operator privilege. Production acceptance for issue 307 still requires actual
API request-log measurements after the dev release and production rollout.

The startup-read slice also scopes `GET /me/legal/pending`, `/support-chat/me`
(and its `/api` alias), `/featured-prints`, `/season-windows`, and authenticated
`GET /devices`. Legal acceptances and chat rows still come from their existing
per-user SQL handlers on every read; there is no shared authorization or consent
cache. Featured Prints loads only the curated listings, their current/approved
service and photo facts, and shop eligibility. Season reads omit expired windows
using the same inclusive Manila day as the public projection. Device listings
read only the caller's registrations with the existing owner index.

`tests/startup-reads-postgres.test.js` compares frozen-clock HTTP bodies against
the full-store dispatcher across roles, review users and anonymous/unknown
identities. Its 2,000/20,000-notification fixture asserts identical scoped graph
rows and rejects inbox/audit/location/outbox reads; diagnostics record timings
without imposing a flaky shared-runner latency threshold. The shop-team fallback
still applies to startup routes outside the Home reads below. Authenticated
device **writes** retain the existing full-store transaction and `save()`
maintenance boundary.

The five Home GETs (`/me`, `/me/home-summary`, `/me/promotions/home`,
`/featured-prints`, `/me/express-guide`) read the relevant shop and device
facts in the same snapshot as the caller. A second role or shop membership
no longer forces a complete load. Express preview polls use the upload
identity, settings and requested files. New preparations, due issue-window
transitions and positive tester reconciliation still reload under the domain
lock for the existing atomic save.

Run `node scripts/benchmark-home-reads.mjs` only on an isolated migrated test
database. It resets the fixture and measures concurrent Home requests with
profile commits and previews. Set `PERF_SERVER_REF` to compare a Git revision.
The output separates read-only requests from the two preview writes.

## Weekly shop settlement release controls

Apply `1795810000000_weekly_shop_settlement` before this API release. It adds
receipt indexes and a scheduled-payout guard without rewriting orders, payout
plans, settlement runs or transfers. Existing reserved amounts are retained.
`shopMoney.weeklyNettingEnabled` and `shopMoney.overduePauseEnabled` default OFF
in production; activation requires the release decision. Development/test
NODE_ENV defaults them ON. Review the [API contract](SHOP_WEEKLY_SETTLEMENT_API.md)
before enabling either control through Super Admin settings.

`shopMoney.missedJobPauseEnabled` separately defaults OFF in every environment,
including existing settings where it is absent. Leave it OFF until Super Admin
approves the missed-job pause rollout and compatible shop apps can resume orders.
This additive settings key needs no migration. Miss reminders/counts continue
while OFF; weekly netting and overdue-payment controls retain their behavior.

## Configurable Express rules

Apply `1796034000000_express_configurable_rules` before deploying this release.
It adds default-preserving routing/rounding/review controls to platform settings
and extends the SQL fee and agreed-extras guards for an optional one-centavo
increment. Existing orders, fee snapshots, active timers, payout plans and
production switches remain unchanged. The defaults stay 3 shops, 5 Nearby
minutes, 5 reviews and rounding up to PHP 0.50. Settings and companion-app
projection contracts are in [Express](EXPRESS_API.md#super-admin-settings).


## Call timer read scope

Migration `1796067000000_call_sweep_reads` builds `order_calls_active_sweep_idx`
concurrently, indexing only ringing/accepted calls by UUID for the one-second
seek scan. Check its `indisvalid`/`indisready` flags with the index validation
query above. The same recovery query includes this index; an interrupted build
is repaired with `REINDEX INDEX CONCURRENTLY`, never by changing migration rows.

The call timer reads current order assignment/window and party membership/approval
facts in one read-only snapshot. A valid call takes no domain lock and reads no
notification, audit or location history. A due transition still acquires the
original domain lock, reloads the complete writable graph and repeats the policy
before using the existing save/outbox/audit boundary. Call-history cleanup retains
its domain transaction, reads 200 calls at a time through the primary key, and
loads only each batch's policy facts; retention windows and deletion rules stay
the same. Actual due transitions still use a full load and remain a follow-up.

Run `scripts/benchmark-call-sweeps.mjs` only against a private migrated test
database. It resets synthetic fixtures, compares old and scoped idle-call/history
reads at 1x and 10x notification/audit/location row counts, checks equal outcomes,
and reports median/p95 timings plus query/row budgets and the active-call plan.
`PERF_HISTORY_COUNTS` supplies the three baseline counts, and `PERF_SAMPLES`
controls measured repetitions after a warm-up. Production request-log acceptance
and rollout remain separate release checks; no production statistics settings
are changed by this slice.


## Express-group timer read scope

Migration `1796071000000_express_group_sweep_reads` builds five indexes
concurrently: pending group pushes, cross-group user cooldowns (including
inactive memberships), linked group orders, and per-order supplement/refund
facts. Validate their `indisvalid`/`indisready` flags with the query above;
interrupted builds use the same `REINDEX INDEX CONCURRENTLY` recovery.
Existing group state/deadline and primary-key indexes support active candidates
and 200-group seek batches.

Idle Express-group ticks now decide work in one read-only repeatable-read
snapshot. They retain the old trigger and run the unchanged group policy on
disposable scoped graphs, including terminal groups' pending order/refund work
and all visible memberships needed for per-user push cooldowns. Group notices,
refunds and invalidates from a probe are discarded. A positive decision still
acquires the original domain lock, reloads the complete writable graph and
repeats the policy before the existing atomic save/audit/inbox/outbox boundary.
Dispatch, accept-first Express and group positive-work saves, and checkout,
remain full-store follow-ups; this release does not move their maintenance.

Run `scripts/benchmark-express-group-sweeps.mjs` only against a private migrated
test database. It resets synthetic fixtures, compares full-load and scoped
open-group, unchanged ordered-group and throttled-push decisions at 1x and
10x notification/audit/location counts, asserts flat scoped query/row budgets,
and prints default-planner and index-validity evidence. `PERF_HISTORY_COUNTS`
sets the three baseline counts; `PERF_SAMPLES` defaults to seven measured
samples after warm-up. These local worker timings do not establish production
request-log acceptance; release and production checks remain with the release
authority.

### Order subresource and team read queries

Migration `1796077000000_order_subresource_reads` builds
`order_change_payouts_order_read_idx` concurrently for per-order applied-change
payout projections. Check its `indisvalid` and `indisready` flags after deployment;
an interrupted build uses the `REINDEX INDEX CONCURRENTLY` recovery described
above. Existing primary, order, user and shop indexes serve the other scoped reads.

```sql
SELECT indisvalid, indisready FROM pg_index
WHERE indexrelid = 'order_change_payouts_order_read_idx'::regclass;
```

Deadline requests, change-request lists/details, delivery pins, approval proofs
(including PDF downloads), share state, shop memberships, team settings, working
members, team invites/members, the team home and stats reads and the Operations
shop-team read now use targeted repeatable-read graphs. Existing handlers retain
their authorization and error projections; all mutations and their
transaction/audit boundaries are unchanged. Team stats pick a duplicate
acceptance by time, then id, so the scoped action rows give the same first
acceptance as the complete read. Dispatch and Express
positive-work saves still require full shared-maintenance parity before conversion.
Checkout, call reads that reconcile timeouts, audited file/preview work and the
remaining generic mutations also retain their existing full-store boundary.

Run `scripts/benchmark-order-subresource-reads.mjs` only against a private migrated
test database. It resets synthetic fixtures and compares the original full graph
with the targeted graphs at the configured `PERF_HISTORY_COUNTS` and ten times
those counts. It prints graph-load medians/p95 and query/row budgets, local HTTP
medians/p95 for four representative routes, and the new index's flags.
`PERF_SAMPLES` defaults to seven measured samples after warm-up. Local HTTP uses
locally signed session JWTs and isolated API processes; these measurements
do not establish hosted-production request-log acceptance.

### Order conversation and receipt reads

Order client/shop, pickup and delivery conversation GETs now load only the
requested order, its authorization facts and the message page's file metadata.
The client/shop page selector is shared with the existing handler, including
supplier-assignment filtering and cursor validation. Pickup and delivery retain
their 200-message limit and current-rider scope. Legacy attachments without file
references remain readable; hidden/deleted attachments and review-only visibility
keep their existing policy. Nested legacy organization memberships keep the full
read graph because their visibility loop depends on unsorted iteration. This
fallback also rejects saves. Chat read markers retain their existing SQL writes
and transaction boundaries; these graphs cannot be saved.

Physical-invoice, acknowledgement-receipt (including PDF) and handover
GETs also use targeted graphs. No credentials are added to ordinary order
projections. Existing order, basket, conversation and file indexes support these
reads; this slice requires no migration.

The four positive-work save timers (dispatch, accept-first Express, save upkeep
and calls) retain their complete writable graphs. Their shared save boundary also
matches unrelated invitations, writes their audit/inbox/outbox effects, and runs
verification, reward, money and other maintenance. Tests exercise each positive
timer with unrelated invitation work to guard against narrowing that boundary.
Team home/stats count the first duplicate acceptance by `at`, then `id`
(`docs/SHOP_TEAM_API.md`). Shared-team and
worker access to the new order reads still uses the established full fallback.
Invoice GETs retain the full graph: signed artwork attachments need the complete
file-access graph, which this slice has not proven. Checkout and audited
file/preview lifecycle work remain unchanged.

Run `scripts/benchmark-order-conversation-reads.mjs` only against a private
migrated test database. It resets synthetic fixtures and reports full-versus-scoped
graph and local HTTP median/p95 timings at `PERF_HISTORY_COUNTS` and ten times
those counts, asserting flat scoped query/row budgets. `PERF_SAMPLES` defaults to
seven; optional `PERF_SOURCE_REF` selects an older Git revision for the full HTTP
baseline. Hosted production request-log acceptance remains a release check.
