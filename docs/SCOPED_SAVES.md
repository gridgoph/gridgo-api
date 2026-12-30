# Profile, matching and cart-line save boundaries

Issue 307's hybrid save scope applies to `PATCH /me`, `PATCH /me/supplier-profile`,
`POST /me/matches`, `POST /me/matches/next`, cart creation (`POST /me/carts`),
and `POST`, `PATCH` and `DELETE` cart-line mutations. Profile edits use the same version check, account standing,
role selection and audit as the full writer. The supplier edit reads the selected
shop's profile and private media. Its catalogue and availability invalidations
look up their full recipient audiences without loading those accounts.
They retain the domain transaction and transaction-scoped advisory lock. The
compatibility decoder hydrates the caller's own order/cart/verification facts,
the requested catalogue family or selected listings and relevant shop workload,
and notification/recipient policy context. It does not hydrate unrelated inbox,
audit, location or push-outbox history. Query coverage is cached only inside this
one locked hydration; no cache survives a transaction or needs invalidation.

Shared save still performs the requester's maintenance before persistence,
including call expiry, own voucher cancellation, surveys, invitation attribution,
production performance and hub state. Workload and historical shop event parents
remain policy context for performance counts/exemptions, while explicit order
scope limits which orders performance/call reconciliation may modify. Queued
invalidates from the maintenance view are transferred at their original save
stage. Audit, notifications, push outbox and transactional realtime events remain
in the same commit; transport delivery remains after commit.

Pending foreign performance incidents can affect the immutable consequence on
the requester's next event. Relevant historical incident parents are included
even after their shop assignment changed. A disposable helper pass tests that
foreign event backlog; while it exists, the request retains the full writer and
its chronological event sequence. No foreign event is materialized through a
partial graph or omitted from an own incident threshold.

Existing global supplement-reference/proof uniqueness and pending change/pin
payment refusals remain global, through indexed SQL candidates and the same JS
policy. The Unicode reference fallback keeps JavaScript trim/uppercase semantics.
The request's ordinary ownership, role, token, deadline, artwork, pricing and
compact cart-response contracts are unchanged. Artwork short-link preflight uses
a read-only repeatable-read graph without waiting for the domain lock; external
provider checks still precede the separately locked authorization/fingerprint
recheck. Own issue-window expiry still
precedes routing and retains the distinction between returned error responses
and thrown errors/rollback.

## Upkeep timing

Existing lifecycle sweeps handle unrelated upkeep after scoped profile, matching and cart-line saves.
A one-second candidate sweep handles removed accounts' saved-file closure,
cancelled voucher reservations, tester/promotion invite attribution, unavailable
change closure, failure-based survey gaps and production-duration normalization.
Existing lifecycle candidate sweeps
continue at their configured cadence (30 seconds by default) for ordinary
surveys, hub reminders, production performance, voucher expiry and colour work;
active calls retain their one-second sweep. Expired match-selection records older
than the retained 24-hour expiry window are pruned by a one-second indexed probe.

The new probe does not load the complete writer for unchanged invitation/change
candidates. When upkeep actually changes, it rechecks under the domain lock and
uses the existing complete audited save. These positive-work branches, as well
as other existing full-adapter mutations, remain follow-up work for issue 307.
There is no claim that every background branch is now a scoped writer.

Moved upkeep retains its system actor, business audit evidence, notifications,
outbox and invalidates. Its audit app/device provenance is now `system`/`null`,
rather than the next request's app/device. The hub reminder helper tracks changes
per order, so a preceding changed candidate cannot invalidate a later unchanged
order merely because it followed it in the loop.

## Persistence and fallback

Forward migrations are required; see [Deployment](DEPLOYMENT.md). Old review
payment flags are normalized once without changing amounts or statuses. Private
`store_collection_counts` metadata maintains exact audit/inbox array cardinality,
including sparse historical positions, so appends need no history scan. The
counts exclude notifications hidden by an order's recorded removal, matching the
compatibility adapter's visible array; statement triggers update that count when
a removal is recorded or a notification's order reference changes. Layout
markers also detect gaps/compaction caused by edits, deletes or logical order
removals. Where own maintenance would edit a row whose legacy global ordinal
cannot be proved from the scoped graph, the request retains the full writer;
existing row positions are never guessed from a subset. The scoped writer still refuses ordinary
read-only projection stores and only changes the hydrated delta.

The scoped decoder keeps its pre-synchronization baseline. Any load-time
normalization delta retains the full writer so legacy global row positions are
preserved. The `store_production_normalization` singleton is invalidated in the
same transaction as shop-profile inserts, deletes, truncates and calendar or
owner changes, and every service, catalogue item/tier, starter, order-line or
job write. Migration initializes it
dirty for existing rows. A dirty/missing marker forces the full request path and
is also a one-second upkeep candidate, including facts outside the requested
family. Only a complete full graph proven synchronized after its mutation can
clear it after persistence, in the same PostgreSQL transaction that loaded it.
Shop-hours updates therefore cannot erase pending
compatibility work by resetting their own baseline; rollback also rolls back
invalidation. This adds no new duration or immutable order promise calculation.

`POST /me/carts/:id/checkout` uses a read-only snapshot of the cart and its listing
context before artwork link probes. It loads only the parent for a foreign cart
to preserve the ownership refusal. The independent locked checkout retains the
full writer, money calculation and artwork fingerprint recheck. A rare first
cart-line addition that would complete all five
missions for a legacy client with four missions but no recorded added step also
retains the full reward/budget/referral graph. It is not replaced with a partial
money calculation. Unsupported write graphs and the historical layout fallbacks above retain their
legacy path. In particular, the full fallbacks still run legacy global maintenance.

Request time can still depend on the caller's relevant history and the candidate
shops' workload/catalogue; this release adds no response pagination or limits.
Production sub-100ms acceptance, the dev/production rollout and the remaining
full-adapter writes remain separate issue 307 release gates.

## Verification

`tests/scoped-saves-postgres.test.js` compares actual baseline/scoped HTTP bytes
and relational rows, exercises global payment errors and direct-call SQL rollback,
checks concurrent cart versions, and compares moved upkeep with the old save's
business rows. Test-only module hooks freeze clocks/randomness and inject late
failures; production has no baseline switch. Matching catalogue thumbnails and
compact mutation listing projections retain their signing behaviour.
`tests/scoped-save-review-regressions.test.js` covers earlier foreign incidents,
reassigned historical shops, shop-hours followed by matching, stale own jobs,
normalization outside the request graph, and transactional source invalidation.

`scripts/benchmark-scoped-saves.mjs` runs only against an isolated test database.
It grows unrelated notifications, audit, pings and delivered push-outbox history
from 10,000 to 100,000 rows each and asserts identical scoped query/row budgets.
It reports server request-log medians/p95s; `PERF_BASELINE=1` also samples the old
full save. Local synthetic timings do not establish production acceptance.


## Upload intake and colour work

`POST /files` authorizes streaming intake from the mapped identity, roles,
approval, selected shop and settings. The pending and ready writes recheck
authorization under the domain lock and commit only the file, its applicable
audit or quota reservation, replay key and queued preview. File appends get
their ordinal from `store_collection_counts`. PDF preview publication locks the
file row and updates its rendition metadata. See [Storage API](STORAGE_API.md#post-files--streamed-upload).

Upload-triggered colour analysis previously loaded the whole store both before
rendering and again before its result commit. It now reads the selected source
and, for eligible clients, uses the same scoped save graph for result/fee-lock/
notification updates. Unrelated upkeep uses the existing sweeps, as on scoped
matching/cart-line saves. A foreign draft cart referencing the original, changed
ownership, unsupported identity or the existing layout/normalization conditions
retains the complete writer. Rendering still holds the separate colour locks;
the domain lock is acquired only for the final recheck/commit as before. Legacy
selection order, failed-result persistence, recipient fan-out and cart schedule
locks remain covered by old/new comparisons. Positive upkeep and the checkout
writer continue to use the full adapter.

`scripts/benchmark-upload-intake.mjs` accepts `PERF_PHOTO_PATH` for a synthetic
JPEG and measures API-own request logs with a local S3 protocol fixture. It grows
unrelated inbox/audit/ping/delivered-outbox history from 10,000 to 100,000 rows,
checks query/row budgets and asserts no complete-store call occurs during an
eligible upload and its background colour work. `PERF_SOURCE=scoped` measures
only the new path; `PERF_BASELINE_ONLY_1X=1` limits the expensive actual-dev
baseline to the first population. These measurements include multipart intake,
local checks and mocked object transfer, not real mobile-network/MinIO latency.

## Paper and prices

PATCH [Paper and prices](PAPER_PRICES_API.md) uses the locked domain writer. A single save can change a supplier profile, scanner rows, listing review snapshots, options, Express rates, notifications and the audit log. Scoped profile writers hydrate the nullable preference column and preserve it on unrelated saves.
