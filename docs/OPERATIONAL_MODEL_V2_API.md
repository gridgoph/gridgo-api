# GRIDGO Operational Model v2 API

Progressive fee schedules, locked cart groups, scheduled settings/preview, and staff working: [Service fee API](SERVICE_FEE_API.md). Flat-rate examples below describe retained legacy snapshots unless stated otherwise.

This is the rebuild contract for the three mobile apps and Operations web portal. Field names, enum values, money units, authorization, and state transitions are case-sensitive. `docs/STORAGE_API.md` and `docs/TAXONOMY_API.md` remain authoritative for file bytes and taxonomy structure.

Staff `/users`, `/claims` and `/escalations` lists support compatible, opt-in
[`limit`/`cursor` pagination](STAFF_LIST_PAGINATION_API.md). Omitting both parameters preserves the complete legacy response.

## Conventions

- Bearer auth: `Authorization: Bearer <Clerk session JWT>` except `/health`, `/catalog`, `GET /public/payment-qr`, `GET /public/announcement-images/:fileId`, `POST /webhooks/clerk`, and the two device-registration routes below, which accept a call with **no** `Authorization` header from a phone that has not signed in. Sending an *expired* token is still `401` — omit the header entirely to register anonymously.
- Money: integer PHP minor units. Never send formatted peso strings as amounts.
- Errors: `{ "error": "snake_case", "message": "concrete problem and recovery", ...details }`.
- Membership roles: `client`, `supplier`, `rider`, `ops_admin`, `super_admin`. Clerk claims and metadata never grant them.
- Approval cases: `pending | approved | suspended | rejected`. Rider cases require `approved`; complete pending shops can receive online work under [supplier verification limits](SUPPLIER_VERIFICATION_API.md).
- Client `accountType`: `individual | business | organization`. Clerk self-activation creates an `individual` client; Operations can update the profile later.

### Selecting an actor role

Authenticated domain requests may send `X-GRIDGO-Role` with one of the caller's memberships; CORS permits this header. It selects authorization and response projection without changing the stored primary role. Unknown or missing memberships return `403 forbidden`. Fixed auth projections, activation, and enrollment keep their URL-selected bootstrap behavior. `/auth/me` still returns all memberships; a supported header projects `user.role` and approval when that membership exists, otherwise it returns the bootstrap identity needed for enrollment.

Without the header, primary-role compatibility remains, except `/dispatch/offers` and `POST /dispatch/*` infer a held rider membership for non-Operations actors, and `/jobs` infers a held supplier membership. Location GET does not infer rider. Explicit role selection also limits approval-decision audit authority to that role; requests without it keep existing administrator precedence. Account-profile routes, including `POST /me/business-apply`, still require a persisted client primary row during the compatibility window (`409 client_profile_unavailable` otherwise).

Supplier order access follows shop verification policy. Rider order and dispatch access requires approval or active [Starter status](RIDER_ONBOARDING_API.md#start-riding-and-dispatch). Rider order reads expose assigned work and eligible dispatch offers; other riders' active jobs are excluded. Reassignment removes the former assignee's access. File rules are in [Storage API](STORAGE_API.md#post-filesfileidattach--bind-to-a-domain-record).

`GET /users?role=` remains a membership directory filter, not an actor selector. It includes secondary memberships and projects that role's profile/approval; without the filter it retains the primary-user directory.

Staff-only `GET /users?role=supplier` rows additionally include `contactName` from the current supplier profile, or `null` when absent. The account-holder `name` stays unchanged; non-supplier rows omit `contactName`.

## Complete route index

| Method | Path | Authorization | Contract |
|---|---|---|---|
| GET | `/health` | public | service/database/storage/push health, plus `commit`/`builtAt` build identity |
| GET | `/catalog` | public | demo product catalogue |
| POST | `/auth/signup` | removed | always `404`; sign-up is owned by Clerk |
| POST | `/auth/login` | removed | always `404`; sign-in is owned by Clerk |
| POST | `/auth/clerk/activate` | Clerk JWT | create or add only the caller's personal client membership after Google/email SSO |
| POST | `/auth/clerk/enroll/supplier` | Clerk JWT + `Idempotency-Key` | create or add a pending supplier membership/profile and draft category services |
| POST | `/auth/clerk/enroll/rider` | Clerk JWT + `Idempotency-Key` | create or add an unsubmitted pending rider membership/profile |
| POST | `/me/business-application` | client membership + `Idempotency-Key` | submit a pending business-client application without removing personal access |
| POST | `/me/approval-cases/rider/submit` | rider membership + `Idempotency-Key` | idempotently confirm the current-licence gate and submit the pending case |
| POST | `/me/approval-cases/:kind/reapply` | matching membership + `Idempotency-Key` | rejected applicant resubmission for `business-client`, `supplier`, or `rider` |
| GET | `/auth/me` | authenticated | identity plus every DB membership and approval-case summary; refreshes the person name and email copy from Clerk (waits at most 1 s for Clerk; otherwise answers with the stored name, email and photo and the current standing and memberships, and a late Clerk answer is discarded) |
| POST | `/webhooks/clerk` | Clerk Svix signature | refresh the person copy for a mapped account after a Clerk dashboard edit |
| GET | `/auth/me/client` | client membership | client profile, business case, and capabilities |
| GET | `/auth/me/supplier` | supplier membership | supplier profile, case, readiness, and capabilities |
| GET | `/auth/me/rider` | rider membership | rider profile, case, document summaries, and capabilities |
| GET | `/auth/me/ops` | `ops_admin` membership | fixed Operations projection |
| GET | `/auth/me/admin` | `super_admin` membership | fixed Super Admin projection |
| GET | `/approval-cases?status=&kind=&cursor=` | super | submitted cases ordered oldest first; defaults to pending; `status=suspended` lists suspended accounts |
| GET | `/approval-cases/:caseId` | super | applicant profile, kind-specific review data, readiness, suspended service lines, and immutable history |
| POST | `/approval-cases/:caseId/approve` | super | pending → approved with expected version and idempotency key |
| POST | `/approval-cases/:caseId/reject` | super | pending → rejected; reason required |
| POST | `/approval-cases/:caseId/suspend` | super | approved → suspended; reason required |
| POST | `/approval-cases/:caseId/restore` | super | suspended → approved; restore note required; optional `restoreServiceIds` brings named lines back in the same transaction |
| POST | `/auth/logout` | authenticated | optionally releases this phone back to unclaimed; the client signs out of Clerk |
| POST | `/files` | purpose role | streamed upload; see storage contract |
| GET | `/files/:fileId` | file owner/related order or service/ops/super | public metadata |
| GET | `/files/:fileId/download-url` | same as file read | five-minute signed GET |
| POST | `/files/:fileId/attach` | file owner + parent owner/assignee | attach opaque file ID |
| DELETE | `/files/:fileId` | purpose-specific; see Storage API | safe delete lifecycle |
| GET | `/devices` | authenticated | caller's own push registrations |
| POST | `/devices` | authenticated **or** anonymous | register this phone's push token against the caller, or unclaimed when no bearer token is sent |
| POST | `/devices/unregister` | authenticated **or** anonymous | stop push to one of the caller's own phones; an anonymous call may remove only an unclaimed registration |
| POST | `/announcements` | ops/super | one general message to an audience; `everyone` also reaches unclaimed handsets |
| GET | `/notifications` | authenticated | caller's notifications, newest first |
| GET | `/notifications/stream` | authenticated | caller-scoped SSE notification delivery and resume |
| PATCH | `/notifications/:id` | notification owner | set `{read:true|false}` |
| PATCH | `/notifications/read-all` | notification owner | mark caller's list snapshot read |
| DELETE | `/notifications/:id` | notification owner | persistent soft delete from caller's inbox |
| GET | `/settings` | authenticated | versioned service-fee rate, global issue window, delivery bands, and payment QR (`imageUrl` when one is uploaded) |
| PATCH | `/settings` | ops/super | audited compare-and-swap update of any operational setting |
| POST | `/settings/payment-qr` | ops/super | activate a ready `payment_qr` file as the platform receiving plate |
| GET | `/public/payment-qr` | public | current ready payment-QR bytes; `404` if none uploaded |
| GET | `/supplier-payment-terms[?supplierId=]` | supplier own; ops/super any | supplier delivery and pickup payment-plan preferences |
| PATCH | `/supplier-payment-terms` | supplier | update the caller's payment-plan preferences |
| GET | `/credits/balance` | client own; ops/super any `?clientId=` | pilot grant ledger only |
| POST | `/credits/authorize` | authenticated | retired: always `410 payment_route_retired` |
| POST | `/credits/grant` | super | non-cash pilot grant; audited |
| GET | `/users[?role=]` | ops/super | public-user directory |
| GET | `/users/:id` | ops/super | one public user; supplier detail also includes verification documents |
| PATCH | `/users/:id/shop` | owning supplier; ops/super any supplier | replace supplier shop pin; existing orders are unchanged |
| GET | `/users/:id/verification-documents` | owning supplier; ops/super any supplier | private attached verification-document metadata |
| GET, PATCH, DELETE | `/me/payout-account` | supplier | where this shop wants payouts sent: wallet, account name, number, and the receiving-QR file |
| GET | `/users/:id/payout-account` | owning supplier; ops/super any supplier | that shop's payout account with `shopName`, for the release desk |
| PATCH | `/users/:id/role` | super | role change; audited |
| POST | `/users/:id/verification` | super | [supplier or rider verification](#post-usersidverification) for a current membership |
| GET | `/zones` | authenticated | address-zone records; order creation requires an active zone code, but zone fees are not used for v2 pricing |
| POST | `/zones` | super | create zone |
| PATCH | `/zones/:idOrCode` | super | update zone |
| GET | `/taxonomy` | authenticated | flat taxonomy plus derived `categoryTree` |
| POST | `/taxonomy/categories` | super | create category |
| PATCH | `/taxonomy/categories/:idOrCode` | super | update category |
| POST | `/taxonomy/subcategories` | super | create subcategory |
| PATCH | `/taxonomy/subcategories/:idOrCode` | super | update subcategory |
| POST | `/taxonomy/materials` | super | create material |
| PATCH | `/taxonomy/materials/:idOrCode` | super | update material |
| POST | `/taxonomy/finishes` | super | create finish |
| PATCH | `/taxonomy/finishes/:idOrCode` | super | update finish |
| DELETE | `/taxonomy/categories/:idOrCode` | super | delete an unused, unseeded category (`409 catalog_entry_in_use` / `catalog_entry_shipped` otherwise; see `docs/TAXONOMY_API.md`) |
| DELETE | `/taxonomy/subcategories/:idOrCode` | super | delete an unused, unseeded print job (same refusals) |
| GET | `/supplier-services[?supplierId=&state=]` | supplier own; ops/super any | service catalogue |
| POST | `/supplier-services` | supplier | create `draft` service |
| GET/PATCH | `/supplier-services/:id` | owner supplier; ops/super read, limited edit | service detail/edit |
| POST | `/supplier-services/:id/submit` | owner supplier | request verification |
| POST | `/supplier-services/:id/verify` | ops/super | make service `live`; owner must have active pending/approved supplier standing |
| POST | `/supplier-services/:id/suspend` | ops/super | suspend; reason required |
| POST | `/supplier-services/:id/withdraw` | owner supplier | withdraw from new matching |
| GET | `/orders/:id/eligible-suppliers` | ops/super | explainable approved/live matches |
| GET | `/orders` | role-scoped | caller-visible order list |
| GET | `/orders/:id` | related party/ops/super | role-filtered order detail |
| POST | `/orders` | client | draft/submit order and return estimate range |
| POST | `/orders/:id/transition` | edge-specific role | unchanged QA/production edges below |
| POST | `/orders/:id/decline` | assigned active supplier | [decline response](#supplier-decline) |
| POST | `/orders/:id/payments/:installment/submit` | owning client | submit QR reference and optional uploaded receipt |
| POST | `/orders/:id/payments/:installment/confirm` | ops/super | manual confirmation |
| POST | `/orders/:id/payments/:installment/reject` | ops/super | reject submitted reference with client-visible reason |
| POST | `/orders/:id/milestones/:code/release` | ops/super | retry an eligible collection-capped supplier payout |
| GET | `/claims` | ops/super | list claims; filters `orderId`, `status` |
| POST | `/claims` | ops/super | raise claim; holds unless `hold:false` |
| GET | `/claims/:id` | ops/super | claim detail |
| POST | `/claims/:id/hold` | ops/super | hold payout; reason required |
| POST | `/claims/:id/release` | ops/super | release hold; reason required |
| GET | `/issues[?orderId=&status=]` | client own/supplier own orders/ops/super | issue list |
| GET | `/issues/:id` | related client/supplier/ops/super | issue detail |
| POST | `/orders/:id/issues` | owning client, within window | issue + automatic payout-hold claim |
| POST | `/orders/:id/confirm` | owning client, within window, no open issue | client confirms the order arrived fine; closes the window now as `completed` |
| GET | `/orders/:id/physical-invoice` | owning client | the paper-invoice request on this order, else `404 physical_invoice_not_found` |
| POST | `/orders/:id/physical-invoice` | owning client | [request a paper invoice](#physical-invoice-request); one per order |
| PATCH | `/orders/:id/physical-invoice` | ops_admin, super_admin | [promise when the paper invoice arrives](#physical-invoice-request) |
| POST | `/issues/:id/resolve` | ops/super | resolve/dismiss, optionally release claim |
| GET | `/escalations[?status=&orderId=]` | ops/super | pickup escalations |
| POST | `/escalations/:id/resolve` | ops/super | instruction/resolution; rider must recheck |
| GET | `/audit` | ops/super | platform audit with existing filters |
| GET | `/dispatch/offers` | approved rider/ops/super | exclusive timed offer plus assigned dispatches; [map-home contract](RIDER_MAP_HOME_API.md) |
| POST | `/dispatch/:id/decline` | current offered approved rider | decline by offerId and cascade to next rider |
| POST | `/dispatch/:id/accept` | approved rider | assign self to ready dispatch |
| POST | `/dispatch/:id/pickup-checklist` | assigned approved rider | record counts and pass or escalate all six checks |
| POST | `/dispatch/:id/milestones` | assigned approved rider | [delivery milestones](#delivery-milestones) |
| GET | `/ops/orders/:id/location-diagnostics` | ops/super | [ping diagnostics](#operations-and-diagnostics) |
| POST/GET | `/dispatch/:id/location` | POST assigned approved rider; GET related parties/ops/super | [location contract](#rider-location) |
| GET | `/ops/riders/locations` | ops/super | [active rider map](#rider-location) |
| GET | `/ops/push/stats` | ops/super | [push reach and delivery](#get-opspushstats) aggregates |
| POST | `/dispatch/:id/delivery` | assigned rider | file-backed delivery evidence; opens issue window |
| POST | `/dispatch/:id/proof` | authenticated | retired: always `410 dispatch_proof_route_retired` |
| GET | `/jobs` | active supplier | only the caller's assigned supplier jobs |

## Clerk identity and role provisioning

Clerk owns sign-up, sign-in, password recovery, Google SSO, sessions, and JWT refresh. The API has no passwords or locally issued sessions. The former `/auth/signup` and `/auth/login` endpoints return `404 not_found`.

The first authenticated activation creates an `individual` client identity, membership, and profile. The same fixed endpoint may add a client membership to an already-mapped non-client identity. Supplier, rider, Operations, and Super Admin access comes only from database memberships. Clerk client-settable metadata is ignored, and supplier/rider approval remains a separate Postgres case.

A `PATCH /users/:id/role` change into supplier or rider resets legacy verification to `unverified` and any existing case of that kind to `pending`. Re-promoted users must earn approval again. A canonical case decision after the applicant loses the matching membership returns `409 approval_case_role_mismatch` and changes nothing.

`GET /auth/me` returns the identity plus every membership and approval-case summary. After the JWT maps to a GRIDGO account, the handler loads the Clerk user and refreshes only the person copy: display name from first + last name (else username, else the email local part) and primary email. Shop name, pin, floor phone, and supplier floor contact are not overwritten. A Clerk email that already belongs to another GRIDGO account is left on the previous value rather than merged. A Clerk Backend read failure leaves the stored copy in place so the shop is not signed out. The fixed projections `/auth/me/client`, `/auth/me/supplier`, `/auth/me/rider`, `/auth/me/ops`, and `/auth/me/admin` derive the required membership from the URL alone; request JSON can never select or grant one. A verified but unmapped Clerk subject stays `401 unmapped_identity` so a shop app can open apply. An invalid, expired, or unsigned token stays `401 unauthorized` and must not be treated as a new application. A mapped identity missing the required membership receives `403 supplier_account_not_found` on `/auth/me/supplier` and `403 membership_required` (with `requiredRole`) on the other four projections.

### `POST /users/:id/verification`

Super Admin only. The dashboard can send `{"status":"approved"}` for a client who opened a shop or applied as a rider. The request accepts `status` (`approved`, `rejected`, `pending`, `unverified` or `suspended`), optional `reason` or `note`, and optional `kind` and `expectedVersion`. Send `rejected` with the reason to explain what needs correction. Use `pending` to return an application to the queue. For specific rider document corrections use [the rider re-upload request](RIDER_ONBOARDING_API.md).

- Only current supplier and rider memberships qualify. A secondary role requires its own application. An audited primary-role assignment can still receive its first case through this route. An unknown user returns `404 user_not_found`. A user with no eligible role or an ineligible choice returns `400 not_verifiable_role`. Verification never creates a membership.
- Without `kind`, approval and rejection can select a single pending application only if every other eligible role is already approved. A rejected, suspended or unverified role still requires a choice when another role is pending. Other decisions require a single eligible role or an explicit `kind`. Multiple candidates return `409 verification_kind_required` with `kinds: ["supplier", "rider"]` and no writes. Retry with an explicit choice, for example `{"kind":"supplier","status":"approved","expectedVersion":2}`. Rider approval still requires the existing evidence, submission and consent checks.
- If supplied, `expectedVersion` must be a positive integer (`400 expected_version_required`) matching the selected case (`409 approval_case_stale` on mismatch). Each status change on an existing case increments its version and records an immutable event. Legacy `unverified` maps to case status `pending`.
- Success returns `200` with the selected role's `user`, the `approvalCase` summary and, for suppliers, `verificationDocuments`. The decision, `user.verification` audit record and any notifications commit together. Only a matching primary role receives legacy verification fields. The person's primary role, client profile, other cases and Clerk sign-in stay unchanged.
- The staff directory (`GET /users?role=supplier` or `GET /users?role=rider`) shows a secondary role's own `verifiedAt`, `verifiedBy` and `verificationNote` from its decision and history. A pending secondary role inherits no decision details from the primary account. Rider review notifications follow actual case status changes, so sending `unverified` for a pending rider sends no new alert.

### `POST /webhooks/clerk`

Public. No Bearer token. Body is the raw Clerk webhook payload. Required headers: `svix-id`, `svix-timestamp`, `svix-signature`. Verified with `CLERK_WEBHOOK_SIGNING_SECRET` through `@clerk/backend/webhooks`. A missing secret is `503 webhook_unconfigured`. A bad signature is `400 invalid_webhook`.

Handles `user.updated` and `user.created` with the same person-copy rule as `/auth/me`. An unmapped Clerk user is ignored (`200 { ok: true }`) — accounts are still created only by activate/enroll. `user.deleted` is ignored in this pass. Applying an already-current copy is a no-op.

`PATCH /users/:id/role` refuses to demote the platform's only Super Admin: because administrator bootstrap closes permanently after first use, removing the last `super_admin` would lock role management. The attempt returns `409 last_super_admin`; promote another user to `super_admin` first.

`PATCH /users/:id/account` allows Operations to suspend or restore clients, shops and riders. Only Super Admin may change an identity with an Operations or Super Admin membership (including identities whose legacy role is client), set `removed`, or restore a removed account. Body: `{ status: "suspended" | "removed" | "active", reason: string }`. `reason` is required for every status, trimmed, and rejected with `400` when empty. `suspended` and `removed` store the trimmed reason, the time, and the actor. `active` restores the account and clears those three fields; the request reason is still written to the audit log. This is account standing, not accreditation: it does not write `users.verification_status` and it does not call approval-case suspend. `removed` does not delete the user row, memberships, orders, or the Clerk user. Both held states remain in the Roles directory so an admin can read the reason. Callers outside these permissions receive `403 forbidden`. An unknown user is `404 user_not_found`. An unknown status is `400`. The caller cannot change their own account. Suspending or removing the platform's last active Super Admin returns the same `409 last_super_admin` as the role route. Audit actions are `user.account_suspend`, `user.account_remove`, and `user.account_restore`, entity type `user`, with the reason set. `GET /users`, `GET /auth/me`, and the fixed role projections include `accountStatus`, `accountStatusReason`, and `accountStatusAt`. After authentication, other domain routes for a held account return `403` `{ error: "account_suspended" | "account_removed", message, reason }`. `GET /auth/me` stays `200` so the apps can show the reason. The Clerk session stays valid.

### `POST /auth/clerk/activate`

Auth: `Authorization: Bearer <Clerk session JWT>`. Empty body.

Used once after Google / public SSO. `/auth/me` does not create or email-link accounts.

- Verifies the JWT the same way other Clerk routes do (signature, issuer, expiry). A present `azp` must be on `CLERK_AUTHORIZED_PARTIES`; Expo session tokens that omit `azp` are accepted.
- Loads an unmapped Clerk user with the Backend API.
- A previously mapped Clerk identity idempotently keeps or adds only its `client` membership and personal client profile.
- An unmapped identity creates a client (`clerkUserId`, primary verified email, name, phone if present, and `accountType: "individual"`). Email is not used to merge identities.
- Success is `200 { user }` (`publicUser`; no `clerkUserId`). The same Clerk JWT can immediately call `/auth/me`.
- Unmapped JWT on `/auth/me` remains `401 unauthorized`. Role or status claims and Clerk metadata cannot elevate database memberships or approval cases.

### Fixed enrollment and reapplication

The URL fixes the membership and initial `pending` approval case. Callers cannot send `role`, status, commission, or live service state; unsupported input returns `400 unexpected_field`. All application routes require an `Idempotency-Key` of 1–200 letters, numbers, dots, underscores, colons, or hyphens. The first successful supplier, rider, or business application returns `201`; an exact retry returns the same application identifiers with `200`. A different request for an existing role application returns `409 application_already_exists`. Supplier retries still undergo shape, unexpected-field, and taxonomy-independent field validation before replay lookup; active-category resolution follows replay lookup so an exact retry survives later taxonomy changes.

- `POST /auth/clerk/enroll/supplier` accepts `{profile:{shopName,contactName,phone,location:{lat,lng,label}},serviceCategories:[...]}`. It creates one `draft` service per resolved active category and sets `submittedAt` immediately. An already-mapped identity with any existing memberships may deliberately add the supplier membership to the same identity.
- `POST /auth/clerk/enroll/rider` accepts `{profile:{phone,vehicleType,plateNumber,licenseNumber?}}`. It creates a pending case with `submittedAt: null`; attaching the required current driver's licence records evidence but leaves onboarding incomplete. While the case remains pending and unsubmitted, `/auth/me/rider` returns `onboardingIncomplete: true` so the next sign-in resumes intake. `POST /me/approval-cases/rider/submit` accepts `{expectedVersion,consent:{accepted:true,version:1}}`, rechecks the vehicle type, plate, and all five required documents, and atomically sets `submittedAt`; exact-key retries replay that success.
- `POST /me/business-application` accepts `{businessName,businessNature}` after ordinary client activation. Personal ordering remains available while business approval is pending, rejected, or suspended.
- `POST /me/approval-cases/:kind/reapply` accepts `{expectedVersion,correctionSummary}`. Only `rejected` may transition to `pending`; success increments both case `version` and `applicationRevision`, clears decision fields, and retains the profile, files, services, and prior immutable events.

Enrollment-specific errors are `400 idempotency_key_required` for a missing key, `400 unexpected_field` for caller-controlled contract fields, `400 invalid_application` with a `fields` map for invalid input, `403 membership_required` when a mapped caller lacks the route's membership, `409 application_already_exists` for enrollment conflicts, and `409 approval_state_conflict` for submit/reapply state, version, or key conflicts. An incomplete or expired rider licence returns `409 rider_documents_incomplete` or `409 document_expired`. Identity provisioning may also return `401 unauthorized`, `409 email_already_registered`, or `502 clerk_unavailable`.

## Approval queue and decisions

The Supplier onboarding settings section uses the [waiting-shops queue, single and bulk decisions, and switch history](SHOP_ONBOARDING_API.md#shops-waiting-for-approval). Operations may read this queue. Super Admin may approve a shop and its pending standard listings together.

`GET /approval-cases`, case detail, all case decisions, business-permit requests, and legacy `POST /users/:id/verification` are Super Admin only except that Operations may list rider cases with `kind=rider`, read rider case detail, approve riders and request document re-upload. See [Rider onboarding](RIDER_ONBOARDING_API.md). An explicit `X-GRIDGO-Role: ops_admin` cannot borrow a secondary Super Admin membership. Operations retains service-line review and account-standing permissions. `status` defaults to `pending`; `kind` is optional and accepts `business_client`, `supplier`, or `rider`. Results contain only cases with `submittedAt`, sort by `submittedAt` then ID ascending, and return at most 50 rows plus an opaque `nextCursor`. An interrupted rider case with no submission timestamp never appears. `GET /approval-cases/:caseId` returns the applicant identity, case, immutable history, and kind-specific profile data. Supplier detail contains governed service lines and readiness but no commission or deduction field.

List items and `detail.approvalCase` carry `status`, `decidedAt` (for a suspended case, when it was suspended), `decidedBy`, `decidedByName` (the deciding approver's display name, or `null`), `suspensionReason`, and `rejectionReason`.

Every detail carries `suspendedServiceLines: [{ id, name, suspendedAt, suspendReason, suspendedWithAccount }]` — the applicant's currently `suspended` lines, where `name` is the category label. It is always `[]` for rider and business-client cases. `suspendedWithAccount` is `true` only for a line that went down with the account:

- the line is tagged with this case (`data.approvalSuspensionCaseId`), which both the canonical suspend and, from this release, the legacy `POST /users/:id/verification` suspend/reject write; or
- an untagged line whose `suspendReason` is `supplier_verification_suspended` (the legacy route's reason when the approver typed none); or
- an untagged line whose approver and trimmed `suspendReason` match a suspend/reject event on this case written within 5 seconds of `suspendedAt` (the legacy route with a typed reason, before it tagged lines).

A line Operations suspended on its own through `/supplier-services/:id/suspend` is never `suspendedWithAccount`; that route now drops any earlier account tag.

Decision bodies are:

```text
// approve
{ "expectedVersion": 1, "requestId": "approval-uuid", "note": "optional" }

// reject or suspend
{ "expectedVersion": 2, "requestId": "approval-uuid", "reason": "required" }

// restore
{ "expectedVersion": 3, "requestId": "approval-uuid", "note": "required", "restoreServiceIds": ["svc_..."] }
```

Each committed decision increments `version` and atomically writes the case, immutable event, audit row, and applicant notification. Replaying the winning `requestId` is idempotent; reusing it for a different case or action returns `409 request_id_conflict`. A different stale/racing decision returns `409 approval_already_decided`; a stale version on an otherwise valid transition returns `409 approval_case_stale`; a case whose applicant no longer holds the matching role membership returns `409 approval_case_role_mismatch`.

Initial supplier approval requires a complete shop/contact/location and at least one complete `pending_verification` service line supported by the current schema. All complete pending lines publish to `live` in the approval transaction; incomplete lines remain pending. Failure returns `409 supplier_profile_incomplete` with `missing`. Supplier suspension records each live line's prior state and makes it `suspended`.

Restore changes only the account unless the approver names lines in `restoreServiceIds` (an array of up to 200 non-blank IDs; anything else is `400 invalid_restore_service_ids`; duplicates collapse). Every named line must belong to the case's user and be `suspendedWithAccount` as defined above. If any ID fails that test, the whole decision is refused with `409 service_not_restorable` and `serviceIds` listing each failing ID, and nothing changes. Otherwise, in the same transaction as the case:

- each line returns to its recorded prior state (`live` for a line the legacy route suspended) and loses `suspendedAt`, `suspendedBy`, `suspendReason`, and its account tag;
- each line gets a `service.restore` audit row (`entityType: "supplier_service"`, `reason` = the restore note, `detail.approvalCaseId`, `detail.requestId`, and the cleared suspension);
- the supplier gets one `approval_restored` notification titled "Your shop is back on GRIDGO" instead of "Account restored", and no per-line service notice. Operations still get their per-line `ops_service_decision` rows.

Every decision response adds `restoredServiceIds` (always `[]` except for a restore that named lines). The case event snapshot and the `approval_case.restore` audit detail record the same list, and a `requestId` replay returns it. Lines not named stay `suspended` until Operations reviews each one through `/supplier-services/:id/verify`, or the supplier resubmits it.

Rider approval and restore require the complete document bundle, future license expiry, recorded privacy consent and explicit submission. Both canonical and legacy verification decisions enforce the same gate. Riders approved before migration `1795793000000` keep working without new documents; the migration records their limited compatibility exemption. Operations may approve submitted riders and request re-upload per document. The complete API and rollout contract is [Rider onboarding](RIDER_ONBOARDING_API.md).

## Supplier shop and verification profile

### `PATCH /users/:id/shop`

Auth: an authenticated supplier may update only their own user ID. `ops_admin` and `super_admin` may update any supplier. Clients, riders, and a different supplier receive `403 forbidden`.

Request body (replace the complete shop point):

```json
{
  "shop": {
    "lat": 7.0701,
    "lng": 125.6202,
    "label": "New supplier building, Davao City"
  }
}
```

`lat` and `lng` must be JSON numbers, finite, and within `-90..90` and `-180..180`. Numeric strings are rejected. `label` must be a non-empty string after trimming.

Success: `200 { "user": PublicUser }`; the returned `user.shop` is the saved point and `shopUpdatedAt` is set. The change is audited as `user.shop_update`.

Errors:

| Status | `error` | Meaning and fix |
|---:|---|---|
| 400 | `invalid_shop_coordinates` | Send finite numeric latitude/longitude inside Earth bounds. |
| 400 | `shop_label_required` | Add a non-empty address or landmark label. |
| 400 | `shop_requires_supplier` | Operations targeted a non-supplier user; choose a supplier. |
| 403 | `forbidden` | The caller is not Operations/Super Admin and does not own this supplier profile. |
| 404 | `user_not_found` | Refresh users and use an existing supplier ID. |

Moving a shop does **not** rewrite any existing order, including `pickup`, `deliveryDistanceMeters`, `deliveryFeeMinor`, totals, or installment amounts. Those values are order snapshots. This prevents a profile correction from silently changing a price the client accepted. Future supplier assignments snapshot the new shop; an assigned supplier that has not yet accepted/finalized an order still uses the then-current profile when final pricing runs.

### Verification documents on the approval surface

File bytes use `purpose=verification_document` and the upload/attach contract in `docs/STORAGE_API.md`.

`GET /users/:id/verification-documents` is authorized only for that supplier or Operations/Super Admin. Success:

```json
{
  "userId": "user_supplier",
  "verificationDocuments": [
    {
      "fileId": "file_8c9f61e4b2aa",
      "purpose": "verification_document",
      "verificationDocumentType": "valid_id",
      "state": "ready"
    }
  ]
}
```

Each array item is the complete public `File` metadata object; the abbreviated example highlights identifying fields. A supplier cannot request another supplier's list. Clients and riders cannot request any list. All denied calls return `403 {"error":"forbidden","message":"..."}`; a non-supplier target returns `400 verification_documents_require_supplier`; an unknown target returns `404 user_not_found`.

The existing Operations/Super Admin `GET /users/:id` approval response is now `{ "user": PublicUser, "verificationDocuments": File[] }` for a supplier. The same array is returned by `POST /users/:id/verification`, so the decision response remains a complete approval surface. General `PublicUser` values—including `/users`, login, `/auth/me`, matching, and catalogue projections—never contain `verificationDocumentFileIds`.

## Supplier payout account

Guided sign-up adds required QR-holder consent, owner-only setup and independent
24-hour destination-change holds. See [Supplier sign-up](SUPPLIER_SIGNUP_API.md#existing-payout-account-added-consent-and-destination-pause).

Payout release is a person in Operations scanning the shop's own receiving QR with a wallet app. This record is that plate plus the words needed to check the right shop is being paid. It is private to the shop and to Operations / Super Admin; it never appears in any client, rider, or public catalogue projection.

### `GET /me/payout-account`

Auth: supplier membership, including a shop still waiting for accreditation. Success: `200 { "payoutAccount": PayoutAccount | null }`.

```json
{
  "payoutAccount": {
    "supplierId": "user_supplier",
    "provider": "gcash",
    "accountName": "Example Print Shop",
    "accountNumber": "+639171234567",
    "institution": null,
    "qr": {
      "fileId": "file_8c9f61e4b2aa",
      "originalFilename": "gcash-qr.jpg",
      "detectedContentType": "image/jpeg",
      "size": 184213,
      "readyAt": "2026-09-15T02:10:00.000Z"
    },
    "version": 3,
    "updatedAt": "2026-09-15T02:10:00.000Z"
  }
}
```

`provider` is one of `gcash`, `maya`, `bank`, or `other`. `accountName` is the name the wallet or bank shows back after a scan. `accountNumber` is optional: for `gcash` and `maya` it is normalised to `+639XXXXXXXXX`; for `bank` and `other` it is free text up to 60 characters. `institution` names the bank or wallet for `bank` and `other`. `qr` is `null` until a plate is bound; its bytes come from `GET /files/:fileId/download-url` (authorized for the owning shop and Operations only).

### `PATCH /me/payout-account`

Creates the account on the first write (`201`) and updates it afterwards (`200`). Every write after the first must carry `expectedVersion` (body, `If-Match`, or query) equal to the current `version`; a mismatch is `409 payout_account_stale`. Body fields are all optional on an update; `provider` and `accountName` are required when no account exists yet.

```json
{
  "expectedVersion": 2,
  "provider": "gcash",
  "accountName": "Example Print Shop",
  "accountNumber": "0917 123 4567",
  "institution": null,
  "qrFileId": "file_8c9f61e4b2aa"
}
```

`qrFileId` binds a ready `supplier_payout_qr` file the caller uploaded through `POST /files` (`docs/STORAGE_API.md`); the previous plate, if any, is unlinked for [scheduled unused-file cleanup](STORAGE_API.md#retention-and-daily-cleanup). `"qrFileId": null` removes the picture and keeps the words. Every field is validated before anything is written, so a refused number or picture leaves no half-applied edit. Audited as `payout_account.create` / `payout_account.update`.

| Status | `error` | Meaning and fix |
|---:|---|---|
| 400 | `invalid_payout_account` | `details.field` names the field: unknown provider, blank account name, a wallet number that is not a Philippine mobile number, or text over its limit. |
| 400 | `invalid_payout_qr` | `qrFileId` is not the caller's own ready `supplier_payout_qr` upload. Upload the plate again and send the new id. |
| 400 | `expected_version_required` | An account exists; send its current `version`. |
| 403 | `forbidden` | The caller has no supplier membership. |
| 404 | `supplier_profile_not_found` | Complete supplier enrollment first. |
| 409 | `payout_account_stale` | The account changed since this screen loaded. Reload and try again. |
| 409 | `file_already_attached` | That file is already bound somewhere. Upload the plate again. |

### `DELETE /me/payout-account`

Requires `expectedVersion` (`If-Match` header or query). Removes the account, retires the bound plate, and answers `200 { "payoutAccount": null }`. Audited as `payout_account.delete`. Deleting an absent account is a no-op `200`.

### `GET /users/:id/payout-account`

Authorized for that supplier or Operations / Super Admin. Success: `200 { "userId": "...", "payoutAccount": PayoutAccount & { "shopName": string } | null }`. A non-supplier target is `400 payout_account_requires_supplier`; an unknown target is `404 user_not_found`.

### On orders

Every order Operations / Super Admin reads carries `supplierPayoutAccount` (the same shape as above with `shopName`, or `null` when the assigned shop has not set one up), so the release desk has the plate beside the milestone it is releasing. The field is absent for every other role.

Changing a payout account raises the `identity` live hint for that shop.

## Push notifications

Push supplements the in-app inbox through FCM HTTP v1 or explicit native APNs registrations. The inbox remains the source of truth when notifications are denied, a token is stale, or a device is offline. Silent acknowledgements and delivery/retry guarantees are defined in [Realtime events](REALTIME_EVENTS.md#delivery-durability-and-scope).

Firebase project: **`gridgo-c2ce9`**. FCM apps need its `google-services.json` / `GoogleService-Info.plist`; sending credentials stay server-side. Provider configuration and health are in [Deployment](DEPLOYMENT.md#2-required-environment-and-secret-files). Registration routes remain usable without configured providers.

### Device registration model

- A registration accepts `{ token, platform, appRole?, tokenProvider? }`. `platform` is `android`, `ios`, or `web`. `tokenProvider` defaults to `fcm` on every platform, including existing iOS registrations. Native APNs requires explicit `tokenProvider: "apns"` and `platform: "ios"`; its device token is 64 hexadecimal characters. Authenticated registration validates provider/platform but APNs token shape is checked at delivery.
- Optional `appRole` must be a held membership. It scopes claimed-device delivery to notifications currently visible in that app role; omitting it retains combined-account delivery. Send it on each authenticated re-registration, because omission clears the previous app role. Anonymous registration does not accept an app-role discriminator.
- **A registration is either claimed or unclaimed.** A claimed registration belongs to one account. An *unclaimed* one belongs to nobody: a phone that installed the app and never signed in, or one whose owner signed out. Unclaimed registrations exist so an app-update announcement reaches every install — see *Reaching a phone that has never signed in*.
- **A token belongs to exactly one user.** Registering a token that is already registered to somebody else moves it to the caller and removes the previous owner's claim, which is what a shared handset or a sign-out/sign-in on the same phone produces. Without that move, one person's orders would appear on another person's lock screen.
- **One user may hold many devices.** Each eligible device can receive a notification; one dead device never suppresses the others.
- Re-registering the same token under the same account updates the existing record instead of adding a second one. Apps should re-register on every launch and on every provider token refresh; it is idempotent and cheap.
- The server deletes a registration when the provider identifies a dead or invalid token, either on a real send or on the stale-token sweep (see [`GET /ops/push/stats`](#get-opspushstats)). An app that finds itself receiving nothing should simply register again.
- **Registrations are strictly caller-owned.** Ownership is established exactly as it is for `/notifications` — from the bearer token. There is no operations override and no route through which one account can read, move, or delete another account's registrations.
- **A registration is bound to the account, not to its login address.** The stored record holds `userId`; it never holds an email. Changing an account's Clerk sign-in address leaves the phone registered to the same person, and apps do not need to re-register afterward.

### `POST /devices`

```json
{ "token": "fcm-registration-token-from-firebase", "platform": "android", "installChannel": "play", "buildNumber": "121" }
```

Authenticated builds can also report optional `capabilities` on every registration or refresh.

```json
{ "token": "registration-token", "platform": "android", "appRole": "supplier", "tokenProvider": "fcm", "capabilities": ["express_knock"] }
```

Send at most 16 strings matching `^[a-z][a-z0-9_]{0,39}$`. Invalid input returns
`400 invalid_device_capabilities`. Unknown tokens are stored for forward compatibility.
Each registration replaces the set on this token, including on reassignment.
Omission and `[]` both clear it. Sign-out releases the device and clears the set.
Unregister the old token on rotation. An unrelated new token can be a second phone.
Unclaimed devices never qualify. Capabilities confer no role and are omitted from
the device response. The supplier build with the Knock screen sends
`express_knock` even while the [Knock switch](EXPRESS_API.md#knock-a-closed-shop) is off.

`installChannel` is optional and says how this build was installed: `apk` (the
APK download), `play` (Google Play, any track) or `ios` (TestFlight or the App
Store). A body without it — every build released before the field — is stored
as unreported and treated as `apk`. `buildNumber` is optional and is the
installed store build: the Android `versionCode` or the iOS `CFBundleVersion`,
a whole number from 1 to 999999999, sent as a JSON number or a string of
digits. Each re-registration replaces both stored values, back to unreported
when absent. Together they decide which app release notice the device
receives; see [Release announcements: install channels](RELEASE_ANNOUNCEMENTS_API.md#install-channels)
and [tracks](RELEASE_ANNOUNCEMENTS_API.md#tracks).

`201` when this token was not registered anywhere, `200` when an existing registration was updated or moved:

```json
{
  "device": {
    "id": "dev_9f2c41a7c8d3",
    "userId": "user_client",
    "platform": "android",
    "appRole": null,
    "tokenProvider": "fcm",
    "installChannel": "play",
    "buildNumber": 121,
    "tokenTail": "a7c8d3f1",
    "createdAt": "2026-08-11T02:00:00.000Z",
    "updatedAt": "2026-08-11T02:00:00.000Z"
  },
  "created": true,
  "reassigned": false
}
```

`installChannel` and `buildNumber` are `null` when the registration reported none. `reassigned` is `true` when the token was taken from another account. **The raw token is never returned** by any route; `tokenTail` is its last eight characters, enough to identify a registration in a list or a support conversation.

Registering a token that is currently **unclaimed** claims it for the caller: the same row, now owned, and `reassigned` is `false` because nobody lost a phone.

| Status | Error | Cause |
|---|---|---|
| `400` | `device_token_required` | `token` missing, empty, or not a string |
| `400` | `device_token_too_long` | `token` longer than 4096 characters |
| `400` | `invalid_token_provider` | unsupported provider, or APNs with a non-iOS platform |
| `400` | `invalid_install_channel` | `installChannel` is present but not `apk`, `play`, or `ios`; the response repeats `allowed` |
| `400` | `invalid_build_number` | `buildNumber` is present but not a whole number from 1 to 999999999 (number or digit string, no leading zero) |
| `403` | `forbidden` | authenticated `appRole` is unknown or not a held membership |
| `400` | `invalid_device_platform` | `platform` is not `android`, `ios`, or `web`; the response repeats `allowed` |
| `401` | `unauthorized` | the request carried a bearer token that is expired or unknown |

### `GET /devices`

```json
{ "devices": [ { "id": "dev_9f2c41a7c8d3", "userId": "user_client", "platform": "android", "appRole": null, "tokenProvider": "fcm", "tokenTail": "a7c8d3f1", "createdAt": "…", "updatedAt": "…" } ] }
```

Only the caller's own registrations, always — and never an unclaimed one, which belongs to nobody and is therefore nobody's to list. An account with none receives `{"devices": []}`. There is no route, for any role, that lists unclaimed registrations; the only count of them is the aggregate on Operations' [`GET /ops/push/stats`](#get-opspushstats).

### `POST /devices/unregister`

```json
{ "token": "fcm-registration-token-from-firebase" }
```

Returns `200 {"id": "dev_9f2c41a7c8d3", "unregistered": true}`.

| Status | Error | Cause |
|---|---|---|
| `400` | `device_token_required` | `token` missing or empty |
| `404` | `device_token_not_found` | the token is not registered **to the caller** |
| `401` | `unauthorized` | the request carried a bearer token that is expired or unknown |

A token registered to a *different* account also returns `404`, not `403`. Unlike an opaque server-minted notification ID, a device token is a value a caller can supply, so a distinguishable refusal would answer "is this token registered to somebody else?" for anyone who asked. Nothing is changed either way.

Called with **no** `Authorization` header, this route removes an unclaimed registration and answers `200 {"ok": true}` — see below.

### Signing in and signing out

Clerk owns sign-in. After Clerk returns a session, the app calls authenticated `POST /devices`; that path registers and claims the installation in one idempotent operation.

`POST /auth/logout` accepts an optional device token and **releases** it in the same call:

```json
{ "deviceToken": "fcm-registration-token-from-firebase" }
```

```json
{ "ok": true, "deviceUnregistered": true, "deviceUnclaimed": true }
```

**Call this before ending the Clerk session.** After Clerk signs out, the phone can no longer authenticate the release and would otherwise keep receiving the previous user's notifications.

The registration is **released, not deleted**: the row survives holding no identity, so the handset stays on the app-update channel while continuing to receive nothing personal. `deviceUnregistered` keeps its published meaning — this phone no longer receives the caller's notifications — and `deviceUnclaimed` describes the same release. Both are `false` when no token was sent or when the token belongs to another account; the body is still `200`. Sending no body remains valid. The API does not revoke or mint Clerk sessions.

### Reaching a phone that has never signed in

An "update your app" notice has to reach every install, including the ones whose owner never got as far as an account — they are the most likely to be stuck on a broken build. So `POST /devices` accepts a call with **no** `Authorization` header and stores an *unclaimed* registration.

```
POST /devices          (no Authorization header)
{ "token": "fcm-registration-token-from-firebase", "platform": "android", "installChannel": "play", "buildNumber": "121" }
```

`installChannel` and `buildNumber` are optional here too, with the same values and meaning.

```json
{ "ok": true }
```

**That body is fixed.** It is the same whether the token was new, already registered unclaimed, or belongs to a signed-in account, and it carries no id, no `created`, and no count. The caller supplies the token, so any variation would answer "is this token registered, and to whom?" for anyone who asked.

| Status | Error | Cause |
|---|---|---|
| `400` | `device_token_required` | `token` missing or empty |
| `400` | `invalid_device_token` | FCM token is not 64–4096 characters of `A–Z a–z 0–9 _ : . -`, or explicit APNs token is not 64 hexadecimal characters |
| `400` | `invalid_token_provider` | unsupported provider, or APNs with a non-iOS platform |
| `400` | `invalid_device_platform` | `platform` is not `android`, `ios`, or `web`; the response repeats `allowed` |
| `400` | `invalid_install_channel` | `installChannel` is present but not `apk`, `play`, or `ios`; the response repeats `allowed` |
| `400` | `invalid_build_number` | `buildNumber` is present but not a whole number from 1 to 999999999 |

What apps can rely on:

- **Register on first launch, before any sign-in**, and re-register on every launch and token refresh. Re-registration updates the one row; it never creates a second.
- **A claimed registration is never changed by an anonymous call.** If the token already belongs to an account, the call is a no-op — it cannot move, re-platform, or silence somebody's phone. The owner's own app re-registers with its bearer token, and a genuine sign-out releases the row itself.
- **`POST /devices/unregister` with no `Authorization` header** removes an unclaimed registration and answers `200 {"ok": true}`. A *claimed* registration is left alone and answers identically; removing one still requires its owner's bearer token.
- **The unclaimed pool is bounded.** Past the pilot ceiling (5,000; `GRIDGO_MAX_UNCLAIMED_DEVICES`) the least recently seen unclaimed registrations are evicted to make room. Claimed registrations are never evicted, and a phone evicted while idle re-registers on its next launch. Registration is not refused at the ceiling: a refusal would let one script close the app-update channel to every genuine new install until an operator intervened.

**What an unclaimed handset may receive — the hard rule.** An unclaimed registration is an anonymous phone; nothing proves who is holding it. It may only ever be sent a general announcement: never an order, a payout, a claim, an issue, a name, an amount, or anything else tied to a person. This is enforced in the delivery path — the delivery router refuses any batch containing an unclaimed device unless the message carries `data` of exactly `{"type": "announcement"}`, or, for an app release notice, `{"type": "announcement", "releaseChannel": …, "releaseTrack": …, "storeTarget": …}` with one of the fixed channel/track/target combinations in [Release announcements](RELEASE_ANNOUNCEMENTS_API.md#notification-data) — not by convention at the call sites.

### What a push looks like

Example FCM v1 message for an eligible device:

```json
{
  "message": {
    "token": "<one device token>",
    "notification": {
      "title": "GRIDGO update",
      "body": "Open GRIDGO for the latest update."
    },
    "data": {
      "notificationId": "ntf_9c1f3a",
      "type": "supplier_assignment_final_price",
      "orderId": "ord_demo_1",
      "at": "2026-08-11T02:00:00.000Z"
    },
    "android": { "priority": "high", "notification": { "channel_id": "gridgo_default", "sound": "default" } },
    "apns": { "headers": { "apns-priority": "10" }, "payload": { "aps": { "sound": "default" } } }
  }
}
```

- Domain push copy follows the privacy policy in [Realtime events](REALTIME_EVENTS.md#delivery-durability-and-scope); fetch the inbox for the detailed message. Announcements retain their public broadcast copy.
- `data` values are always strings, and the keys are exactly `notificationId`, `type`, `orderId`, `at`, plus `demandVersion` on [Clients waiting](EXPRESS_API.md#clients-waiting) version 3 pushes and `releaseChannel`, `releaseTrack` and `storeTarget` on an app release notice ([fixed values](RELEASE_ANNOUNCEMENTS_API.md#notification-data)). Keys with no value are omitted — a notification with no order carries no `orderId`. Route on `type` and `orderId`; fetch the order and re-read `GET /notifications` after opening, because the push carries no order state.
- **Android apps must create the notification channel `gridgo_default` with default sound and suitable importance** before requesting a token. If that channel does not exist on Android 8+, FCM falls back to the manifest default channel; its settings may differ. Android channel settings govern sound even when the payload requests it.
- **`shop_production_inactive` and `ops_production_inactive` are the only types that name a different channel and sound.** Their FCM `android.notification.channel_id` is `gridgo_production_nudge`; their Android `sound` and APNs `aps.sound` are `notification_alert.mp3`. The supplier app creates that channel and bundles the file. Every other type, including `shop_job_may_start`, stays on `gridgo_default` with Android `sound: "default"` and `aps.sound: "default"`. Client and rider apps do not create the production channel. Lock-screen title and body stay the generic domain copy above; the detailed shop sentences live in the inbox.
- `type` is the same discriminator as on the notification record: `supplier_assignment_final_price`, `pickup_check_escalation`, `pickup_escalation_resolved`, and any later value. Treat unknown types as "open the notification list".

**No money reaches a device.** The `data` map is an allowlist, not a redaction pass: nothing outside those keys is ever sent, so supplier settlement, payout milestone amounts, service-fee amounts, and every other money field stay off the lock screen even if a future notification record carries them. Domain title/body copy is also generic under the realtime privacy policy.

Native APNs sends the same allowed data fields at the payload root alongside `aps.alert` and `aps.sound: "default"`. It does not include the optional announcement image.

### Failure behaviour apps can rely on

- A failed push never fails the action that caused it. If a payout releases and FCM is unreachable, the payout still happened, the notification record still exists, and `GET /notifications` still returns it.
- A dead token is pruned, a transient provider failure is not. A phone that is merely offline or unreachable keeps its registration.
- There is no delivery receipt and no read receipt. `read` is set only through `PATCH /notifications/:id` or `PATCH /notifications/read-all`; a push does not mark anything read.
- A push is attempted as soon as the action that created it commits, not on the next lifecycle tick. The tick remains the retry backstop ([Realtime events](REALTIME_EVENTS.md#delivery-durability-and-scope)).

### `GET /ops/push/stats`

Authorization: `ops_admin` or `super_admin`; every other role gets `403 {"error":"forbidden"}`. Aggregates only: no token, token tail, device id, user id, or notification id is returned, so it cannot answer "is this phone registered, and to whom?".

```json
{
  "generatedAt": "2026-09-25T02:00:00.000Z",
  "devices": {
    "total": 5, "claimed": 4, "unclaimed": 1, "seenLast7Days": 3, "seenLast30Days": 4,
    "byAppRole": [
      { "appRole": "client", "total": 2, "claimed": 2, "unclaimed": 0, "seenLast7Days": 1, "seenLast30Days": 2 },
      { "appRole": "rider", "total": 1, "claimed": 1, "unclaimed": 0, "seenLast7Days": 1, "seenLast30Days": 1 },
      { "appRole": null, "total": 1, "claimed": 0, "unclaimed": 1, "seenLast7Days": 1, "seenLast30Days": 1 }
    ],
    "validation": { "checkedLast24h": 1, "neverChecked": 3, "lastCheckFailed": 0, "lastCheckedAt": "2026-09-25T01:00:00.000Z" }
  },
  "outbox": {
    "last24h": {
      "total": 2,
      "byStatus": { "pending": 0, "sending": 0, "delivered": 1, "suppressed": 0, "expired": 0, "failed": 1 },
      "byLastCode": [ { "status": "failed", "code": "UNAVAILABLE", "count": 1 } ]
    },
    "last7d": { "total": 3, "byStatus": { "…": 0 }, "byLastCode": [] },
    "lastDeliveredAt": "2026-09-25T01:59:58.000Z"
  },
  "provider": { "provider": "fcm", "status": "available", "sentSinceBoot": true, "…": "same object as /health.push" }
}
```

- **Devices.** `byAppRole` groups by the registration's `appRole`; `null` is an unclaimed registration or an app build that registers without one, and sorts last. `seen` is the last registration, which the apps repeat on every launch, so `seenLast30Days` is the realistic reach and `total − seenLast30Days` is idle installs.
- **Validation** is the stale-token sweep. Once per `GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS` (default one hour; `0` disables) each API process dry-runs FCM registrations not checked in the last 24 hours with `validate_only: true` — nothing reaches a phone — in bursts of 20 one second apart, at most 200 per pass. `UNREGISTERED`, `SENDER_ID_MISMATCH`, bare `404` and a token-field `INVALID_ARGUMENT` delete the registration, exactly as a real send would. Any other refusal keeps it and counts in `lastCheckFailed`; a batch refused entirely ends the pass early. APNs registrations are not swept. Each pass logs one info line `push token validation checked=… pruned=… failed=…`.
- **Outbox** windows count claimed-device push rows by their latest attempt or status change (`updated_at`). Statuses are those in [Realtime events](REALTIME_EVENTS.md#delivery-durability-and-scope); `byLastCode` is the provider or transport code of the latest attempt (`UNAVAILABLE`, `QUOTA_EXCEEDED`, `transport_error`, `fcm_disabled`, …), largest first. Unclaimed announcement fan-out has no outbox row and is not counted.
- **Provider** is this process's `/health.push`, repeated so one call answers "is push configured, and has it sent anything since the last deploy?".

## Platform announcements

One general message to a whole audience, from Operations. `everyone` is the app-update channel.

### `POST /announcements`

Authorization: `ops_admin` or `super_admin`.

```json
{ "audience": "everyone", "title": "Update your app", "body": "GRIDGO 1.4 is available in the store.", "imageUrl": "https://cdn.example/update.png" }
```

`imageUrl` is optional. It is either an `http(s)` picture link, or a hosted path `/public/announcement-images/<fileId>` returned after `POST /files` with `purpose=announcement_image` (JPEG/PNG/WebP, 1 MiB). The picture is stored on each notification record, shown in-app, and included in the FCM payload as an absolute URL the **handset** downloads. Hosted paths are joined to `GRIDGO_PUBLIC_API_ORIGIN`, or locally to the http `MINIO_PUBLIC_URL` host on this process's port.

`GET /public/announcement-images/:fileId` is unauthenticated and streams a ready `announcement_image` so FCM and the apps can load it without a signed MinIO URL.

`201`:

```json
{
  "announcement": {
    "id": "anc_4f21c9d0a8b7",
    "audience": "everyone",
    "title": "Update your app",
    "body": "GRIDGO 1.4 is available in the store.",
    "imageUrl": "https://cdn.example/update.png",
    "at": "2026-08-11T02:00:00.000Z",
    "notifiedUsers": 6,
    "unclaimedDevices": 3
  }
}
```

Every targeted account gets one notification record (`type: "announcement"`, `orderId: null`, plus the `announcementId` that groups them). Audience selection uses current memberships, including secondary roles; reading and delivery follow the notification visibility and device app-role rules below.

**Which audiences reach unclaimed devices:**

| `audience` | Accounts notified | Unclaimed handsets |
|---|---|---|
| `everyone` | every account | **yes** — this is the only audience that reaches them |
| `clients` | role `client` | no |
| `suppliers` | role `supplier` | no |
| `riders` | role `rider` | no |
| `ops` | roles `ops_admin`, `super_admin` | no |

A role-targeted announcement **cannot** reach an unclaimed handset, and this is not a setting: an unclaimed registration has no role, and guessing one would put a print-shop message on a rider's lock screen. If a message must reach phones that have never signed in, it has to be true and safe for anyone holding any phone — which is what `everyone` means.

Write `everyone` announcements accordingly: the same words land on handsets nobody has signed in on, so nothing order-, money- or person-specific belongs in one. The audience rule is enforced; the wording is Operations' judgement.

| Status | Error | Cause |
|---|---|---|
| `400` | `invalid_announcement_audience` | `audience` is not one of the five above; the response repeats `allowed` |
| `400` | `invalid_announcement_title` | `title` empty or longer than 120 characters |
| `400` | `invalid_announcement_body` | `body` empty or longer than 500 characters |
| `400` | `invalid_announcement_image` | `imageUrl` is not an http(s) link or a hosted `/public/announcement-images/<fileId>` path |
| `403` | `forbidden` | the caller is not ops or super |

Every announcement is written to the platform audit log (`announcement.broadcast`) with its audience, title, and both counts.

## Production files and installment receipts

Order reads include `productionItems` for the owning client, Operations, and assigned supplier/rider. Each item exposes `id`, `itemName`, `quantity`, `pricingUnit`, `packageQty`, `structuredSpec` (size/material/finish), selected `options` (`groupName`, `label`), `artworkFileId`, `mockupFileId`, and `artworkLinks` (`[{ formatCode: "canva_link" | "other_link", url }]`, empty when absent). Design links follow the same job scope as artwork files; their storage and anonymous check contract is in [Artwork design links](ORDER_MATCH_API.md#artwork-design-links). Supplier/rider items follow assigned job IDs; legacy primary-party fallback applies only when no jobs exist. Prices and payment receipts are excluded. Rider items carry `confirmedProduct: true` only on a line with a valid confirmed preview product, and omit the field on every other line; see [Preview products](PREVIEW_PRODUCTS_API.md#order-reads-get-ordersid-and-order-lists). `measurement` is null or contains whole `pages`, and/or `widthMilli`, `heightMilli`, `lengthMilli` in thousandths of its `unit`. New snapshots preserve the listing unit; historical snapshots without it return null rather than guessing from a changed listing.

`POST /orders/:id/payments/:installment/submit` accepts `{method:"qr_manual",reference,proofFileId?}`. Canonical installment keys are `initial` and `final_online`; route aliases `downpayment` and `balance` remain supported. When supplied, `proofFileId` must identify the caller's ready `payment_proof` upload. Submission atomically binds that receipt to the order and installment, and changes payment status to `pending_confirmation`. Reference-only legacy submissions remain accepted. A receipt file or reference used on another order returns `409 payment_proof_already_used` or `409 payment_reference_already_used` ([one receipt proves one payment](ORDER_MATCH_API.md#one-receipt-proves-one-payment)). Receipt metadata and signed downloads are private to the owner and Operations; supplier/rider order reads omit receipt IDs. Rejection clears the installment's active receipt while retaining its private reference for review history. Receipt OCR never confirms payment: only Operations confirmation clears the existing handover/collection gate. A balance with status `not_required` (an order paid in full up front) cannot be submitted, confirmed or rejected: `409 balance_not_required`.

## Notifications

Notification IDs are opaque. Every notification route is owner-only: an authenticated caller receives only records whose `userId` is their own user ID. A known notification owned by another user returns `403 {"error":"forbidden"}`; an unknown notification returns `404 {"error":"notification_not_found"}`. Deleted notifications are omitted from all later lists. Current membership, approval, assignment, and audience visibility also apply to list/replay and individual mutations; an owned but no-longer-visible row returns `403 forbidden` on mutation.

`GET /notifications`, `GET /notifications/stream`, and `PATCH /notifications/read-all` accept optional `?role=` using the membership roles above. This overrides `X-GRIDGO-Role` for these three routes; an unknown/nonmember role returns `403 forbidden`. With neither selector, the inbox combines currently visible owned rows. Pending applicants can read their own approval decisions. Super-only users retain historical Operations-tagged rows; dual Operations/Super Admin users see each role's own copy when selecting that role. Use the same selector for list, stream, and mark-all.

### `GET /notifications`

Returns the caller's currently visible, non-deleted notifications, newest first, plus an append-order snapshot watermark. `limit` (default 40, max 100) bounds the window; the inbox is not the full history. A notification about a job the caller can see carries `orderTitle` and `orderState` as current order context. Known unambiguous client lifecycle types also carry `eventState` for the historical event rail; omitted values must not be inferred from the current state. Stored title/body/type remain historical. Client-owned rows can additionally carry `paymentAction: {installment:"final_online",status:"due"|"pending_confirmation",amountMinor}` from current order data, from production through delivery/collection while the initial payment is confirmed and a positive final installment remains outstanding. This applies equally to old inbox rows and SSE without rewriting history or creating duplicate notifications.

```json
{
  "notifications": [
    {
      "id": "ntf_123",
      "userId": "user_client",
      "orderId": "ord_1",
      "orderTitle": "Grand opening tarpaulin",
      "orderState": "production",
      "title": "Final price ready",
      "body": "Review your order.",
      "read": false,
      "at": "2026-08-11T02:00:00.000Z"
    }
  ],
  "snapshot": "ntf_123"
}
```

`snapshot` is `null` when the caller has never had a notification. Clients must retain the non-null snapshot returned with the list and echo it to mark-all; it is not a notification timestamp. The snapshot is still the caller's last append, including a soft-deleted watermark, even when `limit` hides older rows.

### `GET /notifications/stream`

A stream stays open for at most `NOTIFICATION_STREAM_MAX_MS` (default ten minutes) after the bearer was verified, heartbeating every `NOTIFICATION_HEARTBEAT_MS`; it no longer ends when the short-lived session token expires, because every frame is re-authorized against the committed store. Reconnect with a fresh token and `Last-Event-ID` to resume.

Opens a caller-scoped Server-Sent Events stream using the same bearer token as other authenticated routes. The response uses `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, and a five-second reconnect hint. Banner-eligible notifications are sent only to their currently authorized owner. Silent inbox rows are fetched through the list, not streamed as banners, including during replay. The `data` object is the same public inbox row as `GET /notifications` (including `orderTitle` / `orderState` when the row names an order — never the hydrated order):

```text
id: ntf_124
event: notification
data: {"id":"ntf_124","userId":"user_client","title":"Final price ready","body":"Review your order.","read":false,"at":"2026-08-11T02:01:00.000Z","orderTitle":"Grand opening tarpaulin","orderState":"production"}

```

After a mutation commits, the same stream may also send a silent refetch ping. It has no `id:` field and is not replayed from `Last-Event-ID`:

```text
event: invalidate
data: {"resource":"orders","id":"ord_1"}

```

Resource names and ID meanings are defined in [Realtime events](REALTIME_EVENTS.md#invalidate-payload). The payload never contains a collection. Refetch all active resources on foreground/reconnection; notification replay cannot recover missed invalidations.

The server sends a comment heartbeat every 25 seconds (`: heartbeat <ISO timestamp>`) and closes the stream at a heartbeat when the verified JWT has expired. Refresh the Clerk token before reconnecting. The subscription and timer are removed when either side closes.

For initial synchronization, call `GET /notifications`, render that response, then open the stream with its non-null `snapshot` as the `Last-Event-ID` header. The server replays currently visible, banner-eligible notifications appended after that ID before continuing live delivery. Native SSE reconnection sends the most recently received event ID automatically. Refetch the inbox and active resources on reconnect to recover silent updates. With no `Last-Event-ID` (including when the list snapshot is `null`), the stream replays the caller's currently visible, banner-eligible inbox rows before continuing live; clients should de-duplicate those IDs against the rendered list. An unknown cursor returns `409 {"error":"notification_resume_unavailable"}` (discard the cursor, refresh the list and active resources, then reconnect); a cursor owned by another user returns `403 {"error":"forbidden"}` and no stream opens.

### `PATCH /notifications/:id`

Set one notification read or unread. Unread is deliberately supported so an accidental mark can be reversed.

```json
{ "read": true }
```

Returns `200 {"notification": {...}}`. `read` must be a JSON boolean; missing or non-boolean values return `400 {"error":"notification_read_required"}`. A notification already deleted by its owner returns `404 notification_not_found`.

### `PATCH /notifications/read-all`

Mark every currently visible, non-deleted notification in the selected role context that existed in a prior list snapshot:

```json
{ "snapshot": "ntf_123" }
```

Returns `200 {"updatedCount":2}`. A missing/empty snapshot returns `400 {"error":"notification_snapshot_required"}`. Unknown and foreign snapshot IDs use the same `404`/`403` errors above. The server uses append order through that ID, not wall-clock timestamps, so notifications appended after the list response remain unread even if the mark-all request races with delivery.

### `DELETE /notifications/:id`

Returns `200 {"id":"ntf_123","deletedAt":"2026-08-11T02:05:00.000Z"}`. Retrying the same owner delete returns the same response. Deletion is a durable soft delete: the record remains as internal lifecycle evidence (assignment notifications gate payment), but it never appears in `GET /notifications` again. This makes swipe-to-delete persistent without breaking order invariants.

## Audit access

`GET /audit` returns `{ audit, limit, offset, nextOffset }`, newest first. It supports person/action/order/date filters, search, bounded paging and CSV export; `GET /orders/:id/audit` supplies the order workspace view. The unrestricted audit log is Super Admin only. Entries are immutable in PostgreSQL and retained indefinitely pending the accountant’s retention decision. See [Audit API](AUDIT_API.md) for entry shape, filters, export, coverage and the restricted Operations order view.

Operations may read workspace records only when the request supplies `action` equal to `order.production_override`, `order.transition_refused`, `file.early_delete`, or `file.retention_delete`, **or** `entityType=file` with a nonblank `entityId`. All supplied filters still intersect the results. Unfiltered reads and any other scope return `403 forbidden`; client, supplier and rider memberships are always refused, even with an allowed filter. This preserves production-correction records and file-deletion bylines in Operations workspaces without granting the general audit log.

The Operations-only countdown edit exception, fair exclusive rider offer rotation,
expiry/decline cascade and digital receipt signature contract are in
[Rider map home API](RIDER_MAP_HOME_API.md). All other settings writes remain
Super Admin only. Existing rider share snapshots stay unchanged.

## Settings and distance fee

`GET /settings` remains readable by signed-in roles for operational views. All writes through `PATCH /settings` and `POST /settings/payment-qr` require Super Admin; Operations receives `403 forbidden`, including for delivery-zone limits and prices.

`riderPacksMinimumBuilds` uses this same version/reason handshake. Public launch reads and the staged `426 app_update_required` custody gate are defined in [Shop handovers — staged minimum rider build](SHOP_HANDOVER_API.md#staged-minimum-rider-build).

Default `GET /settings` response:

```json
{
  "version": 4,
  "settings": {
    "serviceFeeRateBps": 1000,
    "serviceFeeVisibleToClient": true,
    "riderCommissionBps": 8500,
    "clientRiderLocationRevealDistanceMeters": 1000,
    "riderLocationRefreshIntervalSeconds": 20,
    "riderLocationStaleAfterSeconds": 120,
    "downpaymentPercent": 100,
    "issueWindowHours": 24,
    "productionNudge": {
      "enabled": true,
      "afterValue": 4,
      "afterUnit": "hours",
      "repeatValue": 4,
      "repeatUnit": "hours",
      "maxCount": 3
    },
    "deliveryFeeBands": [
      { "zone": "nearby", "label": "Nearby", "maxDistanceMeters": 5000, "feeMinor": 8900 },
      { "zone": "away", "label": "Away", "maxDistanceMeters": 10000, "feeMinor": 14900 },
      { "zone": "long_distance", "label": "Long Distance", "maxDistanceMeters": 15000, "feeMinor": 22900 },
      { "zone": "out_of_zone", "label": "Out of Zone", "maxDistanceMeters": null, "baseFeeMinor": 4000, "perKmMinor": 1500 }
    ],
    "paymentQr": { "method": "qr_manual", "caption": "QR Ph" }
  }
}
```

`shopReceiptScanRequired` (Finance, default `false`, Super Admin editable through the same handshake) makes the shop attach its invoice/receipt scan before Ready for rider pickup; see [SHOP_RECEIPT_SCAN_API.md](SHOP_RECEIPT_SCAN_API.md).

`expressRiderPinRequired` (default `false`, Super Admin editable through the same handshake) makes an Express delivery rider's pickup checks wait until the shop has entered that rider's 6-digit PIN; see [Express rider PIN](EXPRESS_API.md#delivery-the-rider-pin-step). Turn it on only after rider and supplier builds that show the PIN step reach coverage.

`shopEarlyAccessEnabled` (default `false`, including older rows that omit it) is
Super Admin only through the same version/reason handshake. False refuses new
shop early-access signups/grants with `409 shop_early_access_disabled`; customer
early access stays open. Enable only after all old API/mail consumers are gone.
[Early access](EARLY_ACCESS_API.md#activation-and-mixed-version-rollout) defines
the deployment order, legacy grant repair and stricter old-binary rollback guard.

`sampleBatchHoldDays` (default `14`, whole days 1–90, Super Admin editable through the same handshake) is how long a sampled batch price is held after the sample is delivered; see [SAMPLE_FIRST_API.md](SAMPLE_FIRST_API.md).

`artworkGuidance` (the recommended resolution and colour per product type, Super Admin editable through the same `PATCH /settings` handshake) is described in [ARTWORK_GUIDANCE_API.md](ARTWORK_GUIDANCE_API.md).

`paymentQr` describes the single supported manual QR checkout method. `method` and `caption` stay `qr_manual` / `QR Ph`. When Super Admin has activated a plate, `imageUrl` is the cache-busted public path `/public/payment-qr?v=<fileId>` (API-root relative). Omit `imageUrl` when none is uploaded — clients then use their bundled fallback. Do not advertise another payment method.

Upload is two steps: Operations or Super Admin may upload the file; only Super Admin may activate it:

1. `POST /files` with `purpose=payment_qr` and a JPEG, PNG, or WebP (up to 5 MiB). Not attachable to an order (`400 payment_qr_not_attachable`).
2. `POST /settings/payment-qr` `{ "fileId": "file_…", "reason": "…" }` activates that ready file as the platform QR, retires the previous one, and is audited. Repeating the same `fileId` is a no-op.

```http
GET /public/payment-qr
```

Unauthenticated. Streams the current ready plate so checkout and the ops preview do not depend on a signed MinIO URL. `404 {"error":"payment_qr_not_found"}` when none is active. `GET /public/payment-qr.jpg` is the same resource.

### Delivery distance zones

`settings.deliveryFeeBands` is the single source for distance labels and delivery prices (`src/operational-model.js`). The four zone keys and names are Nearby, Away, Long Distance, Out of Zone. Only Super Admin can edit the first three `maxDistanceMeters` values. Bounds are inclusive: a distance exactly at an upper limit stays in that zone, and the next zone starts above that limit. Defaults remain 5,000 / 10,000 / 15,000 m; Out of Zone starts above the saved Long Distance limit and has `maxDistanceMeters: null` (no maximum). Distances computed from coordinates are rounded to whole metres before band selection, as before. The former 4,999 m default becomes 5,000 m for future quotes.

The first three bands use `feeMinor`. Out of Zone has **no `feeMinor`**; its price is `baseFeeMinor + perKmMinor * ceil(distanceMeters / 1000)`, applied to the **whole** distance, not only the excess beyond the saved Long Distance limit. With the defaults, 15,001 m costs 28,000 minor units (PHP 280), 16,000 m costs the same, and 16,001 m or 16,200 m costs 29,500 (PHP 295). Integer arithmetic rejects overflow. Out of Zone is never excluded because of its distance. New commitments use the configured 80/20 rider/GRIDGO split; existing snapshots remain unchanged.

Migration `1790812800000_delivery_distance_zones` preserves the three stored flat fees, adds the fixed zone metadata and 15,000 m cap, adds the Out of Zone band, and increments the settings version. It never updates orders, jobs, or their stored fees/splits. Existing accepted prices remain snapshots. Unusual legacy tables with other than three bands require review before migration.

Out of Zone defaults to **PHP 40 base + PHP 15 per kilometre**. Migration `1790985600000_out_of_zone_delivery_price` replaces only the shipped Out of Zone placeholder (7500/1000), increments the settings version only on change, and preserves customized prices and all three flat fees (including production PHP 89/149/229). Its down step restores 7500/1000 only when the band still holds 4000/1500. Existing order/job snapshots stay unchanged.

Fresh settings use PHP 89 / 149 / 229 for the three flat fees. Existing configured fees are preserved by seed and migration. Editable limits reuse the existing meter fields, so no new schema/data migration is needed; existing migrations retain the 5 / 10 / 15 km limits and stored flat prices. Only Super Admin can change limits and prices without a release:

```http
PATCH /settings
```

```json
{
  "expectedVersion": 4,
  "serviceFeeRateBps": 1000,
  "issueWindowHours": 48,
  "deliveryFeeBands": [
    { "zone": "nearby", "label": "Nearby", "maxDistanceMeters": 3000, "feeMinor": 8900 },
    { "zone": "away", "label": "Away", "maxDistanceMeters": 8000, "feeMinor": 14900 },
    { "zone": "long_distance", "label": "Long Distance", "maxDistanceMeters": 20000, "feeMinor": 22900 },
    { "zone": "out_of_zone", "label": "Out of Zone", "maxDistanceMeters": null, "baseFeeMinor": 4000, "perKmMinor": 1500 }
  ],
  "reason": "Update delivery zone limits"
}
```

The patch is an audited compare-and-swap: `expectedVersion` must match `GET /settings`, `reason` is mandatory, and success increments `version`. `serviceFeeRateBps` and `riderCommissionBps` are actual JSON integers from 0 through 10,000; `issueWindowHours` is an actual JSON integer from 1 through 720. Send the complete `deliveryFeeBands` array when editing limits or fees; omit it to keep the current table. The array must contain exactly the four fixed `zone` keys and labels shown above, in that order, with the final maximum `null` (`400 invalid_delivery_fee_bands` otherwise).

Each of the first three `maxDistanceMeters` values must be an actual JSON integer from 1 through 100,000 (100 km), or the API returns `400 invalid_delivery_zone_limit` with the invalid `field`. The three limits must be strictly increasing (`400 delivery_zone_limits_not_increasing` with the invalid `field`). Dashboard inputs in km must convert to whole metres; decimal km values are supported at meter precision. Equal limits, zero, negative values, fractional metres, and numeric strings are rejected. Each `feeMinor`, `baseFeeMinor`, and `perKmMinor` must be a non-negative JSON safe integer (`400 invalid_money` otherwise). Numeric strings are rejected rather than coerced. Settings changes affect only future commercial commitments.

`serviceFeeVisibleToClient` (JSON boolean, default `true`; anything else is `400 invalid_service_fee_visibility`) decides whether client checkout names the `Service fee · N%` row. When false, client order projections also omit legacy payment `componentLines`, including accepted/pending quotes and quote history; staff and supplier projections retain them. Receipt-ready inbox copy is fee-neutral regardless of this setting. It never changes money: the fee is still charged and still inside the client's Printing amount. Omitted on PATCH, the current value is kept; absent on an older row, GET returns `true`.

`downpaymentPercent` is the share of an order-match checkout the client pays up front: `100` (default) or `75`. Anything else, including strings and `null`, is `400 invalid_downpayment_percent` with `field: "downpaymentPercent"`. It decides new checkouts only; see [Upfront checkout](#upfront-checkout). Omitted on PATCH, the current value is kept; absent on an older row, GET returns `100`.

`quoteValidityDays` (default `7`, integer 1–90) is how long published quote options stay acceptable; Super Admin only, other values are `400 invalid_quote_validity_days`. It applies to the next publish; see [Quote requests](QUOTE_REQUESTS_API.md#validity).

`shopMoveCoverBps` (Super Admin, whole number 0–10,000, default `5000`) is GRIDGO's cover for a dearer substitute shop as basis points of the original order's service fee, never above the fee actually collected; anything else is `400 invalid_shop_move_cover`. Omitted on PATCH, the current value is kept; absent on an older row, GET returns `5000`. Contract: [Substitute-shop price rule](SHOP_RECOVERY_API.md#substitute-shop-price-rule).

`productionNudge` is the live cadence for a shop that has not made the next production move. Desk (Operational settings, both `/ops/settings` and `/admin/settings`) edits one object on this same route:

| Field | Rule |
|---|---|
| `enabled` | JSON boolean. `false` writes no new reminders; existing inbox rows stay. |
| `afterValue` + `afterUnit` | First reminder. Unit is `"seconds"` (1–3600), `"minutes"` (1–1440), `"hours"` (1–720), or `"days"` (1–30). Seconds and minutes exist so Desk can check the reminder without waiting hours. |
| `repeatValue` + `repeatUnit` | Each later reminder. Units may differ from the first wait. Same bounds. |
| `maxCount` | Whole number 1–10, including the first reminder. The last one also writes `ops_production_inactive` for each Operations and Super Admin membership. |

The stored object keeps value and unit. The sweep converts to a duration when it reads: seconds stay seconds, minutes are `value * 60` seconds, hours are `value * 3600` seconds, and days are `value * 24` hours. A later change does not rewrite occurrence keys or old inbox rows; the next tick uses the new policy. Omitted on PATCH, the previous object is kept. Absent on an older row, GET returns the defaults above.

Desk fields, in order: an Enabled toggle; “First reminder after” (number and Seconds/Minutes/Hours/Days); “Then remind every” (number and Seconds/Minutes/Hours/Days); “Stop after” (1–10, caption “Including the first reminder.”); and “In force right now”, one sentence from the saved object. A shop cannot set this.

Supplier payment timing preferences use `GET|PATCH /supplier-payment-terms`. `GET` returns the caller's terms to a supplier; Operations/Super Admin may select a supplier with `?supplierId=`. Supplier-only `PATCH` accepts any subset of `deliveryDownpaymentRateBps`, `pickupFullOnlineEnabled`, `pickupDownpaymentStoreEnabled`, and `pickupDownpaymentRateBps`, and returns `{ "terms": SupplierPaymentTerms }`. Delivery accepts `deliveryDownpaymentRateBps: 0|2500|5000`. Pickup full-online is independently enabled; pickup downpayment-at-store requires a rate of `2500|5000`, while disabling that mode clears its rate to `null`. When the supplier profile enables pickup, at least one pickup mode must remain enabled. Accepted quotes snapshot these terms.

## Client ready-time promises

Every public cart line includes `promiseBy: string | null`, including `GET /me/carts/:id` and compact line-mutation responses. The string is an ISO 8601 UTC timestamp, for example `"2026-09-28T06:00:00.000Z"`. It is the projected client ready time for that listing and quantity at request time, including active work already queued at the shop, the listing's effective turnaround (inherited or overridden), daily capacity, the shop's working hours and closures, and GRIDGO's promise allowance. It is `null` when the listing/shop is unavailable or its calendar cannot produce a projection. Clients should show an unavailable estimate for `null`, rather than deriving a ready time from raw turnaround hours.

Matching, cart previews, and checkout share `projectShopFinish` in `src/order-match.js`. For the same listing, quantity, queue, calendar, settings, and instant, they produce the same `promiseBy`. Matching initially uses the fastest eligible listing for the requested subcategory before the client configures quantity; selecting a slower listing or a capacity-limited quantity can move the preview later. Each cart line is projected individually; checkout uses the basket's maximum turnaround and total quantity for its shop job.

Cart promises are live estimates, not reservations: elapsed time or changes to the shop's queue/calendar can move them. Checkout recomputes before adding its own job to the queue and snapshots `orders.promiseBy`; subsequent cart refreshes do not change that saved promise. The checkout response exposes this client promise as `order.readyBy`. The separate stored `orders.readyBy` is the shop's unpadded deadline and must not be exposed to the client. See [Client order match API](ORDER_MATCH_API.md) for the full match/cart contract.

## Price estimate and exact money

At `POST /orders`, `priceRange` is a client-safe supplier-subtotal estimate:

```json
{
  "priceRange": {
    "supplierSubtotalMinMinor": 45000,
    "supplierSubtotalMaxMinor": 50000,
    "serviceFeeStatus": "calculated_at_quote_acceptance",
    "deliveryFeeStatus": "pending_supplier_assignment"
  }
}
```

It is derived from current product and live-service reference prices. No supplier or delivery point is selected yet, so delivery is pending. It is an estimate, not an authorization.

Order creation validates its inputs before drafting anything: `quantity` must be a positive integer (omitted means `1`) or the request is `400 invalid_quantity`, and `zone` must be an active zone code from `GET /zones` (omitted means `davao_central`) or the request is `400 invalid_zone`. When the reference catalog has not been seeded, creation fails with `409 catalog_not_seeded` instead of estimating from missing data.

The assigned active supplier issues a versioned final quote:

```http
POST /orders/:id/transition
```

```json
{
  "state": "supplier_accepted",
  "supplierSubtotalMinor": 100000,
  "promisedDate": "2026-08-12T09:00:00.000Z"
}
```

The response state is `awaiting_checkout`. The versioned quote captures line/specification/format choices, the supplier shop, promised date, and payment terms; it is not yet commercial history.

The assigned supplier may supersede a pending quote, or a client-accepted commitment whose payments are all still `not_submitted`, by issuing `supplier_accepted` again with a non-empty `reason`. The API archives the prior quote, audits `order.quote_superseded`, clears the prior commercial snapshot and payment plan, increments the quote version, and returns to `awaiting_checkout`. Once any payment submission or authorization has started, supersession returns `409 payment_authorization_started`.

The owning client accepts the exact version and selects one offered fulfillment/payment plan:

```json
{
  "state": "awaiting_initial_payment",
  "quoteVersion": 1,
  "fulfillmentMode": "delivery",
  "paymentPlan": "delivery_online"
}
```

Acceptance snapshots the service-fee setting and every money/fulfillment field, creates generalized payments and component allocations, and returns `awaiting_initial_payment`. A mismatched version is `409 quote_stale`.

Task G defines and validates both pickup financial shapes, but pickup commercial commitment remains contained until Task H owns handover. Selecting either pickup plan currently returns `409 pickup_fulfillment_not_available`; it does not create a payable pickup order or expose that order to rider dispatch.

### Hub pick-up settings

`GET /settings` exposes `settings.hubPickup: {point,schedule,feeMinor,hoursSource,effectiveSchedule}` to authenticated apps. `point` is the existing GRIDGO hub from `src/gridgo-office.js` and is read-only. Defaults are `feeMinor: 0` (PHP minor units) and `schedule: null`, which means the hub follows `settings.operatingHours.schedule` (`hoursSource: "operating_hours"`); a set hub schedule wins (`hoursSource: "hub"`). `effectiveSchedule` is the schedule that applies; contract: [Hub and Admin App](HUB_HANDOVER_API.md#hub-and-admin-app). Migration adds these defaults to existing settings; no existing order or cart is changed.

Only a Super Admin membership may include `hubPickup` in `PATCH /settings`, using the existing `expectedVersion` and nonblank `reason` handshake. Operations may continue editing its other settings but receives `403 forbidden` when attempting this field. Send the complete `{schedule,feeMinor}` object; omission preserves the previous value. Negative, fractional, string or unsafe fees return `400 invalid_hub_pickup`; invalid schedules return `400 invalid_hub_pickup_schedule`. Stale versions return `409 settings_version_conflict`. Success increments version and audits previous/current settings atomically.

Example dashboard update (sample hours, not production defaults):

```json
{
  "expectedVersion": 4,
  "reason": "Configure collection hours",
  "hubPickup": {
    "feeMinor": 0,
    "schedule": {
      "utcOffsetMinutes": 480,
      "week": [
        { "weekday": 1, "opensMinute": 540, "closesMinute": 1020 },
        { "weekday": 3, "opensMinute": 540, "closesMinute": 1020 },
        { "weekday": 5, "opensMinute": 540, "closesMinute": 1020 }
      ],
      "closures": []
    }
  }
}
```

Schedule follows the shared `src/availability.js` validation: weekday 0 is Sunday through 6 Saturday, times are whole minutes after midnight (0–1440), closing is after opening, and same-day windows cannot overlap. A configured schedule has at least one opening window (maximum 28); optional closures (maximum 120) use inclusive `startDay` / `endDay` date strings. `null` clears the hub schedule so the hub follows operating hours again. The dashboard follow-up should place this editor next to delivery bands, restrict editing to Super Admin, and leave the fee at zero until explicitly configured. Read-only apps should label `hoursSource: "operating_hours"` as following GRIDGO's operating hours.

The opt-in pre-match request and read-only checkout contract, including compatibility and fulfillment-charge fields, is [Fulfillment before matching](ORDER_MATCH_API.md#fulfillment-before-matching). Placed pickup orders and their invoices preserve the schedule and fee at checkout; subsequent settings edits apply only to future checkouts.

### Rider delivery split

The gated first-delivery incentive makes a one-time 100% rider-share snapshot
on successful completion inside the fixed Manila period. Normal configured rate
snapshots resume after expiry; past payouts stay fixed. Release defaults, COD
custody credits, read-only Admin dates, wallet states and the reminder contract
are in [Rider commission-free period](RIDER_COMMISSION_FREE_API.md).

`riderCommissionBps` means **the share the rider keeps**, default `8000` (80% rider, 20% GRIDGO). Only Super Admin edits it through `PATCH /settings`, e.g. `{ "expectedVersion": 4, "riderCommissionBps": 8000, "reason": "Delivery split update" }`. Other roles receive `403 forbidden`. Null, strings, fractional and out-of-range values return `400 invalid_rider_commission_rate` with `field: "riderCommissionBps"`; stale versions return `409 settings_version_conflict`. Omitting the field keeps the current setting. The change is audited with previous/current settings.

Quote acceptance and cart checkout snapshot the setting when the delivery fee is set. Each order and its checkout job store the rate; later settings and assignment do not reprice it. The gated first-delivery benefit above permits one uplift to 100% at successful completion; completed snapshots then stay fixed. Migration `1786978800000` preserves all pre-existing orders/jobs at `10000` (their original full rider pass-through), while seeding `8500` for new commitments. Migration `1795320000000` sets the new-commitment policy to `8000` without editing any existing order/job snapshots. A permitted quote supersession creates a new commercial commitment with the then-current rate. Zero-fee pickup jobs have zero rider payout and zero GRIDGO delivery share.

The following top-level fields are on rider and Operations/Super Admin order projections, including `GET /dispatch/offers` (`offers[]`), dispatch mutation responses (`order`), and `GET /orders` / `GET /orders/:id`. The rider app should sum `riderPayoutMinor` for its completed-delivery earnings view; `deliveryFeeMinor` remains the gross client charge. These amounts describe entitlement, not a recorded bank transfer; this contract adds no rider withdrawal or payout-release endpoint.

| Field | Meaning | Example (minor units) |
|---|---|---:|
| `deliveryFeeMinor` | Gross delivery fee charged to client | 2500 |
| `riderCommissionBps` | Immutable rider share rate | 8500 |
| `riderPayoutMinor` | `floor((deliveryFeeMinor * riderCommissionBps + 5000) / 10000)` | 2125 |
| `platformDeliveryShareMinor` | `deliveryFeeMinor - riderPayoutMinor` | 375 |

Rider rounding is half-up; GRIDGO gets the exact remainder. For a fee of `10` minor units at `8500` bps, the rider receives `9` and GRIDGO `1`. PostgreSQL generated `BIGINT` columns compute the same split with exact numeric arithmetic, and database triggers protect the rate snapshots. Client and supplier projections omit the three internal split fields. Client totals and invoices continue to show the gross delivery charge.

Ops order/finance projections additionally include `deliverySettlement`: the four fields above plus `collectedMinor` (confirmed gross delivery collections), `riderCollectedMinor`, and `platformCollectedMinor`. Collection is summed across confirmed payment allocations before applying the snapshot rate and half-up rounding, so installment rounding never adds an extra centavo. `platformRevenue.billedMinor` now includes service fee plus GRIDGO's delivery share; `collectedMinor` includes confirmed service-fee allocations plus the collected GRIDGO delivery share. `recognizedMinor` follows the existing delivered-state and adjustment/refund rules on this combined amount. Supplier principal, collection caps, and payout milestones are unchanged.

The persisted payment allocation component `delivery_pass_through` remains the compatibility name for **gross delivery collection**, including both shares. It is not rider earnings. Keeping that collection shape preserves payment-sum and supplier-principal SQL invariants; ownership is represented by the separate order/job split columns.

### Worked example

| Field | Minor units | Peso meaning | Client receives field? |
|---|---:|---:|---|
| `subtotalMinor` | 100000 | ₱1,000 items subtotal | yes |
| `serviceFeeRateBps` | 1000 | 10% | yes |
| `serviceFeeMinor` | 10000 | ₱100 | yes |
| `deliveryFeeMinor` | 2500 | ₱25 | yes |
| `totalMinor` | 112500 | ₱1,125 | yes |
| initial online (25% supplier principal + fee) | 35000 | ₱350 | yes |
| final online (supplier remainder + delivery) | 77500 | ₱775 | yes |

`round_bps(x,bps) = floor((x*bps+5000)/10000)`. Application calculations use `BigInt`, PostgreSQL constraints recompute the formula with exact `numeric`, and the HTTP boundary rejects results outside the JavaScript safe-integer range. The service fee and initial supplier principal are rounded independently; the supplier remainder is subtraction, so it receives every principal-rounding cent. Delivery never enters the fee base, and the full service fee is allocated to the initial payment.

For the rounding vector `supplierSubtotalMinor = 99999`, a 1,000-bps service fee is `10000` and a 2,500-bps initial supplier principal is `25000`; the supplier remainder is therefore `74999`. With the `2500` delivery fee, the initial online installment is `35000`, the final online installment is `77499`, and the client total is `112499`.

### Visibility authorization

- Client: items subtotal, service fee, delivery, total, accepted plan/installments, its submitted references, and plain progress history; no shop payout fields, stage codes/status, or internal proof events.
- Assigned supplier: its full supplier subtotal, zero-deduction settlement card, and milestone amounts; never client payment references. For pickup-at-store plans, the card reports the amount due separately and keeps received-at-store at zero until a later lifecycle owns an explicit receipt signal.
- Rider: client-safe order totals and the snapshotted delivery split above; no supplier payout, allocation, milestone, or client-reference details.
- Operations/Super Admin: full client totals, allocations, supplier settlement, combined service-fee/delivery-share revenue fields, and milestone amounts.

All order-returning endpoints use this projection.

`physicalInvoiceRequest` is read only by the owning client and by Operations/Super Admin. Suppliers and riders never receive it: nobody prints or carries the paper copy, so the client's office contact is not theirs to have.

Operations revenue cards expose `billedMinor`, `collectedMinor`, `recognizedMinor`, `adjustedMinor`, and `refundedMinor` separately. Adjustment and refund values retain their signed stored amounts; both contribute to recognized revenue only after fulfilment.

## Digital payment plans and allocations

Canonical installment codes are `initial` and optional `final_online`. The legacy route aliases `downpayment` and `balance` map to those codes. These online installment routes reject cash with `cash_route_required`; cash checkout and settlement use the separate, disabled-by-default [cash delivery contract](CASH_ON_DELIVERY_API.md).

Order payment shape:

```json
{
  "payments": {
    "initial": {
      "amountMinor": 35000,
      "label": "Initial online payment",
      "percent": 25,
      "componentLines": [
        { "component": "supplier_principal", "amountMinor": 25000 },
        { "component": "service_fee", "amountMinor": 10000 }
      ],
      "method": "qr_manual",
      "status": "not_submitted",
      "reference": null,
      "submittedAt": null,
      "confirmedAt": null,
      "confirmedBy": null,
      "confirmationSource": null,
      "rejectedAt": null,
      "rejectedBy": null,
      "rejectionReason": null
    },
    "final_online": {
      "amountMinor": 77500,
      "label": "Final online payment",
      "percent": 75,
      "componentLines": [
        { "component": "supplier_principal", "amountMinor": 75000 },
        { "component": "delivery_pass_through", "amountMinor": 2500 }
      ],
      "method": "qr_manual",
      "status": "not_submitted",
      "reference": null,
      "submittedAt": null,
      "confirmedAt": null,
      "confirmedBy": null,
      "confirmationSource": null,
      "rejectedAt": null,
      "rejectedBy": null,
      "rejectionReason": null
    }
  }
}
```

Statuses: `not_submitted | pending_confirmation | confirmed | not_required`. `not_required` is the zero-peso balance of an order paid in full up front (below). Clients must treat an unknown status gracefully rather than as an error.

### Upfront checkout

New orders are paid **100% up front** by default. The split is the Super Admin setting `downpaymentPercent` (`100` default, or `75`) on `PATCH /settings` with the usual `expectedVersion` handshake, so the business can return to 75/25 without a release.

- Cart checkout snapshots the setting on the order as `downpaymentPercent`, like the rider delivery split. The setting changing later never changes an order already placed.
- At `100`: `downpaymentMinor = totalMinor` and `balanceMinor = 0`. `payments.initial` carries the whole total (label `Full payment`), and `payments.final_online` stays in the installment list at `amountMinor: 0`, `status: "not_required"` (label `No balance`). All payment allocations sit on `initial`.
- At `75`: the 75/25 split exactly as before — `downpaymentMinor` is `round_bps(totalMinor, 7500)`, the balance is the remainder with status `not_submitted`, and each component is allocated 75/25.
- Nobody can submit, confirm or reject a `not_required` balance: `POST /orders/:id/payments/{final_online|balance}/{submit|confirm|reject}` answers `409 balance_not_required`.
- Every gate that waits on the balance treats `not_required` as settled: rider delivery completion, the counter hand-over (`POST /orders/:id/collection`), the counter collect-hold flag, and the client's `paymentAction`. Payout caps need no special case: all supplier principal is allocated to the one confirmed payment, so it covers every stage.
- Confirming the initial payment of an upfront order sets `paymentStatus: "paid"` (a 75/25 order still reads `initial_payment_confirmed` until its balance is confirmed).
- Order reads gain top-level `downpaymentPercent`. The checkout response's `paymentPlan` carries `downpaymentPercent`, `downpaymentMinor`, `balanceMinor`, `downpaymentStatus` and `balanceStatus`; the invoice's `paymentPlan` carries `downpaymentPercent`, `downpaymentMinor` and `balanceMinor`.
- Orders placed on 75/25 before the snapshot existed have no stored `downpaymentPercent`; reads report `75` for them and they keep their balance step unchanged. `paymentPlan` stays `order_match_qr_75_25` for every order-match checkout: it names the plan, and `downpaymentPercent` is the split.

Migration `1786996800000` adds `not_required` to the `order_payments.status` check. Its `down` refuses while any `not_required` row exists.

Client submission:

```http
POST /orders/:id/payments/initial/submit
POST /orders/:id/payments/final_online/submit
```

```json
{ "method": "qr_manual", "reference": "GCASH-ABC123" }
```

Payment is `409 commercial_commitment_required` until the final quote is accepted. Initial submission changes the order to `initial_payment_review`; final-online submission requires confirmed initial payment.

Manual confirmation:

```http
POST /orders/:id/payments/initial/confirm
POST /orders/:id/payments/final_online/confirm
```

```json
{ "note": "Reference matched Operations wallet" }
```

Only Operations/Super Admin. **On a cancelled order:** do not take away any reconciliation that works on dev today. A cancelled order never reopens. A receipt decision that only records money and leaves the state alone stays allowed exactly as before: the `final_online`/`balance` receipt, and an Express receipt the shop was already released on (the instant receipt; staff see it as a non-null `expressOrder.payment.release` in the order response). Confirm keeps the order `cancelled` and the refund request route then works; reject keeps it `cancelled`. Only a decision that would move the cancelled order is refused with `409 payment_order_cancelled` (`{state, installment, status}`): the `initial`/`downpayment` receipt of a regular order or a checked Express receipt. That transfer is reconciled by hand. A completed order keeps both routes, because an Express order can be handed over on an instant receipt that Operations has not yet decided. Confirmation sets `status: "confirmed"`, actor/timestamp, and `confirmationSource: "manual_ops"`. Initial confirmation changes the order to `payment_authorized`; final-online confirmation marks online collection paid. Delivery is blocked until final online payment is confirmed or `not_required`.

Manual rejection:

```http
POST /orders/:id/payments/initial/reject
POST /orders/:id/payments/final_online/reject
```

```json
{
  "reason": "The submitted GCash reference does not match the Operations wallet. Check the reference and submit it again."
}
```

Only Operations/Super Admin. Rejection restores `status: "not_submitted"`, clears the submitted reference/timestamp, and records `rejectedAt`, `rejectedBy`, and `rejectionReason`. Where the order goes depends on the receipt: a regular or checked Express initial receipt returns the order to `awaiting_initial_payment` (`awaiting_downpayment` on a revision-1, money-model-1 order); an Express instant receipt the shop was already released on leaves the state as it is (work continues, `expressOrder.payment.release.receiptRejected` is set, and handover waits for a new receipt); final-online rejection leaves the production state intact. The timeline and audit log retain the rejection.

Exact rejection errors:

| Status | `error` | Meaning and recovery |
|---:|---|---|
| 400 | `payment_rejection_reason_required` | `reason` is blank or missing; state the concrete payment problem and what the client must correct. |
| 403 | `forbidden` | caller is not Operations or Super Admin. |
| 404 | `order_not_found` | no order has that ID. |
| 409 | `payment_order_cancelled` | the order is `cancelled` and this is its `initial`/`downpayment` receipt (regular, or checked Express); deciding it would move the order. Show it read-only and reconcile the transfer by hand. Also returned by confirm, and by submit for every installment on a cancelled order. |
| 409 | `payment_not_pending` | installment has no submitted payment awaiting review; refresh before acting. |
| 409 | `payment_already_confirmed` | installment is `confirmed`; accepted money cannot be reversed through this route and needs manual reconciliation. |
| 409 | `balance_not_required` | the order was paid in full up front; its balance has nothing to pay. Also returned by submit and confirm. |

## Supplier payout milestones

A shop is paid across proof-gated stages, every one a share of the shop's own cost (`supplierPriceMinor`, less anything the client paid the shop directly: `supplierPlatformPayoutMinor`) and never of the client's total, service fee, or delivery fee. Each order snapshots the plan it was committed under as `payoutPlanVersion`, like `downpaymentPercent` and the rider split; changing the current plan never reshapes an order already placed. The shares live in one place, `src/payout-plan.js`, mirrored per version by the database invariant.

**Plan 2, the escrow split** (every order committed from 25 Sep 2026; gridgo-api#68, #73):

| Position | `code` | `label` | `sharePercent` | `releaseRequires` | Releasable when |
|---:|---|---|---:|---|---|
| 1 | `production_started` | Start of production | 40 | `shop_proof` | the assigned shop attached its start-of-production Proof of Fulfilment and the order is in `production` or later |
| 2 | `delivered` | Delivered | 35 | `delivery_proof` | the client has the job (`delivered`, `issue_window_open`, `completed`, `payout_released`) with delivery proof. The rider's `POST /dispatch/:id/delivery` evidence is recorded as this proof automatically; the rider may also attach a `fulfilment_proof` to it, and [the same picture is listed once](#payout-proofs) |
| 3 | `issue_window` | Issue window closed | 25 | `issue_window_closed` | the complaint window has closed (`completed` or `payout_released`) -- the timer ended or the client confirmed the job fine -- with no active claim. It has no file of its own |

**Plan 4, new Express online:** one 100% `delivered` stage, available after delivery or governed Express counter handover. Verification caps, prepare/reserve, recovery offsets and independent holds apply; see [Supplier verification](SUPPLIER_VERIFICATION_API.md). Regular online plan 2 stays 40/35/25. Plan 3 keeps its frozen cash protocol.

**Plan 1, legacy four stages** (every order committed earlier, including every row that predates the column): `printing` 50% (`shop_proof`), `packaging_qc` 15% (`shop_proof`, job packed and ready for a rider), `delivered` 25% (`delivery_proof`, a rider-attached `fulfilment_proof`), `retention` 10% (`issue_window_closed`, inherits the delivered proof). These orders release exactly as before, including the system release of `retention` when the window closes with proof attached.

Amounts round half-up per stage and the last stage takes the remainder, so the stages sum exactly to `supplierPlatformPayoutMinor`. Statuses are `pending_pof | pof_attached | released`.

**Who pays.** Only Operations and Super Admin release money (gridgo-web#58). On plan 2 nothing releases on its own: not a state change, not the window timer, and not the client's `POST /orders/:id/confirm`, which only closes the complaint window and makes the last share releasable.

### Order JSON

Every order projection that carries stages carries the plan with it, so a screen renders whatever stages the order has, in array order, instead of a hard-coded list of four codes:

```json
{
  "payoutPlanVersion": 2,
  "payoutMilestones": [
    { "code": "production_started", "label": "Start of production", "sharePercent": 40, "amountMinor": 40000, "releaseRequires": "shop_proof", "status": "released", "pofFileIds": ["file_a"], "releasedAt": "2026-09-26T02:00:00.000Z", "releasedBy": "user_ops" },
    { "code": "delivered", "label": "Delivered", "sharePercent": 35, "amountMinor": 35000, "releaseRequires": "delivery_proof", "status": "pof_attached", "pofFileIds": ["file_b"], "releasedAt": null, "releasedBy": null },
    { "code": "issue_window", "label": "Issue window closed", "sharePercent": 25, "amountMinor": 25000, "releaseRequires": "issue_window_closed", "status": "pending_pof", "pofFileIds": [], "releasedAt": null, "releasedBy": null }
  ]
}
```

- `payoutPlanVersion`: `1` (legacy four stages), `2` (regular escrow split), `3` (frozen rider-paid cash) or `4` (new Express single delivered stage); `null` until a commitment creates the stages.
- `label`: the shop-facing name. Render it rather than mapping `code` yourself; a future plan adds codes without a screen change.
- `releaseRequires`: `shop_proof | delivery_proof | issue_window_closed`, what the release desk is waiting on.
- `sharePercent` and `amountMinor` are the stored snapshot. On plan 2 the `issue_window` stage stays `pending_pof` until released; it never needs a file.
- Operations/Super Admin and the assigned shop see the payout plan, amounts, references and receipts. Clients and riders receive neither `payoutMilestones` nor `payoutPlanVersion`; progress is exposed separately through plain history and `productionProgress`.

### Payout proofs

`pofFileIds` lists each proof picture once, in the order it was first filed, by the first copy still stored; draw every id it carries. One picture can reach a stage as several uploads: the rider app sends one delivery capture both as the `delivery_photo` and as the `delivered` `fulfilment_proof`, after which `POST /dispatch/:id/delivery` names the delivery photo as that same stage's proof, and a filing retried after a lost answer is a second upload. Two uploads are the same picture when their bytes hash the same (SHA-256, recorded at upload and never exposed). Two files that were both stored before uploads were hashed fall back to the same uploader, file name, size and type; a hashed upload is only ever compared by its bytes, so a new picture is never hidden behind an old one that shares its name.

- **Writing.** The delivery evidence joins `delivered` only when it is a different picture from what the stage lists. A `fulfilment_proof` whose picture the stage already lists attaches with `200` (the upload is the order's file) but is not listed again.
- **Reading.** Every projection that carries `payoutMilestones` (the assigned shop and GRIDGO Team: `ops_admin`, `super_admin`) lists each picture once, including stages stored before this rule, which are not rewritten. `productionProgress.photos` shows the same bytes uploaded twice once, comparing bytes only.
- **Many proofs.** A shop files as many `production_started` (legacy `printing`, `packaging_qc`) pictures as it wants, one attach per upload, before or after the stage is released (a released stage stays `released`; refund work holds still apply), up to 50 distinct pictures per stage; past that the attach is `409 proof_limit_reached` with `details.milestoneCode` and `details.maxProofs`. The rider's `delivered` stage follows the same rule; recording the delivery evidence is never refused for it. Release still needs only one proof.

Release:

```http
POST /orders/:id/milestones/:code/release
```

```json
{
  "note": "Proof of Fulfilment reviewed",
  "reference": "GCASH-1234567890",
  "receiptFileId": "file_5f2a…"
}
```

`note`, `reference`, and `receiptFileId` are all optional. `reference` is the wallet's own reference number (trimmed, up to 80 characters; `400 invalid_payout_reference` beyond that). `receiptFileId` binds the caller's own ready `payout_receipt` upload (`docs/STORAGE_API.md`) to the share; anything else is `400 invalid_payout_receipt`, and a receipt already bound elsewhere is `409 file_already_attached`. Both are validated before the share moves. The released milestone then carries `reference` and `receiptFileId`, the order lists the file in `payoutReceiptFileIds`, the audit row records both, and the shop's `shop_payout_released` notification quotes the reference. Clients never receive either field.

Prepared transfers require their original `attemptId`; payer ownership, uncertain outcomes, evidence-backed recording under holds and retry/reconciliation errors follow [Supplier verification](SUPPLIER_VERIFICATION_API.md#payout-desk-calls-and-ledger).

Only Operations/Super Admin (`403 forbidden` for everyone else). Stages release in any order their own gates allow; in practice that is plan order. A share that waits on a file and has none is `409 pof_required` (`production_started`, `delivered`; legacy `printing`, `packaging_qc`, `delivered`, `retention`); a share whose stage the order has not reached is `409 milestone_not_reached` (`delivered` before the client has the job is `409 delivery_required`; `issue_window` or `retention` before the window closes is `409 issue_window_open`); a code the order does not carry is `404 milestone_not_found`; insufficient confirmed supplier principal is `409 supplier_principal_not_collected`; an active claim or hold blocks every remaining stage with `409 payout_held`. Every release writes an `ops_payout_released` notification to each Operations and Super Admin membership and a `shop_payout_released` notification to the supplier. `completed -> payout_released` is permitted only after every milestone is released.

An order whose shop is paid in cash is `409 shop_paid_in_cash` on `prepare` and `release`, at every order state: the client pays the shop at its counter, or the rider of a cash delivery pays it. The shop already keeps its share, so nothing may be sent. `completed -> payout_released` gives the same code while a share of such an order is unreleased. These orders finish at `completed`; that is their normal end, not a waiting payout. A share recorded as released earlier keeps its record and its replay answer. Extras the client paid online on such an order are paid by the settlement run instead. See [Shop balances](SHOP_MONEY_API.md#cash-the-shop-already-has).

## Production progress photos

[Shop-to-rider handover](SHOP_HANDOVER_API.md) supersedes the packing sequence
below for version-2 handovers: finished unpacked photos → GRIDGO QA → ready for
rider pickup → unpacked inspection → rider packed photo → signature/pickup.
Plan-1 and already-ready jobs keep the legacy flow below. Receipt scans stay
optional. Every staff production correction in either flow now requires a
listed `reasonCode` plus the `reason` note and exposes the Forced by GRIDGO tag.


[Supplier job readiness](SUPPLIER_JOB_READINESS_API.md) defines the preflight checklist, authenticated transition refusal audit, readable job details and Operations checks for report 6C695C15. Legacy production and packing photo requirements follow this section; version-2 handovers follow the linked handover contract. Supplier invoice scans remain optional unless the [shop receipt scan](SHOP_RECEIPT_SCAN_API.md) switch is on.

Packing transitions (`supplier_self_qc` and `ready_for_dispatch`) return `409 claim_hold_active` while the order's claim payout-hold flag is set or any claim is `open`/`payout_held`. This applies to the assigned supplier and Operations/Super Admin corrections, before photo/override checks. Operations must release or resolve all active claims before packing can continue; a correction reason cannot bypass the hold.

`POST /orders/:id/transition` refuses a supplier moving `production -> supplier_self_qc`, `production -> ready_for_dispatch`, or `supplier_self_qc -> ready_for_dispatch` with `409 production_photo_required` until the job has at least one **ready, attached JPEG/PNG/WebP owned by its assigned supplier**. Body flags, unattached uploads, pending/deleted files, PDFs, another shop's files, artwork, and rider delivery evidence do not count.

One production photo is sufficient for the production-photo gate: the start-of-production image counts; a second finished-work photo is encouraged but **not required**. This is an evidence gate, not a minimum elapsed production time. Existing `fulfilment_proof` images attached for `production_started` (plan 2), `printing`, or `packaging_qc` (plan 1) count without changing payout plans. Suppliers can also upload `purpose=production_photo` and attach via `POST /files/:fileId/attach` with `{ "orderId": "..." }` while in `production` or `supplier_self_qc`; this records progress only and never satisfies or releases a payout stage. See [Storage API](STORAGE_API.md).

Older orders keep their current states and original payout rules; jobs already dispatched are not rewound or blocked at rider pickup. Older production jobs can use their existing image proofs or attach a new progress image. Operations and Super Admin can correct the same three transition edges, including a legacy job without photos, with `{ "state": "ready_for_dispatch", "reasonCode": "evidence_verified_offline", "reason": "Verified finished work at the counter" }`. A blank reason returns `400 production_override_reason_required`. Every staff correction records `order.production_override` with actor, reason, prior/next state and `photoMissing`, atomically with the state change, notifications and invalidations. Existing refund work holds still apply. The override never invents photo evidence.

Order list/detail and order mutation responses expose this additive projection to the owning client, assigned supplier/rider and Operations/Super Admin:

```json
{
  "productionProgress": {
    "status": "photos_available",
    "photos": [{
      "fileId": "file_opaque",
      "contentType": "image/jpeg",
      "at": "2026-09-28T08:00:00.000Z",
      "downloadUrl": "https://storage.example/private-signed-url",
      "downloadUrlExpiresAt": "2026-09-28T08:05:00.000Z"
    }]
  }
}
```

With no qualifying image, the response is `{ "status": "waiting_for_photo", "photos": [] }`. The client should display **Waiting for a progress photo** during production and subsequent steps until evidence exists, even after a staff correction. A gallery row exposes no uploader, private key, filename, payout stage or proof code. Signed links use the same authorization and TTL as artwork; unrelated clients and unassigned riders browsing dispatch offers receive none. If signing fails, the photo identity remains and the app can retry `GET /files/:fileId/download-url`. Attaching evidence queues order/job invalidations before commit.

### Packing photos

This subsection describes legacy handovers. For version 2 the assigned rider
attaches the packing photo after inspection; see [Shop handover](SHOP_HANDOVER_API.md).

After production, the shop uploads a separate `packing_photo` showing the finished prints packed and ready. Use `POST /files` then `POST /files/:fileId/attach` with `{ "orderId": "..." }` while `production` or `supplier_self_qc`. The existing upload validation and transactional attach checks apply. Only a ready attached JPEG/PNG/WebP owned by the assigned supplier counts; production photos, payout proofs, PDFs, pending uploads and client-supplied flags never do.

A supplier transition from either production state to `ready_for_dispatch` returns `409 packing_photo_required` until packing evidence exists, in addition to the existing production-photo gate. Jobs already dispatched stay unchanged. Existing audited staff correction remains available and records `packingPhotoMissing` alongside `photoMissing`; claim and refund holds still apply.

Order list/detail and mutation responses expose `packingProgress` with the same `{ status, photos }` shape and short-lived signed links as `productionProgress`, only to the owning client, assigned supplier and Operations/Super Admin. Raw `packingPhotoFileIds` are omitted from every projection. Riders receive neither the gallery nor metadata/download access.

Attaching a packing photo changes no order state or payout milestone. It atomically writes a client `order_packed` notification ("Your order is packed and waiting for the rider"), separate staff `order_packing_photo_received` notifications, and order/job refresh hints. The usual inbox/SSE/push outbox delivers them after commit. Retrying an already-attached file returns `file_already_attached` and creates no duplicate notification. The supplier separately confirms Ready for dispatch to notify riders.

### Plain order history

The owning client's order projection also includes `correction: { reason, requestedAt } | null`. `reason` is the client-facing Operations note from the latest `needs_qa` → `client_correction` transition; `requestedAt` is that transition's timestamp (or `null` if absent on an older row). It remains available after resubmission and later progress, until another correction request replaces it. A client-initiated proof rejection does not supply an Operations reason. Orders without a recoverable Operations correction or with a missing/blank reason return `null`, including legacy rows without history. This field is derived from existing history without a migration, and is absent for other clients, shops, riders and staff; the assigned shop and staff retain their existing raw-history access. Repeated-state internal notes never become correction reasons.

Client and rider `timeline` entries contain only `{ at, state, note }` for allowlisted progress states, with plain server-owned wording (for example **In production**, **Checking and packing your order**, **Ready for dispatch**). Two notes follow the route the job takes: on the newer shop handover (`shopHandoverVersion` 2) `supplier_self_qc` reads **Checking your finished order** and `ready_for_dispatch` reads **Ready for rider pickup**; an order the client collects at the shop (an Express pickup, or the older contained pickup) reads **Ready for pickup at the shop** instead, because no rider is called and nothing goes to GRIDGO Office. GRIDGO Office pickup and delivery keep the rider wording. Repeated-state entries, proof attachments, payout releases and arbitrary internal note/metadata fields are omitted; raw history is retained for the assigned supplier and Operations. This applies to historical rows as well as new events. `payoutMilestones`, `payoutPlanVersion`, `payoutHold` and raw proof/progress file-ID arrays are absent from client/rider orders; use `productionProgress` for the gallery. Their internal terminal `payout_released` state is projected as `completed`, including notification order-state metadata. Rider delivery earnings remain visible to the rider.

File metadata reads by clients/riders omit internal reference fields and expose legacy `fulfilment_proof` as `purpose: "order_photo"`; supplier/Operations proof metadata remains unchanged. Order progress notifications already use fixed client wording, and shop/Operations payout notifications remain role-scoped. The audit and claim-history endpoints remain staff-only. Refund history keeps the separate client refund contract and omits supplier-payment events.

## Order states and transitions

For ordinary digital (QR) orders the transition endpoint accepts only these role edges; the cash route governs cash cancellation, and an active shop recovery can refuse the ordinary transition before any of the checks below. A role label means the related account only: the owning client, assigned supplier, or assigned rider; another account with the same role receives `403 forbidden`. Endpoint-owned atomic steps are listed separately.

| From | To | Actor | Notes |
|---|---|---|---|
| `draft` | `submitted` | owning client | submit request |
| `submitted` | `needs_qa` | ops/super | start QA |
| `needs_qa` | `client_correction` | ops/super | correction required |
| `needs_qa` | `proof_approval` | ops/super | client artwork/QA decision; not supplier proof |
| `needs_qa` | `approved_for_matching` | ops/super | ready to match |
| `client_correction` | `submitted` / `needs_qa` | owning client | resubmit, except a prohibited-item hold |
| `client_correction` | `needs_qa` | ops/super | release a prohibited-item hold with a required note; ordinary QA pass still required |
| `proof_approval` | `approved_for_matching` | owning client | approve artwork/QA |
| `proof_approval` | `client_correction` | owning client | request artwork correction |
| `approved_for_matching` | `supplier_assigned` | ops/super | supplier must be eligible under the verification policy |
| `supplier_assigned` | `approved_for_matching` | assigned supplier | decline/rematch |
| `supplier_assigned` | `awaiting_checkout` | assigned active supplier | request says `supplier_accepted`; creates the next final quote version |
| `awaiting_checkout` | `awaiting_initial_payment` | owning client | accepts exact quote version and snapshots money/fulfillment |
| `payment_authorized` | `production` | assigned supplier | after confirmed initial payment and no refund hold; supplier stages still require their explicit release route |
| `production` | `ready_for_dispatch` | assigned supplier; ops/super correction | production photo required for supplier; offers and notifications go to approved riders; joint pickup QC still required |
| `production` | `supplier_self_qc` | assigned supplier; ops/super correction | production photo required for supplier; legacy client/portal compatibility; new supplier flow skips this step |
| `supplier_self_qc` | `ready_for_dispatch` | assigned supplier; ops/super correction | production photo required for supplier; legacy work can advance to the same rider handoff |
| `ready_for_dispatch` | `rider_assigned` | approved or Starter rider, ops/super | riders need an eligible reservation; staff manually assign approved riders |
| `picked_up` | `out_for_delivery` | assigned rider | checklist already passed |
| `completed` | `payout_released` | ops/super | only when all milestones released/no hold |
| `draft`, `submitted`, `awaiting_checkout`, `awaiting_initial_payment`, `awaiting_downpayment`, `downpayment_review` | `cancelled` | ops/super | [staff cancel before payment](#staff-cancel-before-payment): reason required; no receipt waiting and nothing collected |
| `initial_payment_review`, `needs_qa`, `client_correction`, `approved_for_matching`, `supplier_assigned`, `payment_authorized` | `cancelled` | ops/super | reason required; refused while any receipt waits (`payment_decision_pending`) |

For `reasonCode: "prohibited_item"`, the existing file check can hold an unstarted
order, staff can release it back to QA, or staff can open a full cancellation refund.
The hold cannot be cleared by client resubmission or generic cancellation. See
[exact payloads, projections and refusals](ORDER_MATCH_API.md#prohibited-item-decisions-at-file-check).
Cancellation uses the existing refund workflow and becomes final at settlement;
manual transfer recording remains a separate step. Review-data cancellation never
creates cash refunds.

Endpoint-owned steps:

- `awaiting_initial_payment -> initial_payment_review`: client submits initial payment.
- `initial_payment_review -> payment_authorized`: Operations/Super Admin confirms initial payment.
- `rider_assigned -> picked_up`: the assigned rider completes all six pickup checks together with the supplier before taking the package; no direct transition bypass. Failed checks require evidence and an Operations escalation; after resolution, repeat all six checks.
- `picked_up|out_for_delivery -> delivered -> issue_window_open`: delivery evidence route atomically records delivery and opens window; no direct transition bypass.
- `issue_window_open -> completed`: expiry when `issueWindowExpiresAt` has elapsed and no active hold, or the owning client's explicit early `/orders/:id/confirm`. A timely refund request independently blocks both. A reviewed post-handover refund settlement completes with a separate refund disposition; see [Client refunds](REFUNDS_API.md).

Backfilled revision-1 rows may retain `awaiting_downpayment`/`downpayment_review`; new commercial commitments never create them. Supplier-proof states and `awaiting_payment` remain retired.

Packaging readiness is not a passed pickup quality check. It makes the job available for a rider to accept and travel to the supplier. This handoff change does not alter payment confirmation, payout milestone/proof eligibility, collection caps, or claims/holds.

## Supplier decline

`POST /orders/:id/decline` accepts an optional `{reason}` from the assigned approved supplier while `supplier_assigned`. Success returns only `{order:{id,state},replaced}`; the departing supplier must remove the job from its local list and must not expect the previous full order projection. `replaced:true` leaves the order in `supplier_assigned`; `false` returns it to `approved_for_matching` for Operations. A later-state decline returns `409 decline_not_available`.

## Rider pickup checklist and escalation

Version-2 handovers use this checklist to record an unpacked inspection, then
require the rider packed photo and `/pickup-confirm` to transfer custody. Legacy
handovers retain the single request below. See [Shop handover](SHOP_HANDOVER_API.md).

```http
POST /dispatch/:id/pickup-checklist
```

```json
{
  "checks": [
    { "code": "quantity_match", "passed": true },
    { "code": "specification_match", "passed": true },
    { "code": "visible_defects", "passed": true },
    { "code": "packaging_integrity", "passed": true },
    { "code": "documentation", "passed": true },
    { "code": "supplier_sign_off", "passed": true }
  ],
  "counts": [{ "lineItemId": "cline_…", "countedQuantity": 100 }]
}
```

Each code appears exactly once with boolean `passed`.

### Counter count

`GET /orders/:id` (and the existing order projections, including dispatch offers) supplies `pickupCountItems: [{lineItemId, itemName, expectedQuantity}]` to riders, the assigned supplier and Operations/Super Admin. These are the quantities to count at the counter, derived from immutable order-line snapshots, never current catalog settings:

- Ordinary lines use the ordered `quantity` (copies/items). Pages, area and length describe one copy and do not multiply the count.
- `per_package` lines use `quantity × packageQtySnapshot` pieces. For example, two packs of 100 require a count of 200.
- Preview product lines (`whole_job` with a confirmed `productSelection` snapshot) use `productSelection.quantity` (`productSelection.quantity × productSelection.packQty` in `pack` mode only; `area`, `length`, `table`, `each`, `unit`, `job` and `ask` never multiply by dimensions or pages). Malformed or overflowed preview counts fail closed with `pickupCountItems: null` (`409 pickup_count_unavailable`).
- An older order without line items uses its stored `quantity`, with `lineItemId: null`.
- An absent/invalid quantity or package size, or an unsafe integer product, returns `pickupCountItems: null`. Submission then refuses with `409 pickup_count_unavailable`; Operations must review the order rather than the rider inventing a target.

Every checklist submission must send `counts: [{lineItemId, countedQuantity}]`, exactly one row per projected item. `countedQuantity` must be a JSON safe integer ≥ 0; missing/duplicate/unknown lines and malformed counts return `400 invalid_pickup_counts`. An older app that omits counts can no longer complete pickup. The server supplies `expectedQuantity`; a caller cannot override it.

A mismatch on **any** line (short or excess) forces the stored `quantity_match` result to `false`, even if the rider sent `true`. Surplus on another line cannot hide a shortage. An explicit failed check remains failed even when counts match. A mismatch requires the same note and attached photo as any other failed check; it never transfers custody.

Both passing and escalated orders persist `pickupChecklist.counts: [{lineItemId, expectedQuantity, countedQuantity}]` alongside `checks`, `completedAt` (server time), and `completedBy` (assigned rider user ID). These fields are available on authorized order reads, including Operations and Super Admin. `pickupChecklist` is the latest attempt; failed attempts also retain `checks` and `counts` on their escalation records, returned by `GET /escalations?orderId=:id`, even after resolution and a successful recheck. Existing historical records may omit counts; render them as not recorded, never as zero. Count/check records use the existing JSONB composites and require no migration.

A counter submission never releases a payout, attaches milestone proof, or changes any payout shares.

### Supplier handoff signature

Six passes move nothing on their own. Custody changes hands only once the supplier has signed for the handoff **on the rider's phone**, and the same request carries that signature:

```json
{
  "checks": [ "…all six passed…" ],
  "counts": [{ "lineItemId": "cline_…", "countedQuantity": 100 }],
  "signature": { "fileId": "file_…", "signerName": "Ana Reyes" }
}
```

The rider first uploads the rasterised pad as a `handoff_signature` PNG (rider-only, 2 MiB, see [STORAGE_API](STORAGE_API.md#purpose-policies)) and attaches it with `{ "orderId" }` — accepted only while the order is `rider_assigned` and the caller is its assigned approved rider. The checklist request then names that file. A file ID can be attached once and is never rebound; a retried checklist may name a file it already attached.

| Refusal | Meaning |
|---|---|
| `409 handoff_signature_required` | all six passed but no `signature.fileId` was sent — the order stays `rider_assigned`; an older client cannot take the package on the checks alone |
| `400 handoff_signer_name_required` | `signerName` missing, or outside 2–120 characters after trimming |
| `400 invalid_handoff_signature` | `fileId` is not a ready, rider-owned `handoff_signature` file attached to this order |
| `409 handoff_signature_upload_not_allowed` | (on attach) the order is no longer `rider_assigned` |
| `409 unpacked_inspection_required` | (on attach, rider-packs) the rider has not recorded the unpacked inspection; checked before the packing photo |
| `409 packing_photo_required` | (on attach, rider-packs) the inspection is recorded but the rider's packed photo for it is not |

Operating hours never refuse the signature, checklist or confirmation once a rider is assigned; see [Operating hours](OPERATING_HOURS_API.md#work-gates-and-prospective-sla-clocks). Full rider refusal list: [SHOP_HANDOVER_API](SHOP_HANDOVER_API.md#rider-client-refusal-codes).

With a valid signature the order moves to `picked_up` and the checklist records the attestation. The signature is immutable once recorded: the checklist route is closed after `rider_assigned`, and attaching another signature is refused, so re-signing requires Operations to reopen the pickup through an escalation.

```json
{
  "order": {
    "state": "picked_up",
    "pickupChecklist": {
      "status": "passed",
      "checks": [ "…" ],
      "counts": [{ "lineItemId": "cline_…", "expectedQuantity": 100, "countedQuantity": 100 }],
      "completedAt": "2026-09-19T07:24:00.000Z",
      "completedBy": "user_rider",
      "signOffPrompt": "GRIDGO partner! Quality check, done! Salamat po!",
      "handoffSignature": {
        "fileId": "file_…",
        "signerName": "Ana Reyes",
        "signedAt": "2026-09-19T07:24:00.000Z",
        "riderId": "user_rider",
        "checklistHash": "sha256 hex of {orderId, checks in canonical order, counts sorted by lineItemId}"
      }
    }
  },
  "signOffPrompt": "GRIDGO partner! Quality check, done! Salamat po!",
  "handoffSignature": { "…as above…" }
}
```

`pickupChecklist.handoffSignature` is projected to the assigned rider, the assigned supplier and Operations on every order read, so the supplier app and the ops dashboard can show who signed and when; the image itself is fetched with `GET /files/:fileId/download-url` under that purpose's read rule. The client's projection omits the field and may not read the file — the client learns the checks passed from `pickupChecklist.status`, not who signed for the shop. `checklistHash` is `checklistDigest(orderId, checks, counts)` from `src/operational-model.js`; pre-count signatures retain the original two-argument digest; escalated checklists carry `handoffSignature: null`, and checklists recorded before this contract carry no field at all.

To let the rider's phone prefill the signer, orders read by the assigned rider, the assigned supplier or Operations also carry `supplierContact: { shopName, contactName }` from the shop's profile (`null` when the order has no shop profile).

The response still returns the trained spoken line for the rider to close the checkpoint out loud; saying it is not recorded.

Any failure must include `failureNote` and one or more `evidenceFileIds` already attached to the order as rider-owned `delivery_photo` files. The order remains `rider_assigned`; `pickupChecklist.status` becomes `failed_escalated`; an `open` escalation and ops/super `pickup_check_escalation` notifications are created. The assigned shop receives one `shop_pickup_issue_changed` inbox notification naming the failed check codes, the rider’s note, and the instruction to fix the items with Operations before rechecking. Until Operations resolves it, another checklist returns `409 pickup_escalation_open`.

Operations resolves with:

```http
POST /escalations/:id/resolve
```

```json
{ "resolution": "Supplier replaced the affected batch; repeat all six checks." }
```

The rider is notified and must resubmit all six checks and fresh counts. Resolution itself never permits transport. A successful repeat still requires the supplier handoff signature.

## Physical invoice request

`POST /orders/:id/physical-invoice` takes `{contactPerson, officeAddress, operatingHours}` from the owning client and answers `201 {request}` with `orderId` and `requestedAt`. Fields are trimmed and bounded at 80/240/80 characters; anything else is `400 invalid_physical_invoice` naming the field. Another client's order is `403 forbidden`, and a second request on the same order is `409 physical_invoice_already_requested`.

The request rides in `orders.data` jsonb, so it needed no migration. It is not a state change: no transition fires and no money moves. What it does produce is a record and an instruction:

- an audit row `order.physical_invoice_requested` against the order, whose `detail` carries the contact, office and hours;
- a durable inbox row `ops_physical_invoice_requested` to every current `ops_admin` and `super_admin` membership, titled with the order id and carrying the office in its body, written once when the request first appears.

Operations acts on the inbox row. Without it the request would sit in jsonb unread, because nothing else in the lifecycle asks anybody to courier a document.

`PATCH /orders/:id/physical-invoice` with `{ "promisedDeliveryAt": "2026-09-21T10:00:00+08:00" }` is Operations/Super Admin only (`401 unauthorized` signed out, `403 forbidden` otherwise). It records when the paper copy will reach the office — not the print job's promised date. The instant must fall Monday–Friday, 08:00 inclusive to 17:00 exclusive, Asia/Manila (UTC+8, no daylight saving), else `400 promise_outside_business_hours`; an unparseable value is `400 invalid_physical_invoice`. The client's `operatingHours` is their own note and is not read as a clock. The stored value is normalized to UTC ISO. No request yet is `404 physical_invoice_not_found`. A later PATCH replaces the promise. The first promise and each changed instant also write a durable `physical_invoice_promised` inbox notification to the owning client, with the delivery date/time in Philippine time and plain wording. Repeating the same instant or editing unrelated order fields sends no duplicate notice. Notification delivery uses the existing after-commit notification/outbox path. Each one writes an audit row `order.physical_invoice_promised` with the instant, bumps `updatedAt` (so authorized views refresh), and answers `200 {request}`, which then carries `promisedDeliveryAt` for the owning client's `GET` too.

## Rider location

### Ping ingestion and privacy window

`POST /dispatch/:id/location` accepts `{lat,lng,accuracy?,recordedAt?}` from the assigned approved rider during `rider_assigned`, `picked_up` or `out_for_delivery`; other states return `409 tracking_not_active`. Coordinates must be finite JSON numbers within latitude/longitude bounds; accuracy, if present, is nonnegative meters (`400 invalid_location` otherwise). Optional `recordedAt` is a timestamp string for the source GPS fix; omission uses server receipt time. Invalid timestamps, fixes more than 30 seconds ahead, or more than five minutes old **at receipt** return `400 invalid_location_timestamp`. Time spent waiting on authentication or the transaction lock does not age a valid request into rejection. There is no server ping-specific rate limiter. Writes still use the domain transaction/advisory lock.

A valid fix no newer than the current assignment's latest fix returns `200 {ping,ignored:true}` without changing the last position or its freshness. Accepted fixes return `201 {ping}` with source time in `ping.at`, server HTTP receipt time in `receivedAt`, and processing time in `processedAt`. These server times live in `location_pings.data`; old rows retain null/missing receipt times, never invented backfills. Each new fix snapshots `leg: "pickup" | "delivery"`. A delayed source fix from before the recorded handoff remains a pickup fix even when it arrives after pickup. Reassignment starts a new tracking window, including when the same rider is assigned again.

`GET /dispatch/:id/location` returns `{ping}` for the current assignment only, or `{ping:null}`. Related approved supplier/rider, delivery client, and Operations/Super Admin may read it; pickup clients cannot track the internal transfer. The assigned supplier sees pickup fixes only during `rider_assigned`, with `shop: {lat,lng}` from the immutable pickup snapshot (null if missing). After pickup its response is `{ping:null,hidden:"picked_up"}`. The shop point is never sent to the client.

**Client visibility replaces the former distance rule.** Clients see a delivery fix during `picked_up` and `out_for_delivery`, at any distance, until delivery is recorded. No fix is exposed before pickup or after delivery, completion, cancellation, or hub arrival. `deliveryEvidence.recordedAt` also closes the window. Pickup-leg fixes stay private after pickup. Unmarked legacy fixes require a recorded pickup timestamp and a source time on/after it; unprovable legacy fixes fail closed. The deprecated `clientRiderLocationRevealDistanceMeters` setting remains readable/writable for old settings screens but has no effect on visibility. Client reads omit server receipt/processing diagnostics and add:

```json
{
  "ping": { "id": "ping_...", "orderId": "ord_...", "riderId": "user_...", "lat": 7.08, "lng": 125.62, "accuracy": 8, "at": "2026-10-14T01:00:00.000Z", "leg": "delivery" },
  "tracking": {
    "status": "stale",
    "refreshIntervalSeconds": 20,
    "staleAfterSeconds": 120,
    "settingsVersion": 4,
    "lastUpdatedAt": "2026-10-14T01:00:00.000Z",
    "ageSeconds": 125,
    "stale": true,
    "message": "Rider location temporarily unavailable"
  }
}
```

`status` is `inactive | waiting | live | stale`. During an active delivery, freshness is based on the **source GPS time**, never a recent receipt of an old fix. At the threshold (default 120 seconds), keep the last eligible position and label it with `message` and `lastUpdatedAt`; do not clear it for staleness. With no eligible fix, start the grace period at pickup (unknown legacy start is stale immediately). Outside the sharing window return `ping:null`, `status:"inactive"`, null freshness times and `stale:false`; clear the marker then. A client should also clear its marker on an access refusal or order/rider change.

Only Super Admin may change `riderLocationRefreshIntervalSeconds` (integer **15–30**, default **20**) and `riderLocationStaleAfterSeconds` (integer **30–600**, default **120**) through `PATCH /settings` with the existing `expectedVersion` and nonblank `reason`. Null, strings, fractions and out-of-range values return `400 invalid_rider_tracking_setting` with `field`. Missing values preserve the stored setting. Old rows use defaults; migration `1791986400000` fills missing settings and increments the settings version. Writes are audited and effective on the next read, including existing trips. Client tracking responses carry `settingsVersion`; use the normal `GET /settings`/version handshake to refresh configuration.

### Delivery milestones

Supplier order records include `riderArrivedAtShopAt`. Only the assigned shop receives the ISO timestamp of the current rider assignment’s recorded `at_shop` event. The field is `null` before arrival, after reassignment until the new arrival, or when no matching event exists. Suppliers receive neither `deliveryMilestones` nor rider coordinates through this field. Other roles omit `riderArrivedAtShopAt`.

Every delivery order projection for its owning client, assigned rider and Operations/Super Admin includes `deliveryMilestones`, independent of GPS availability. It always contains these six entries in order, each `{code,label,status,at}`:

| Code | Label | Source |
| --- | --- | --- |
| `rider_assigned` | Rider assigned | Dispatch acceptance/assignment |
| `heading_to_shop` | Heading to the shop | Rider progress event |
| `at_shop` | At the shop | Rider progress event |
| `picked_up` | Picked up | Governed pickup checklist/handoff |
| `on_the_way` | On the way to you | `out_for_delivery` transition |
| `arrived` | Arrived | Rider arrival event, falling back to recorded delivery |

`status` is `pending`, `completed` (observed event), or `passed` (a later milestone was reached but this intermediate event was not recorded). `at` is null when the timestamp is unknown: do not invent a time for skipped events on older apps. Milestones contain no coordinates, supplier contact, evidence IDs, or internal notes. Internal `riderProgress` is stripped from ordinary order projections. New assignments reset rider progress and ignore earlier assignment history.

`POST /dispatch/:id/milestones` takes `{milestone:"heading_to_shop" | "at_shop" | "arrived"}` from the assigned approved rider. Heading/at-shop events require `rider_assigned`; arrival requires `picked_up` or `out_for_delivery`. This route is for door deliveries. Unknown codes are `400 invalid_delivery_milestone`, wrong stage is `409 delivery_milestone_not_available`, and a new heading event after at-shop is `409 delivery_milestone_out_of_order`. Duplicate events within the allowed stage return the original timestamp without duplicate notifications. A rider cannot submit `picked_up` or confirm delivery through this route: arrival does not change order state, open an issue window or release money. Success is `200 {order}` with the role-aware projection. Each new event atomically records audit `dispatch.milestone`, client and all ops/super inbox rows (`rider_delivery_milestone`), and after-commit order/dispatch invalidation.

### Operations and diagnostics

`GET /ops/riders/locations` is ops/super only. It returns `{riders:[{riderId,name,vehicleType,plateNumber,orderId,orderTitle,state,lat,lng,accuracy,at,receivedAt,lastUpdatedAt,ageSeconds,stale,pickup,dropoff}]}`. It selects the latest stored fix per rider across current `rider_assigned`/`picked_up`/`out_for_delivery` assignments. **Riders without any fix are included**, with null position/time fields. Their grace period starts at assignment; unknown legacy start is stale immediately. Dashboard maps must skip null coordinates but retain those rows in the stale-rider list so Operations can contact them. A stale fix stays in the response. Freshness uses the same live stale threshold and source timestamp as the client.

`vehicleType` is `motorcycle | car | van | truck | bicycle`, and `plateNumber` is the profile plate (null when absent). `pickup` and `dropoff` are `{lat,lng,label}` or null. An office-collection order reports GRIDGO Office as `dropoff`; the shop's immutable pickup snapshot remains available only to its authorized parties/staff.

`GET /ops/orders/:id/location-diagnostics` is ops/super only and returns the current assignment's `orderId`, `riderId`, freshness fields, `sampleLimit:100`, `sampleCount`, `maxReceiveGapSeconds`, `secondsSinceLastReceived`, and `samples`. Each sample has `{at,receivedAt,processedAt,receiveGapSeconds,sourceDelaySeconds}`. The bounded window contains the latest 100 accepted fixes with actual receive times, sorted by receipt; the first gap and empty summary values are null. It includes the current silence since last receipt as well as completed gaps. There are no coordinates in this diagnostic response. Legacy rows without receipt times are excluded from gap calculations.

Rejected coordinate/timestamp fixes produce coordinate-free structured log events `rider_location_rejected` (`orderId,riderId,receivedAt,code`); ignored duplicate/out-of-order fixes produce `rider_location_ignored` with `code:"out_of_order_fix"`. Existing HTTP logs cover authentication, approval, assignment and inactive-state refusals with status/error codes. Logs supplement accepted-fix diagnostics; a gap alone does not prove whether the phone stopped sending, lost its network or received a refusal.

### Companion app follow-ups

- Client: render milestones even before location is shared; poll on a timer using `refreshIntervalSeconds`, refresh on resume, retain manual refresh as a backup, show last-update age and the stale message with the last known position, and clear private positions when the tracking window closes. The large live map uses the same endpoint and policy.
- Rider: send fresh source fixes for each active assignment at the configured cadence, surface API refusals/ignored fixes, and send the three progress events. Detect disabled/limited permission and background/battery restrictions locally, warn with recovery instructions, and verify background behavior on physical devices. The API cannot observe phone permission or force a suspended app to send. Avoid replaying an old backlog as current GPS.
- Dashboard: expose the two settings using the version/reason handshake, flag `stale` riders including null-coordinate rows, and make diagnostic gaps available to Operations. A client refresh timer does not itself increase the handset's GPS upload cadence.

This server change fixes the distance gate and queue-time timestamp rejection hazard. It does not establish the cause of reported handset instability: measure receive/source gaps during real deliveries and correlate phone logs before claiming background sharing is fixed. No paid location service or new phone permission policy is introduced here.

## Delivery messages

The owning client and the assigned rider can message each other about a door delivery (`src/delivery-chat.js`, gridgo-client#198). Neither side receives the other's phone number or email. Private audio calls use the separate [Calls API](CALLS_API.md); client/rider calling has the same active window, without the read-only day.

- **Open** while the assigned rider has the job (`rider_assigned`, `picked_up`, `out_for_delivery`): both can read and write.
- **Read only** for 24 hours after the delivery is recorded (`deliveryEvidence.recordedAt`, else `issueWindowOpenedAt`), whatever state follows.
- **Closed** otherwise: before a rider, on a job collected at GRIDGO Office (`fulfillmentMode: "pickup"` — its rider drives to our counter), after a cancellation, and once the day has passed. The routes refuse a closed conversation at once, and the lifecycle sweep deletes its rows. A conversation is keyed by order **and** rider, so a reassigned job starts clean and the previous rider's messages are deleted.

The client's and the assigned rider's order projection carries `deliveryChat: { status: "open" | "read_only", closesAt, retentionHours: 24 }` while it is not closed; nobody else ever sees it.

```http
GET /orders/:id/delivery-chat
```

`200 { chat, messages: [{ id, senderRole: "client" | "rider", body, attachments: [{ fileId, contentType, originalFilename }], createdAt, mine }] }`, oldest first, and marks the conversation read for the caller. `401` signed out, `403 forbidden` for anyone but the two parties (Operations included), `404 order_not_found`, `409 delivery_chat_not_available` (no rider yet, or a collected job), `410 delivery_chat_closed` (past its day).

```http
POST /orders/:id/delivery-chat/messages
```

`{ "body": "Gate is the blue one", "attachmentFileIds": ["file_…"] }` — `body` trimmed, up to 1000 characters, and may be empty only when the message carries a photo (`400 invalid_request`). `attachmentFileIds` is optional, up to four of the sender's own ready, unsent `delivery_chat_image` uploads (JPEG, PNG or WebP through `POST /files`); anything else is `400 invalid_chat_image`, and a photo already sent is `409 file_already_attached`. Photos are readable through `GET /files/:id/download-url` by the two parties only while the conversation is, and are deleted with it (see `docs/STORAGE_API.md`). `201 { chat, message }`; `409 delivery_chat_read_only` once delivered; `429 too_many_requests` past 30 messages in 10 minutes; the same `401`/`403`/`404`/`409`/`410` as the read. The other party gets an inbox row and push of type `delivery_message` (`appRole` `client` or `rider`, `orderId` set). Its copy never contains the message, because inbox rows outlive the conversation, and a burst within five minutes rides on the recipient's still-unread notice for the same assigned rider instead of ringing again. Chat push/tap contracts and app requirements: [Chat push delivery](REALTIME_EVENTS.md#chat-push-delivery-and-app-follow-up).

## Delivery and issue window

Upload and attach rider `delivery_photo` evidence, then:

```http
POST /dispatch/:id/delivery
```

```json
{ "evidenceFileId": "file_123", "evidenceType": "photo" }
```

`evidenceType` is `photo | signature`; signature is allowed when the camera cannot be used. The assigned rider, passed checklist/active transport, confirmed digital balance, and attached ready evidence are required. Success stores `deliveryEvidence`, records it as the plan-2 `delivered` stage's proof (`pof_attached`, nothing released), appends delivered history, then opens:

```json
{
  "state": "issue_window_open",
  "issueWindowOpenedAt": "2026-08-10T10:00:00.000Z",
  "issueWindowExpiresAt": "2026-08-11T10:00:00.000Z"
}
```

The hours snapshot comes from the one global setting. Request processing and the bounded periodic worker expire elapsed windows transactionally; worker scheduling is defined in [Realtime events](REALTIME_EVENTS.md#delivery-durability-and-scope). A timely client issue auto-creates a held claim; a late issue returns `409 issue_window_closed`. With no active hold, expiry sets `completed`, which makes the plan-2 `issue_window` share releasable by Operations; it releases nothing itself (a legacy order's `retention` still releases here).

The window has a second ending. The owning client may confirm the order arrived with no problems:

```http
POST /orders/:id/confirm
```

It performs the same completion the expiry sweep performs -- `completed` and a timeline entry in the client's name -- only now rather than at expiry. It pays nobody: on a plan-2 order the `issue_window` share becomes releasable by Operations or Super Admin; only a legacy order still has its `retention` released here when the rider's evidence already covers it. It answers `200 { order }`, `409 issue_window_not_open` outside the window, and `409 issue_open` while a report or payout hold is active on the order; a client cannot both report a problem and call the job clean.

## Persistence contract

PostgreSQL is the only persistence system. Versioned forward migrations create the schema; startup never creates or repairs tables. Order transitions, payment and payout movements, credits, claims, and issue handling run inside database transactions guarded against concurrent lost updates.

Fresh seed creates only reference data: taxonomy, catalog, zones, and settings. It creates no users, orders, sessions, devices, or operational records. Files remain private object-storage objects; PostgreSQL stores only file metadata and opaque relationships.

## Client refunds

The [Client refunds contract](REFUNDS_API.md) defines the durable request/review/settlement/manual-payment ledger, exact route shapes, privacy, available-funds ceilings, filing deadline, reconciliation and screen follow-ups. `POST /orders/:id/refund-requests` immediately stops work and payouts; accepted-but-unstarted and no-replacement orders are eligible for full verified-collection refunds. Operations can also cancel `payment_authorized` and `approved_for_matching` orders with a reason through the ordinary transition route; cancellation itself sends no money.

### Staff cancel before payment

`POST /orders/:id/transition` with `{ "state": "cancelled", "reason": "Client-visible reason" }`, Operations or Super Admin only. The rules below are checked in this order.

| Order | Result |
|---|---|
| The order is stopped by an open refund request or settlement, a pending deadline request or an unaccepted shop recovery (the existing work guard for every order mutation, before this route runs) | `409 refund_fulfillment_stopped` (or `reschedule_fulfillment_stopped`, `shop_recovery_pending`); resolve that case first. |
| `reason` is not a string, contains U+0000, or is longer than 2000 characters | `400 cancellation_reason_invalid`. Other control characters become spaces; the reason is trimmed. |
| Blank reason | `400 cancellation_reason_required` |
| A receipt waits on any installment (`payments.*.status: "pending_confirmation"`, including a basket transfer) in any state | `409 payment_decision_pending` `{installment, basketId}`. This takes precedence over every edge below, including a legacy `downpayment_review` row whose receipt is pending. |
| `draft`, `submitted`, `awaiting_checkout`, `awaiting_initial_payment` (never paid, or due again after a rejected receipt), `awaiting_downpayment`, `downpayment_review` with nothing collected | `200 {order}`, state `cancelled`. A legacy `downpayment_review` row with no pending or confirmed installment is eligible. |
| The same states with anything collected: a confirmed installment (a zero-cash voucher settlement included), a confirmed change or supplement payment, or a paid delivery adjustment | `409 payment_confirmed_refund_required`; use the refund request route. |
| Already `cancelled`, or a client, shop or rider | `409 transition_not_allowed` (or `403`) |
| Any state outside the transition table's cancel edges (production onwards) | `409 transition_not_allowed`; use refund and recovery. |

**After Operations decides a waiting receipt**, the next step follows the state the decision actually leads to:

| Receipt | Reject leads to | Confirm leads to |
|---|---|---|
| Regular initial receipt | `awaiting_initial_payment`: Cancel is available | `needs_qa` (money model 3; `payment_authorized` on older models): Cancel is available; file the refund |
| Revision-1 (money model 1) initial or downpayment receipt | `awaiting_downpayment`: Cancel is available | `payment_authorized`: Cancel is available; file the refund |
| Checked accept-first Express receipt (over the instant limit) | `awaiting_initial_payment`, with a new pay window: Cancel is available | `payment_authorized`: Cancel is available; file the refund |
| Express instant receipt (the shop was already released) | The state does not change. In `payment_authorized`, Cancel is available. In `production` or later, Cancel answers `409 transition_not_allowed`: the shop keeps working, the client sends a new receipt to `POST /orders/:id/express/pay`, and handover waits until Operations confirms it. | The state does not change. In `payment_authorized`, Cancel is available; in `production` or later use refund and shop recovery. |
| Balance (`final_online`) receipt | The state does not change; Cancel only where the state has a cancel edge (up to `payment_authorized`) | The state does not change; as for reject, then file the refund |

The cancel records `cancelledAt`, `cancelledBy` and `cancellationReason`, writes the `order.transition` audit row with the actor role and reason, and moves no money. A staff cancel releases a reserved voucher without forfeit, decided from the acting role rather than from `cancelledBy`: an identity that is also the order's client, cancelling as Operations, does not forfeit it. Client cancellations and older rows behave as before. The member perk is returned as for every cancel; a perk shared by a basket stays reserved until every unpaid group is cancelled. The client's "Your job was cancelled" notice ends with `Reason: <reason>`, except a Group Express order, which suppresses the ordinary client notice and sends its own group event. A shop is told only if it had the job: an Express shop that accepted and was holding the slot gets the cancellation notice, the Express jobs are cancelled, and a pending acceptance is withdrawn. A later client receipt on the closed order is refused for every installment (`409 payment_order_cancelled`), or, through `POST /orders/:id/express/pay`, kept as an Express late receipt for Operations. Test Operations can cancel review orders only.

Settlements supersede unpaid original milestones without changing their amounts or marking them paid. The separate `supplierSettlementPayouts` array appears alongside milestones for the owning supplier and Operations, with a manual exact-amount release using shop QR, reference and receipt. Refunds never recover an already released stage or rider earnings, never redeem Pilot Credits as cash, and never clear independent claims.


## Late-production penalties

See [Late-production warnings and deductions](PRODUCTION_PENALTIES_API.md) for tiers,
Super Admin settings, the default-off deduction gate, supplier/Operations reads,
reassignment eligibility, and net payout amounts.

## Production deadline rescheduling

See [Production deadline requests](ORDER_RESCHEDULE_API.md) for the one-request rule, client answers, renewed-date penalties, 24-hour expiry, consented replacement, refund and Operations endpoints.

## Shop acceptance and recovery

See [Shop acceptance and recovery](SHOP_RECOVERY_API.md) for the opening-hour deadline,
shop cancellation, client-approved replacement or full-refund choice, and dashboard failure history.

## Production-finished delivery pin

[Delivery pin confirmation and one change](DELIVERY_PIN_API.md) defines the new production-finished prompt, first-dispatch lock, verified QR surcharge, non-cancelling delivery credit, role-safe final pin and app follow-ups. Existing checkout snapshots and already-running trips remain compatible.

## Out-for-delivery drop-off confirmation

This section applies to legacy trips without the new `deliveryPin` record; new-flow orders use the contract above.

A door delivery entering `out_for_delivery` records `dropoffConfirmation: {status:"pending", requestedAt}` and its client notification/push asks the client to confirm or change the pin. Hub pickup and already-running older trips without this record retain their previous behavior. The original order/job destination, distance, paid fee, installments and rider split remain immutable snapshots.

`POST /orders/:id/dropoff-confirmation` is owning-client only, while the order is `out_for_delivery`. Send `{action:"confirm"}` to keep the original point or `{action:"change", point:{lat,lng,label}}` to request a new point. Coordinates must be finite JSON numbers in latitude/longitude bounds and the trimmed label must be 1–240 characters.

The reply is `200 {confirmation}`:

- `status:"confirmed"`, `requestedAt`, `answeredAt`, `point`: the original point was confirmed, or the new point has the same distance zone and exactly the same fee. The API compares both points using a table captured when the prompt was created, and requires that fee to match the paid order snapshot. If an older paid price cannot be reproduced from that table, a changed point goes to review; confirming the original coordinates always works. Settings edits after the prompt do not change the comparison.
- `status:"needs_review"`, `requestedAt`, `answeredAt`, `requestedPoint`: the change was **not applied**. Keep the original destination and paid fee. Client copy: “This spot changes the delivery fee. Your original drop-off and payment are unchanged. GRIDGO will contact you.” Operations and Super Admin each receive an `ops_dropoff_review_requested` notification with the requested coordinates/address and the instruction to contact the client. No repricing, collection, or refund occurs.

An identical retry returns the saved answer without another audit/notification. A different second answer returns `409 dropoff_confirmation_answered`; a closed trip, hub pickup or missing prompt returns `409 dropoff_confirmation_unavailable`. Invalid input returns `400 invalid_dropoff_confirmation` or `invalid_dropoff_point`; foreign clients and other roles receive `403`.

Authorized client, rider and Operations order projections include `dropoffConfirmation`. Rider projections omit rejected `requestedPoint`; supplier projections omit the confirmation record. Internal comparison settings and the original confirmation snapshot are never projected. For compatible navigation, projected `dropoff` becomes the confirmed `point`; storage keeps the original `dropoff`. `/ops/riders/locations` uses the same effective destination. Confirmations notify the rider and staff and invalidate `orders`, `dispatch`, and `notifications`, so an open trip updates without restarting it. Pending or rejected changes continue using the original destination and do not impose a new delivery gate. The record lives in `orders.data` JSONB; no migration is needed.

## Pick-up messages

C2BE8E7A ([tracker](https://github.com/gridgoph/gridgo-supplier/issues/148)) adds a separate shop–rider conversation:

- `GET /orders/:id/pickup-chat` returns `{ chat, messages }` and marks the caller's messages read, under the domain transaction/lock. There is no separate read route.
- `POST /orders/:id/pickup-chat/messages` accepts `{ body?, attachmentFileIds? }` and returns `201 { chat, message }`. Message fields and limits match delivery chat: `senderRole: "supplier" | "rider"`, up to 1,000 characters, up to four ready JPEG/PNG/WebP uploads, and 30 sends per ten minutes.
- Only the approved assigned supplier and approved assigned rider can read/write. Authorization uses database memberships and approval cases, including `X-Gridgo-Role` selection. The current backend represents a shop by its supplier identity (`order.supplierId`); it has no separate supplier organization/member table. Clients, other shops, unassigned riders, Operations and Super Admin cannot read messages or sent photos.
- Open in `rider_assigned`, `picked_up`, and `out_for_delivery`. Read-only for 24 hours after delivery, including the rider leaving the package at GRIDGO Office (`deliveryEvidence.recordedAt`, fallback `awaitingCollectionAt`, then `issueWindowOpenedAt`). Client collection does not restart the clock. Closed otherwise. Conversation keys are order plus rider, so reassignment starts clean.
- Supplier/rider order and `/jobs` projections include `pickupChat: { status, unread, closesAt, retentionHours: 24 }` while readable. The supplier also gets `riderFirstName` in the chat summary. No client details or party phone/email fields are included in the chat. `GET` and successful sends set the caller's unread count to zero.
- Upload photos with `purpose: "pickup_chat_image"`; send them through the chat endpoint, never `/files/:id/attach`. Only their uploader can access unsent photos; sent photos follow the conversation's parties and window. Closed conversations are removed by the lifecycle sweep and photos queued for byte deletion. Opaque order references remain for open-case deletion holds and retries.
- The counterpart gets `pickup_chat_message`, `appRole: "supplier" | "rider"`, and `orderId`; apps open the job detail or rider pick-up chat. A five-minute burst shares an unread notice. Push and inbox copy omit message text/photos. Staff get a generic `pickup_chat_activity` inbox event with no conversation access.
- Errors mirror delivery chat with `pickup_chat_not_available`, `pickup_chat_read_only`, and `pickup_chat_closed`; other validation/auth errors are unchanged.

The existing client–rider delivery chat is unchanged.


### Founding Tester launch cutoff

Operational Settings also includes nullable UTC `foundingTesterLaunchAt`, written
through the existing Super Admin-only audited `PATCH /settings` with
`expectedVersion`. Accounts created strictly before it qualify; unset means all
client accounts. It does not change existing order money or revoke already-earned
labels. The profile/directory/dashboard projections, survey reward replacement,
counting rules and production backfill preflight are documented with
[Founding Tester vouchers](VOUCHERS_API.md#founding-tester-missions).

The same versioned settings handshake also accepts nullable `testerMonthlyBudgetMinor`
(integer centavos; null means no limit) and `testerSignupFormUrlTemplate` (HTTPS form
prefill URL). The Manila-month budget, five-step path, invite evidence, staff reads,
and individual Super Admin resume/void routes are defined in
[Founding Tester path and invites](FOUNDING_TESTER_API.md).
