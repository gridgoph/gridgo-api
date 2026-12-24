# Coordinated event interfaces

HTTP role selection, device registration, notification list/SSE/resume, and rider location are defined in [Operational Model v2](OPERATIONAL_MODEL_V2_API.md). Provider credentials and health are defined in [Deployment](DEPLOYMENT.md#2-required-environment-and-secret-files).

## Client payment action and event history

Inbox/SSE `orderState` is current order context. `eventState`, when present, identifies the known historical lifecycle event; title/body/type remain unchanged. `paymentAction` is current client-only final-payment guidance (`installment: "final_online"`, `status: "due" | "pending_confirmation"`, `amountMinor`), including on older inbox rows. New production, packaging, pickup and transport notifications explain QR receipt submission or Operations review as appropriate. Existing occurrence deduplication and push privacy remain unchanged; no repeated payment reminder or automatic payment confirmation is introduced. The one reminder cadence is production inactivity for a silent shop, described in case 25.

## Invalidate payload

`event: invalidate` contains only `resource` and optional `id`. The supported resources come from `INVALIDATE_RESOURCES` in [`src/notifications.js`](../src/notifications.js). For `jobs`, `orders`, `dispatch`, `payouts`, and `location`, `id` is the order ID. Approval, service, claim, and escalation hints use their record IDs; collection hints omit `id`. A resource hint tells the app to refetch through its independently authorized read endpoint.

`issue-reports` (report ID) and `chat` (message ID) hints are staff-only: only an explicitly selected `ops_admin` or `super_admin` notification stream receives them, including after LISTEN recovery. A public issue report or party support-chat message writes one generic inbox row per current staff membership (`ops_issue_report_filed` / `ops_support_message`), keyed by the submitted record ID. Staff chat replies do not notify staff. Report/message text and screenshots never enter notification copy. The submitted record, inbox and outbox rows, and realtime pointers commit in one transaction; the desk lock is followed by the domain lock before loading the notification snapshot. Screenshot uploads precede that transaction and are cleaned up on failure.

`legal` and `privacy-requests` are also staff-only collection hints (no `id`). Legal document/acceptance changes and privacy request creation/updates refresh the corresponding staff screens through the same transaction/save boundary, independently of inbox notices. Only explicitly selected `ops_admin` and `super_admin` streams receive these hints, including after LISTEN recovery. Client, supplier, rider, hub `staff`, and unselected-role streams never receive them, even when the identity also has a privileged membership. The payload contains no document text, acceptance evidence, or privacy-request details; staff refetch through the authorized legal/privacy routes.

## Delivery, durability and scope

`save()` derives committed-domain before/after effects, stores notifications and per-device push outbox records in the domain transaction, and issues PostgreSQL NOTIFY pointers within that same transaction. Other API processes LISTEN and rehydrate current visibility before streaming; each process suppresses its own loopback. NOTIFY is commit-only. Disconnected listener recovery asks every mounted resource to refresh. Client reconnect must still refetch because resource invalidation has no Last-Event-ID history.

A mutation that queued outbox rows kicks the push worker as soon as it commits, so a push leaves within moments of the action; the kick is non-blocking and cannot fail the request. The worker is single-flight per process: a kick that lands mid-drain makes the running drain take one more pass instead of starting a second one, and the lifecycle tick remains the retry backstop. The push worker leases up to 25 records for five minutes, reads the domain snapshot once per leased batch, processes at most 10 leased rows concurrently, and drains subsequent due batches without waiting for another polling tick. It retries from 30 seconds exponentially up to one hour, permits eight attempts, and expires undelivered outbox records after 48 hours; inbox history is retained. Expired outbox records, deleted notifications, revoked memberships/assignments, and rebound device ownership are rechecked before every attempt. This is at-least-once delivery: a process crash after provider acceptance but before database acknowledgement can repeat a push; consumers deduplicate by notificationId. Outbox stores IDs, status and safe provider codes, never copied tokens/message bodies. Provider health is described in [Deployment](DEPLOYMENT.md#2-required-environment-and-secret-files). Unclaimed announcement delivery is a separate best-effort after-commit fan-out with no per-user outbox row or durable retry.

The same bounded system tick (default 30 seconds, configurable `GRIDGO_LIFECYCLE_INTERVAL_MS`, minimum one second) closes up to 100 elapsed issue windows using existing configured issue-window hours, with the domain transaction lock preserving no-double-mutation behavior. The same tick also writes at most 100 production-inactivity nudges for shops that have not made the next production move within the live `productionNudge` policy. It still does not invent balance reminders or issue-window near-expiry pings. No bank refund, team ACL, or other monitoring channel is invented.

Current work and file access follow [Operational Model v2](OPERATIONAL_MODEL_V2_API.md#selecting-an-actor-role) and [Storage API](STORAGE_API.md). A legacy assigned single order-job row does not preserve order/inbox access after the parent order is reassigned. Multiple active order jobs without a primary supplier retain their explicitly assigned supplier relationship. Inbox ownership is absolute even for administrators.

User action acknowledgements remain durable inbox records but use silent inbox invalidation, with no push/SSE banner. Every implemented domain event writes a durable inbox row to each current `ops_admin` and `super_admin` membership, with `appRole` set to that membership, so Super Admin is never left with invalidate-only refresh. Actor-silent still applies to the person who just performed the action. Draft orders do not alert. Both privileged roles are eligible for push/SSE banners; their own actions remain silent. Domain push title/body are `GRIDGO update` / `Open GRIDGO for the latest update.`, keeping payout amounts and private rejection reasons in the authenticated inbox; announcements and season windows preserve their explicitly public copy (season rollout and timing: [Season windows API](SEASON_WINDOWS_API.md)). Every push data object keeps the existing allowlist. A push may carry a collapse key so a newer notice replaces the previous one on the lock screen (Android `tag`/`collapse_key`, APNs `apns-collapse-id`); Clients waiting alerts, Knock alerts (`express-knock-<shopId>`, [Express API](EXPRESS_API.md#knock-a-closed-shop)), and rider dispatch offers use it ([Express API](EXPRESS_API.md#clients-waiting)). Important announcements retain existing push behavior; no unconfigured preference system is assumed.

## Coverage of the approved 52-case matrix

“Durable” below means owner-scoped inbox plus optional outbox push, with silent screen invalidation always independent. Self-actions use inbox plus silent refresh. Every resource read still authorizes independently.

| # | Case | Implemented effect / deliberate boundary |
|---|---|---|
| 1 | Application submitted/resubmitted | Existing Ops submission writer now keys application revision; applicant identity/approval and reviewer queues invalidate. |
| 2 | Approved/rejected/needs changes | Existing applicant decision notification preserved, or derived when missing; privileged decision copies added; pending/rejected applicant can read own case decision. |
| 3 | Suspended | Existing applicant decision durable; identity/eligibility refresh; current work access and replay/push denied while suspended. Known active assigned work sends Operations an actionable reassignment-review notice; no undefined Super Admin severity threshold alert. |
| 4 | Restored | Existing restore decision durable; only actual decided membership/case restores; identity/dispatch/services refresh. A restore that also brings lines back (`restoreServiceIds`) sends the supplier one "Your shop is back on GRIDGO" notice and suppresses the per-line supplier service notice; Operations keep per-line copies. |
| 5 | Role granted/removed | Affected identity durable access notice and all resource-cache invalidation; privileged changes notify other Super Admins; current membership and last-admin gates retained. |
| 6 | Order submitted/checkout | Submitted order alerts Ops; client acknowledgement inbox only; existing checkout QA/payment alerts retained; orders/jobs refresh. Drafts do not alert Ops. |
| 7 | Artwork correction requested | Client/shop state notifications now occurrence-aware; client-initiated proof revision alerts Ops. Actor gets silent inbox refresh. |
| 8 | Corrected artwork submitted | Correction → submitted/needs_qa alerts Ops with new occurrence; cancellation does not; all related order/job views refresh. |
| 9 | Proof ready | Client proof-ready notification per transition occurrence; current file/owner checks retained. |
| 10 | Proof approved/revision | Ops and assigned supplier decision notice; owner current-state transition gates retained. |
| 11 | Supplier assigned | New supplier assignment inbox; client safe assignment status; jobs/orders/payouts refresh. Multi-job hint IDs retain order-ID contract. |
| 12 | Decline/replacement found | Ops/client generic reassignment notice, new supplier assignment; old supplier minimal removal only; the [decline response](OPERATIONAL_MODEL_V2_API.md#supplier-decline) exposes no replacement private fields. |
| 13 | Decline/no replacement | Ops needs-supplier alert, client assignment status; old supplier removal; existing replacement/accepted-term matching logic retained. |
| 14 | Supplier accepts/can start | Existing shop milestone and added safe client acceptance status; related views refresh; approved current membership required. |
| 15 | Quote ready/revised | Existing final-quote milestone and privileged progress notice per occurrence, including unpaid quote revisions that keep awaiting_checkout; quote/payment/accepted-commercial gates unchanged. |
| 16 | Cancelled | Existing client/supplier/rider cancellation milestone and silent removal; reason/state/payment gates retained; no refund execution claim. |
| 17 | Payment submitted/resubmitted | Separate installment/source-submission occurrence; retries deduplicate including tombstoned notifications. Ops actionable alert. |
| 18 | Payment confirmed | Client and privileged confirmation durable per installment; clearing an active delivery final-balance gate alerts its assigned rider once; orders/jobs/payout projections refresh. |
| 19 | Payment rejected | New rejection occurrence per attempt in client and privileged inboxes; client safe copy, authenticated order holds detailed reason. |
| 20 | Balance due/reminder | Existing payment state/collection-balance messages and silent order refresh. No automated reminder enabled: matrix approves no business reminder cadence/preferences. |
| 21 | Credit/refund adjustment | Existing credit account/ledger changes generate owner and privileged credit notices and credits refresh. No bank/provider refund workflow is invented. |
| 22 | Production started | Existing client/shop lifecycle notices; actor silent; order/job/payout refresh. |
| 23 | Legacy supplier self-QC | Existing role-specific compatibility milestone, occurrence-aware; actor silent and other screens refreshed. New supplier flow skips this state. |
| 24 | Packaging ready | Direct production-to-ready transition writes client/shop progress and one offer occurrence per approved rider; duplicate derivation deduplicates. Ready means packed, with joint supplier/rider QC still required at pickup. |
| 25 | Delayed/promise at risk | Supported order/deadline changes invalidate authorized views. No direct delay-report route exists. The one configured production cadence is `productionNudge` on `GET`/`PATCH /settings`: while a shop-owed job stays in `payment_authorized`, `production`, or `supplier_self_qc` without a shop production move, the lifecycle tick writes `shop_production_inactive` (and `ops_production_inactive` only on the last repeat). Desk sets enabled, the first wait, the repeat, and the stop count, in seconds, minutes, hours, or days. The supplier phone plays `notification_alert.mp3` on Android channel `gridgo_production_nudge` and as the APNs sound; every other type stays on `gridgo_default` with `sound: "default"`. A shop move resets the clock. Changing the policy does not rewrite rows already sent. `enabled: false` writes nothing. |
| 26 | Offer available | Current approved membership riders, same contained-pickup eligibility exclusion as accept/offers; durable single offer occurrence. |
| 27 | Assigned/accepted | Existing role-specific client/shop/winner notices and board refresh; office-client safe copy preserved. |
| 28 | Offer withdrawn/lost | Every prior eligible rider gets minimal dispatch removal; no winner/customer details or losing-rider personal notification. |
| 29 | Pickup failure | Ops/Super Admin escalation notice plus assigned supplier issue notice with failed check codes and the rider’s correction note; quality failures and count mismatches both block pickup and refresh order views. |
| 30 | Pickup resolved | Existing rider resolution retained once; supplier resume notice; order/escalation refresh; repeat-check gates retained. |
| 31 | Picked up | Existing supplier/client role-specific milestone; office-transfer copy retained; rider actor silent. |
| 32 | Out for delivery | Existing delivery/office-transfer distinction; related order/job/dispatch refresh. |
| 33 | GPS/ETA | Source `recordedAt` preserved as ping `at`; rejects invalid/stale/future fixes and ignores older repeats; authorized location refresh only; no GPS push. |
| 34 | Tracking stale/recovers | API exposes original fix timestamp and accuracy; consumer computes stale label. No configured sustained-stale Ops SLA or native background GPS is invented. |
| 35 | Delivered | Existing client delivery notification plus supplier fulfilment status; issue/payout views refresh, proof/final-balance gate retained. |
| 36 | Office collection ready | Existing office-ready/settle-then-collect notification; location/identity restrictions retained. |
| 37 | Counter collected | Existing client “Collected” notification plus supplier fulfilment status; Ops-only settled-balance gate retained. |
| 38 | Client issue reported | Existing Ops acknowledgement/hold plus supplier safe issue status and payout hold; claims details remain Ops-only. |
| 39 | Issue resolved/dismissed | Client/supplier safe issue status notice; order/claims/payout refresh; no executed-refund assertion. |
| 40 | Hold/reason changed | Supplier hold notice per claim/order occurrence; internal reasons kept off push; Ops finance refresh. |
| 41 | Hold released | Supplier release notice only when the aggregate order/claim hold clears; privileged claim decisions remain durable even while another hold stays active; means checks may continue, never paid. |
| 42 | Payout released/attention | Explicit and automatic released milestones emit supplier notice keyed by milestone. Existing rejected release request remains explicit API error; no fabricated successful transfer or unconfigured persistent failure monitoring notice. |
| 43 | Issue window expiry | Bounded periodic worker closes actual configured windows, emits current order/job/payout effects, cannot double-close; near-expiry reminders deliberately disabled absent policy. |
| 44 | Service submitted/expanded | Entering pending-verification state alerts Ops; subsequent pending edits silently refresh the review queue; supplier service status and public eligible catalog refresh. |
| 45 | Service verified/suspended/withdrawn | Reviewer decision durable to owner; withdrawal silent; catalog/service/availability refresh. Existing order snapshots untouched. |
| 46 | Listing/stock/shop availability | Silent generic public catalog hints and authorized supplier availability/identity refresh. No general customer broadcast. |
| 47 | Fees/zones/settings | Authorized settings refresh; generic public catalog/quote refresh; no retrospective accepted commercial change or private settings payload. |
| 48 | Read/unread/delete | Owner-only mutation retained, same-owner other-device inbox hint; role-scoped snapshot read-all leaves concurrent/new and other-role records unread. |
| 49 | Login/logout/switch/access | Existing claim/release ownership retained; selected-role membership checked; stale current notifications suppressed; consumer account cache/stream teardown supplied by app workers. |
| 50 | Announcement | Membership audience selection and role/app-aware routing; everyone reaches unclaimed installs; [release broadcasts](RELEASE_ANNOUNCEMENTS_API.md) reach only matching retained app roles, with the same exact anonymous data. |
| 51 | Reconnect/foreground | SSE replay uses current authorization/projection; unsupported cursor remains 409; consumer refetch contract plus all-resource server LISTEN-recovery refresh. |
| 52 | Role anomaly/delivery failure | Privileged membership mutation alerts other Super Admins; durable outbox failure/attempt/code state and provider health expose delivery trouble. No unconfigured alert channel, anomaly heuristic or recipient preference invented. |

## Verification limits

Local tests use disposable PostgreSQL and signed test-only Clerk JWTs. The existing file/proof authorization tests cover PostgreSQL metadata; live MinIO, Clerk service login, native APNs/FCM credentials, real handsets and background GPS are not certified by this change. PostgreSQL NOTIFY is not a client replay log; a disconnected app must refetch active resources. Delivery requires deployment of the forward migration and separately installed provider credentials.

An own-account `role_changed` push may reach the account's still-owned device whose app role was just removed, provided the notification has no order/case pointer. Its title/body remain generic. This narrow delivery exception does not permit opening protected work or receiving old role notifications.

Listing review and product-type requests emit `catalog_review_pending` / `catalog_review_decided` durable inbox rows to the owning supplier and every current Operations/Super Admin membership, plus scoped `catalog` invalidation. Review changes use the transaction/save/outbox boundary. See [listing review](SUPPLIER_CATALOG_API.md#listing-review-and-product-type-picker).

Featured Prints curation emits `featured_prints_updated` durable inbox rows to every current Operations/Super Admin membership (no push), plus generic `catalog` and staff `notifications` invalidation. Selection, audit and inbox rows commit together. The public Home read contains only approved anonymous product cards; see [Featured Prints](FEATURED_PRINTS_API.md).

Paper-invoice promises write `physical_invoice_promised` to the owning client's inbox when Operations/Super Admin first sets or changes `promisedDeliveryAt`. The body states the paper invoice delivery date and time in Asia/Manila. Repeating the same promise does not notify again. This uses the ordinary notification/outbox boundary at `save()`; no separate push sender is required.

### Exclusive rider job alerts

`dispatch_available` follows the exclusive timed offer in
[Rider map home API](RIDER_MAP_HOME_API.md): approved active rider membership,
review-data pool separation, an unassigned `ready_for_dispatch` order, no
independent work hold, and a journey to deliver (including hub transport).
Only the current unexpired reservation recipient receives the alert. There is
no distance, zone, vehicle, online or active-trip eligibility filter. The server
rotates least recently offered first, stable user ID ties, re-offers after an
unanswered offer with back-off, and alerts every Operations/Super Admin
membership once per order when the pool is first exhausted.

The inbox occurrence is unique per reservation and rider, including soft-deleted
rows. Existing device registration and role routing determine which phones enter
`notification_push_outbox`; an absent or pruned token receives nothing. Android
notification permission remains the phone's preference. The worker rechecks
membership, current reservation, expiry and job availability before sending or
retrying. Push uses fixed customer-free copy and the existing `orderId` deep link
on `gridgo_default`; no offer metadata, money or signature enters push data.
Each push is one live notification per order: it carries the collapse key
`dispatch-offer-<orderId>` (Android `tag`, APNs `apns-collapse-id`), so a
re-offer replaces the earlier notification, and its FCM `ttl`/`apns-expiration`
end at the reservation's own `expiresAt`, never a fixed timeout.

Work holds remove dispatch offers and suppress their existing inbox/replay and queued push alerts. Refund-only changes also invalidate the prior rider pool; a stale accept returns `409 dispatch_paused` with a plain message and makes no assignment. Withdrawing or rejecting a refund restores eligibility only when no other work hold remains.

## Private order calls

`calls` invalidates carry only the order ID and are explicitly addressed to the
two call parties. They never expand to staff or other order participants.
Clients refetch authorized call state and signalling; the SSE frame contains no
SDP, ICE, name or credential. App reconnect/focus and an active-call two-second
HTTP polling fallback recover dropped pointers. Call GET/POST permissions use
current order assignment and database memberships, including after reassignment.

`order_call_incoming` (callee) and `order_call_missed` (callee after timeout,
decline or cancellation) use the normal durable inbox/outbox. Incoming pushes
are high priority, have zero provider storage TTL and are suppressed after their
ring deadline or termination. Push data remains the four-field allowlist.
`order_call_activity` gives each Operations/Super Admin membership a generic
lifecycle notice without access to call records or signals. Full API/app behavior:
[Calls API](CALLS_API.md).

### Rider delivery milestones

`POST /dispatch/:id/milestones` writes `rider_delivery_milestone` inbox rows to the owning client and every current Operations/Super Admin membership. It queues `orders`/`dispatch` invalidation before `save()`; push/SSE delivery occurs after commit. Duplicate milestone submissions retain the original event without another notification. Position uploads remain polled via the [location contract](OPERATIONAL_MODEL_V2_API.md#rider-location), without a push for every GPS fix.

## Chat push delivery and app requirements

Operations/Super Admin replies to a client, supplier or rider support thread
create `support_message` for that thread's owning user and `appRole`. The message,
inbox row and device outbox commit together under the support-chat lock followed
by the domain lock. Delivery uses `save()` and its after-commit drain, including
when the recipient has no live stream. Staff-to-staff threads are unchanged.

Chat routing contracts:

| Type | Recipient app | Tap destination |
|---|---|---|
| `support_message` | Client, supplier or rider, matching the thread's party role | Exact support thread from the authenticated notification's `threadId` |
| `delivery_message` | Client or rider | Delivery chat for `orderId` |
| `pickup_chat_message` | Supplier or rider | Pick-up chat for `orderId` |

Push data remains limited to `notificationId`, `type`, `orderId` (when present)
and `at`. Support pushes do **not** add a thread ID to that allowlist: on tap,
`PATCH /notifications/:notificationId` with `{ "read": true }` returns
`notification.threadId`; the authenticated inbox list also includes it. Open
`GET /support-chat/threads/:threadId` after resolving it. Do not guess the most
recent thread. Missing/deleted notifications or inaccessible/closed chats need
a safe in-app fallback. Message text and photos never enter push or inbox copy.

The first message creates a notice. Further messages to the same recipient and
conversation share its still-unread, non-deleted notice for five minutes from
that notice's creation; suppressed messages do not extend the window. The first
message after expiry creates another notice. Reading/deleting the inbox notice
also ends its suppression. Support windows are per thread and party app;
delivery and pick-up windows are per order and assigned rider. A previous
rider's notice cannot silence the new rider. Historical delivery notices without
a rider scope do not suppress the first new scoped notice. Chat read receipts
and notification read state remain separate.

Client/rider requirements (and supplier parity for support/pick-up):

- Create Android channel `gridgo_default` with audible default sound and suitable
  importance before token registration; use the same channel for foreground
  local presentation. The server now explicitly sends
  `android.notification.sound: "default"` for these types and already sends
  `apns.payload.aps.sound: "default"`. Android 8+ channel settings still govern
  sound; re-creating a previously silent channel does not reset its settings.
  The app must handle that existing-channel case and notification permission.
- Register/refresh a native provider token using authenticated `POST /devices`
  with the correct `appRole` (`client`, `rider`, or `supplier`) and `tokenProvider`.
  Supplier builds that can answer knocks include `"capabilities":["express_knock"]`
  on each [registration](OPERATIONAL_MODEL_V2_API.md#post-devices). The push
  outbox checks this per native device at enqueue and delivery. Eligible web
  subscriptions still receive browser alerts once a phone enables Knock.
  Signed-out/unclaimed tokens never receive personal chat pushes.
- Handle all relevant types above both on notification tap while backgrounded
  and on cold start. Defer navigation until authentication/navigation are ready;
  deduplicate by `notificationId`. Preserve authorization when fetching the chat.
- Verify on two real phones with the apps backgrounded and closed, including
  a first message, a burst, a message after five minutes, and tap routing. Local
  PostgreSQL/fake-FCM tests establish the server path, not handset permissions,
  installed channels, native sound, provider credentials or production delivery.

FCM field semantics: [Android notification payload](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages#AndroidNotification).
