# GRIDGO API

Custom backend for GRIDGO clients, suppliers, riders, Operations, and Super Admin. The API uses PostgreSQL 17 for all domain data, MinIO for private file bytes, Clerk for every authenticated request, and optional push delivery. Notification delivery and privacy rules are in [Realtime events](docs/REALTIME_EVENTS.md).

## Feature contracts

| Contract | Summary |
|---|---|
| [Operational Model v2](docs/OPERATIONAL_MODEL_V2_API.md) | Authoritative mobile contract for orders, roles, payouts, dispatch, and settings. |
| [Client refunds](docs/REFUNDS_API.md) | Authoritative mobile contract for client refunds. |
| [Storage API](docs/STORAGE_API.md) | Authoritative mobile contract for file uploads, attachment, and downloads. |
| [Taxonomy API](docs/TAXONOMY_API.md) | Authoritative mobile contract for categories and subcategories. |
| [Deployment](docs/DEPLOYMENT.md) | Production setup, cutover, backup, and recovery. |
| [Held payments and fixed-price Express](docs/HELD_PAYMENTS_API.md) | Order payment status, client release, shop failure refunds and Express price modes. |
| [Order conversations](docs/ORDER_CLIENT_SHOP_CHAT_API.md#express-order-chat-and-shared-shop-inbox) | Express order chat, agreed shop extras and the shared team inbox. |
| [Shop onboarding](docs/SHOP_ONBOARDING_API.md) | Gated shop onboarding, own tier prices, required payout QR and finish-to-live. Production defaults retain review. |
| [Rider onboarding](docs/RIDER_ONBOARDING_API.md) | Private rider document uploads, consent, Operations review and per-document re-upload. |
| [Rider commission-free period](docs/RIDER_COMMISSION_FREE_API.md) | First-delivery commission-free dates, completion snapshots, COD custody credits and read-only wallet/Admin state. The production benefit defaults off pending release approval. |
| [Rider payouts](docs/RIDER_PAYOUTS_API.md) | Daily rider settlement, private QR and transfer proof, and wallet payout history. |
| [Shop leaderboards](docs/SHOP_LEADERBOARDS_API.md) | Local shop rankings, monthly Top Shop awards and Operations sticker delivery. |
| [Shop ratings](docs/SHOP_RATINGS_API.md) | Structured review tags, private comments and client shop summaries. |
| [Product templates](docs/PRODUCT_TEMPLATES_API.md) | Ready-made product templates, full price tables, price checks, assisted setup and explicit legacy conversion. |
| [Express API](docs/EXPRESS_API.md#my-shop-status-and-night-documents) | My shop status, expiring pauses and night Express documents. |
| [Supplier sign-up API](docs/SUPPLIER_SIGNUP_API.md) | Resumable supplier sign-up, document capabilities, owner invitations and payout consent/pauses. |
| [Home printers](docs/HOME_PRINTERS_API.md) | Home-printer enrollment, private pins, Starter/Verified levels and online Express rules. |
| [Refunds and fault](docs/REFUNDS_AND_FAULT_API.md) | Exact cancellation quotes, gathered problem evidence and manual fault decisions. |
| [Recorded order removal](docs/ORDER_REMOVAL_API.md) | Super Admin test-order cleanup, exact-email confirmation, retained history and financial guards. |
| [Approval proof](docs/APPROVAL_PROOF_API.md) | Immutable checkout/sample approvals, private signature evidence and PDF downloads. Enforcement defaults off. |
| [Rider map home API](docs/RIDER_MAP_HOME_API.md) | Map-home exclusive offers, Operations countdown and digital receipt signatures. |
| [Cash on delivery API](docs/CASH_ON_DELIVERY_API.md) | Cash checkout, rider wallets, manual top-ups, custody reconciliation and evidenced remedies. Cash ships off by default; companion app screens are separate releases. |
| [Acknowledgement receipts](docs/ACKNOWLEDGEMENT_RECEIPTS_API.md) | Pilot door-delivery acknowledgement receipts, automatic AR numbering, rider reads and client PDF downloads. |
| [Sharing and reminders](docs/SHARING_AND_REMINDERS_API.md) | Order share-card state, tap telemetry and weekly rider handoff reminders. |
| [Colour pricing](docs/COLOUR_PRICING_API.md) | Per-page document/construction colour estimates, shop tier prices, copies/sets and price-check gates. |
| [Order changes](docs/ORDER_CHANGES_API.md) | Per-item special instructions, shop acknowledgement and paid specification changes. |
| [Delivery pins](docs/DELIVERY_PIN_API.md) | Delivery pin confirmation, one change before dispatch, QR surcharges and non-cancelling credits. |
| [Hub handovers](docs/HUB_HANDOVER_API.md) | Staff invitations, QR/OTP handovers, hub reminders and receipt scans. OTP rollout defaults off until the companion app updates are ready. |
| [Supplier invoices](docs/SUPPLIER_INVOICES_API.md) | Monthly supplier invoice details and paper collection. |
| [Shop money](docs/SHOP_MONEY_API.md) | Daily shop settlement, Owner money reads, launch bonuses and manual Pay GRIDGO confirmation. |
| [Supplier verification](docs/SUPPLIER_VERIFICATION_API.md) | Pending-shop online work, verification limits and the payout desk prepare calls. |
| [Staff list pagination](docs/STAFF_LIST_PAGINATION_API.md) | Opt-in, compatible rollout: parameters, route coverage and dashboard adoption. |
| [Home promotions](docs/HOME_PROMOTIONS_API.md) | Home partner cards, staff CRUD, private media and Manila daily reporting. |
| [Early access](docs/EARLY_ACCESS_API.md) | Public customer/shop tester sign-ups, per-app staff grants and private email delivery. |
| [Organization accounts API](docs/ORGANIZATION_ACCOUNTS_API.md) | Business and organization application documents, shared-login email codes, officer handover/history, and quarterly notices. |
| [Account deletion API](docs/ACCOUNT_DELETION_API.md) | Account deletion requests and the manual Operations queue. |
| [Legal & Privacy API](docs/LEGAL_API.md) | Legal documents, versioned enrollment/order consent, acceptance CSV and the manual Privacy Requests queue. |

## Architecture decisions

- Money is PostgreSQL `BIGINT` integer minor units (centavos). The HTTP API exposes safe JavaScript integers; no money is stored as floating point.
- Geography uses constrained `DOUBLE PRECISION` latitude/longitude columns. Current queries fetch an order point or the latest ping for one order and do not perform SQL radius/nearest-neighbor searches, so PostGIS is not installed.
- `pg` is used directly behind `src/postgres-store.js`. Identity, relationships, lifecycle state, money, and filtered fields are relational columns with constraints/indexes. JSONB is limited to bounded composites such as timelines and pickup checklists.
- `node-pg-migrate` owns ordered forward migrations in `migrations/`. The API never creates schema at boot.
- Every mutation runs in one database transaction with a transaction-scoped advisory lock. Order/payment/payout/credit/claim/issue changes and their audit/notification rows commit atomically across API processes; read graphs use repeatable-read snapshots.
- Object bytes stay in MinIO. PostgreSQL contains only file metadata and opaque references.

## Clerk-only identity

There is no `AUTH_MODE`, password login, local signup, local session table, demo password, or demo user seed. `POST /auth/login` and `POST /auth/signup` return `404 not_found`; the API never issues an access token.

Apps obtain a Clerk session JWT (including Google sign-in) and send it as `Authorization: Bearer <Clerk session JWT>`. GRIDGO memberships and approval cases are authoritative in PostgreSQL, not in a client-settable Clerk claim or metadata value.

- `GET /auth/me` returns the mapped identity plus all database memberships and approval-case summaries. A verified Clerk subject with no GRIDGO user is `401 unmapped_identity`; an invalid token is `401 unauthorized`.
- Each app uses its fixed database projection: `/auth/me/client`, `/auth/me/supplier`, `/auth/me/rider`, `/auth/me/ops`, or `/auth/me/admin`. The URL selects the required membership; request JSON cannot select or grant one.
- `POST /auth/clerk/activate` is the explicit client-only Google/public SSO path. It creates a new personal client identity, or adds a personal client membership to an already-mapped identity, and returns `{ "user": ... }`; it never merges by email or grants another membership.
- Fixed supplier/rider enrollment routes add only the membership named by the URL; `/me/business-application` submits a case for an existing client membership. All three require `Idempotency-Key`; supplier/business submit immediately, while rider sign-in resumes document intake followed by explicit submission after all required rider documents and privacy consent. Existing clients reuse their current Clerk session for shop enrollment or staff invite claims; shop selection, onboarding and 24-hour invitations are documented in [Shop teams](docs/SHOP_TEAM_API.md).
- Supplier/rider memberships come only from their fixed enrollment routes or the audited GRIDGO role route; Operations and administrator memberships are assignment-only. An activation request can never choose or inherit one of those memberships.
- `POST /auth/logout` releases the optional push device token to the anonymous app-update pool. The app terminates its Clerk session with Clerk; the API has no local session to revoke.

The staff Roles directory's `lastAuthenticatedAt` records GRIDGO's first accepted
request per verified Clerk session (`sid`), rather than JWT refreshes or ongoing
activity. Sessions without `sid` do not record a time. Hashed session fingerprints
deduplicate returning devices across API restarts; no tokens or raw session IDs
are stored. Recording is best effort on a separate bounded connection, so a
locked row or failed observation may be retried on a later request. Observations
never move the stored time backwards, and no other projection exposes it.

After migrating, operators can run `npm run backfill:last-sign-ins` from the
shipped API image or a local checkout against the intended database. This
idempotent command advances null/older values using only
GRIDGO's durable `staff.sign_in` audit rows and remembers their hashed sessions.
It makes no Clerk/network calls and ignores future audit times. Accounts without
that evidence remain unchanged: creation times and ordinary activity cannot
recover past client, supplier or rider sign-ins. This command never runs at boot.

This preserves the existing Google activation response shape.

## First administrator

After creating the first identity in the correct Clerk instance, run:

```bash
npm run bootstrap-admin -- --clerk-user-id user_...
```

The command loads the identity from Clerk and inserts/promotes it with a `super_admin` membership only while no Operations or Super Admin membership exists. It writes an audit record and an immutable database completion marker. Once completed, the command refuses even if memberships later change. This one-time CLI bootstrap is the only first-administrator path: there is no bootstrap HTTP route and no redeemable bootstrap token.

## Local start

Copy `.env.example` to `.env`, replace all template database and Clerk values, then run:

```bash
docker compose up --build
```

Compose interpolates that same `.env`. Host `npm run dev`, `npm start`, migrate, seed, and bootstrap-admin load it with Node `--env-file-if-exists=.env`, so a missing file in the production image is fine and Compose-injected variables still win. The API has no `.env.local`.

The MinIO and `mc` images are GRIDGO's own private GHCR packages ([why](docs/STORAGE_API.md#minio-images)), so run `docker login ghcr.io` once with a GitHub token that has `read:packages` and access to this repository.

Compose starts PostgreSQL 17, runs forward migrations, idempotently seeds reference data, initializes MinIO, and starts the API on `127.0.0.1:18787` by default. PostgreSQL is published only on loopback (`127.0.0.1:55439`) for local tools.

For host-run commands against local compose (optional `DATABASE_URL` export overrides `.env`):

```bash
npm run migrate
npm run seed
NODE_ENV=development npm run seed:dev
npm run dev
```

Create a separate test database once, then migrate and test only that database.
The tests intentionally truncate their target between cases and must never use
the development database served by the local API:

```bash
docker compose exec postgres createdb -U gridgo gridgo_test
DATABASE_URL=postgresql://gridgo:gridgo_dev@127.0.0.1:55439/gridgo_test npm run migrate
TEST_DATABASE_URL=postgresql://gridgo:gridgo_dev@127.0.0.1:55439/gridgo_test npm test
```

`npm test` writes `[run-tests] started` and `finished` lines to stderr for each
test file and lists the five slowest files at the end. If a run hangs, a
`started` line without a `finished` line names the file. Files run one at a
time. `npm test -- --lanes=N` runs N at once, each file in a fresh clone of the
test database, then the files listed in `scripts/run-tests-lanes.mjs` alone. A
file that reports no test event for `TEST_FILE_IDLE_MINUTES` (default 15) gets
a warning line. In a lane that file is also stopped and fails the run; without
lanes nothing is stopped, so CI's step timeout ends a stuck run.

`npm run seed` creates only catalog, taxonomy, zones, file-format registry, listing starters, and global operational settings. It never creates users or operational records and has no destructive reset mode.

Development seeding requires explicit `NODE_ENV=development` (or `test`) and a
development Clerk `sk_test_` key. It refuses all other environments before any
database, identity, or storage call. Production compose has no development seed
service. See [sample retirement and production verification](docs/DEMO_SHOP_RETIREMENT.md).

Local compose and `npm run seed:dev` seed three approved Davao fixture shops mapped to existing development Clerk users. All three publish Flyers plus another listing for matching and same-shop bundling. Production `deploy/docker-compose.yml` still runs `npm run seed` only.

## Health

`GET /health` is public and reports:

```json
{
  "ok": true,
  "service": "gridgo-api",
  "version": 3,
  "commit": "<image build SHA>",
  "builtAt": "<image build time>",
  "database": { "status": "available" },
  "storage": { "status": "available" },
  "push": { "status": "disabled" },
  "emailConfigured": false,
  "at": "<current server time>"
}
```

Missing Clerk or database configuration refuses startup with the variable name only. Push remains optional; storage can degrade independently after startup.

## Main route groups

All routes except `/health`, `/catalog`, `/season-windows`, `/app-minimum-builds`, public `GET /rider-commission-free`, public `/legal/documents` and effective `/legal/versions/*` reads, public support-ticket and issue-report submit, public early-access submit/token status, and the documented anonymous device registration calls require a verified Clerk bearer. The support desk (ticket list/reply/delete, `/issue-reports` read/mark) additionally requires the Clerk account's verified primary email to be on `SUPPORT_DESK_ALLOWED_EMAILS`. `POST /admin/login` is retired (`404`). The API has no password desk administrator seed or local desk tokens; only the desk email allowlist remains as desk access configuration.

- Identity: `/auth/me`, fixed `/auth/me/*` role projections, fixed enrollment/reapply routes, `/auth/clerk/activate`, `/auth/logout`
- Reference/platform: `/catalog`, `/taxonomy`, `/settings`, `/zones`, `/users`, `/approval-cases`, `/audit`
- Supplier matching: `/supplier-services`, `/orders/:id/eligible-suppliers`
- Supplier payout account: `/me/payout-account` (where a shop wants to be paid, with its receiving-QR file) and the Operations read `/users/:id/payout-account`
- Orders/money: `/orders`, transitions, manual QR installments, payout milestones, credits, claims, issues
- Client matching/cart: `/me/preferences`, `/me/addresses`, `/me/matches`, `/me/carts`, checkout, and invoice; see [Client order match API](docs/ORDER_MATCH_API.md)
- Organization discount and statements: [Organization money API](docs/ORGANIZATION_MONEY_API.md)
- Dispatch: `/dispatch/offers`, pickup checks, delivery, rider location
- Private audio calls: `/orders/:id/calls`, party-scoped WebRTC signalling and ICE; [Calls API](docs/CALLS_API.md)
- Files: `/files` metadata/control plane with private MinIO bytes
- Notifications: `/notifications`, SSE stream, `/devices`, `/announcements`; machine release broadcasts and rollout: [Release announcements](docs/RELEASE_ANNOUNCEMENTS_API.md)
- Public support tickets: `POST /support-tickets` and `POST /api/support-tickets`; Clerk desk `GET /admin/me` (returns `{ email }`), list/get/reply/delete under `/support-tickets` and the same paths under `/api`

- Season awareness: public `/season-windows`, Super Admin editor and disabled-by-default scheduled notices under `/admin/season-windows`; see [Season windows API](docs/SEASON_WINDOWS_API.md).

See the authoritative contract documents for exact methods, roles, bodies, states, and error codes.

### File preview read scope

Cached artwork preview URLs, preview retry preflight and client preview-failure
reports use the existing indexed file authorization graph. The resolver repeats
that bounded read inside its original per-file transaction. Image previews and
cached PDF pages do not load notification, audit or location history. The graph
rejects saves. Shared-team/worker callers, review-only Operations visibility and
unsupported file purposes retain their complete read fallback.

Uploads commit ready metadata and return before the PDF renderer runs.
Preview publication locks the original file row, writes one page's metadata
and sends a refetch event to the owning client. The existing upkeep timer
continues to process unrelated lifecycle work with its audit and inbox writes.
Audited artwork downloads, attachment, and deletion/retention retain their
existing domain transactions. Checkout artwork preflight uses a read-only cart
snapshot. See [Scoped saves](docs/SCOPED_SAVES.md).

Run `scripts/benchmark-file-preview-reads.mjs` only against a private migrated
test database. It replaces synthetic fixtures and compares complete and targeted
preview graphs and local HTTP at `PERF_HISTORY_COUNTS` and ten times those
notification/audit/location counts, asserting flat targeted query/row budgets.
`PERF_SAMPLES` defaults to seven; `PERF_SOURCE_REF` optionally selects the original
HTTP source revision. Local synthetic timings do not establish hosted-production
request-log acceptance. Upload keys and queued previews use a forward migration.
