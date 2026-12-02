# Rider document onboarding

Apply migrations `1795793000000_rider_document_review` and
`1796177000000_rider_starter` before deploying this API. Clerk remains the only
sign-in provider. Tracker references 0ABEEDCA, 8E855A34, 9EA457FE and 3D146B7C.

## Enrollment and uploads

`POST /auth/clerk/enroll/rider` creates or resumes the existing pending
application. `GET /auth/me/rider` includes `riderProfile`, `approvalCase`,
`documents`, `riderVerification`, `documentStatus`, `missingDocuments`,
`starter`, and the rider's private `riderPayoutAccount`.

Upload via `POST /files` with purpose `rider_verification_document`, then bind
via `POST /files/:fileId/attach`. Uploads are private and at most 20 MiB. The
attach body selects exactly one slot with `riderDocumentType`.

| Slot | Attach fields | Content |
|---|---|---|
| `drivers_license` (front) | `expiresOn`, a future `YYYY-MM-DD` in Asia/Manila | JPEG, PNG, WebP |
| `drivers_license_back` | None | JPEG, PNG, WebP |
| `plate_photo` | None | JPEG, PNG, WebP |
| `or_cr` | None | PDF, JPEG, PNG, WebP |
| `motorcycle_photo` | `description`, trimmed 1–500 characters | JPEG, PNG, WebP |
| `resume` | None | PDF, JPEG, PNG, WebP |

Save the licence expiry on the front slot as in released apps. Use
`PATCH /me/rider-profile` for vehicle and plate number. A typed licence or
plate number never satisfies a photo slot. A new attachment replaces the
current row for that kind and retains private history. The legacy `selfie`
slot remains optional.

An application under review locks the document slots. After a re-upload
request, the rider can replace the requested slots. Each replacement advances
`approvalCase.version`. The new row has no `reuploadReason`. After replacing
the requested slots, submit again.

## Private rider payout QR

Upload a JPEG, PNG or WebP up to 5 MiB via `POST /files` with
`purpose=rider_payout_qr`. Bind the ready private upload through the rider's
versioned payout account endpoint.

`GET /me/rider/payout-account` returns `{payoutAccount, consentWording}`.
`payoutAccount` is initially null. Display the supplied wording beside an
unticked consent control.

```http
PATCH /me/rider/payout-account
Content-Type: application/json

{
  "expectedVersion": 0,
  "accountName": "Receiving account name",
  "holder": "mine",
  "qrFileId": "file_opaque",
  "consent": {"accepted": true, "wording": "<consentWording from GET>"}
}
```

`holder` is `mine | family | other`. Use `expectedVersion: 0` to create
(`201`), then send the current version to update (`200`). The response
includes `payoutAccount.accountName`, `holder`, `qr` metadata with `fileId`,
`version`, `updatedAt`, and the server-recorded `consent`. Versions protect
concurrent changes (`409 payout_account_stale`). An upload must be the rider's
own ready payout QR. A different binding to an in-use upload returns
`409 file_already_attached`. Replacement unlinks the previous file and
notifies staff. Download with the authorized `GET /files/:fileId/download-url`.
The rider and Operations/Super Admin can read it. The endpoint saves receiving
details. Daily transfer and payout batching are a separate contract.

## Start riding and dispatch

`POST /me/rider/start` takes the current `expectedVersion` and
`consent: {accepted: true, version: 1}` from the document consent returned by
`GET /auth/me/rider`. It requires both licence photos, future licence expiry,
plate number, plate photo, and a ready payout QR with account name, holder,
and payout consent. The case stays pending and dispatch is enabled immediately
for eligible orders. The response includes `approvalCase`, `documentStatus`,
`missingDocuments`, `canApprove`, and `starter`. Missing items return
`409 rider_documents_incomplete` with `missing`. Stale or inapplicable cases
return `409 approval_case_stale` or `409 approval_state_conflict`. A successful
retry returns the existing Starter state.

`starter` exposes `startedAt`, `active`, `jobsUsed`, `jobsLimit` (5),
`jobsRemaining` (null after full approval), `maxOrderTotalMinor` (150000),
and `missing` for the Start riding items. Active refers to the pending Starter
enrollment. Capabilities on the rider identity determine whether their current
documents and remaining slots permit new offers.

- The server selects and rechecks eligible orders. A Starter needs a fully
  prepaid order with total at most ₱1,500 including paid changes and applicable
  delivery adjustments. Cash and payable-at-store orders are excluded. The
  limit applies to the delivery order offered by dispatch.
- Each accepted reservation uses one slot. Client and GRIDGO cancellations
  return slots. Rider cancellations keep their slots used. Declines and
  expirations use no slots. Retries and concurrent acceptance cannot use a slot
  twice. Review-account orders stay within their existing pool.
- On uses 3 and 4, queue one `rider_starter_documents_reminder` push and inbox
  entry per milestone. At five, new offers stop. The rider can finish assigned
  trips. Successful delivery still starts the existing commission-free period.
- Both `POST /dispatch/:id/accept` and the released rider transition route
  require a current reservation. The existing staff manual assignment route
  continues to select fully approved riders. See [dispatch offers](RIDER_MAP_HOME_API.md).

## Submit for full review

`riderVerification` retains `status`, `requiredDocuments`, `consentVersion`,
`consentWording`, and `consent`. Starter enrollment records its own privacy
consent. Full review still requires explicit submission with the current
version, the full document bundle and consent.

```http
POST /me/approval-cases/rider/submit
Idempotency-Key: rider-send-unique-key
Content-Type: application/json

{"expectedVersion":3,"consent":{"accepted":true,"version":1}}
```

The server records the exact wording and its own timestamp. Missing or unchecked
consent returns `400 consent_required`. Exact idempotency retries replay success.
Changed input for the same key returns `409 approval_state_conflict`. The
existing rejected-case reapply endpoint accepts the same consent object.

Released builds can submit the existing five-slot bundle with their vehicle and
plate profile. A Starter's full review also requires the Start riding items.
Existing approved riders remain eligible for dispatch. Approval removes both
Starter limits.

## Operations and Super Admin review

- `GET /users?role=rider` lists rider memberships, with an `approvalCaseId`
  for the review link, `documentStatus`, and `starter` progress. The response's
  `documentStatusCounts` covers the whole visible rider list, including when
  cursor pagination is used. Use `waiting_for_review` for the Waiting count
  and badge. Test Operations continues to see its review accounts only.
- `GET /approval-cases/:caseId` returns the rider's `applicant`, typed
  `riderProfile`, current `riderDocuments`, `riderPayoutAccount`,
  `missingDocuments`, `canApprove`, `documentStatus`, `starter`, and case
  history. An empty evidence list returns `riderDocuments: []`. Use each
  file's opaque ID with the authorized download route for a preview.
- `GET /approval-cases?kind=rider&status=pending&cursor=...` retains the
  released submitted-case queue, including submitted re-upload cases, with
  status now present on each row. Use the rider sign-up list for the Waiting
  total and for riders who have never submitted.
- `POST /approval-cases/:caseId/remind` takes `{"requestId":"unique-id"}`.
  It queues “Please upload your documents in the GRIDGO Rider app.” for a rider
  with outstanding evidence. Exact retries queue no duplicate message and
  return `replayed: true`. A reminder is unavailable if the rider has an
  actionable staff review or no evidence left to upload.
- `POST /approval-cases/:caseId/approve` takes
  `{expectedVersion,requestId,note?}`. The evidence, explicit submission,
  consent and current version are rechecked before approval.
- `POST /approval-cases/:caseId/needs-reupload` takes
  `{expectedVersion,requestId,documents:[{kind,reason}]}`, with one reason
  per requested current document slot, up to 1,000 characters each.
- `POST /approval-cases/:caseId/reject` and `/suspend` take
  `{expectedVersion,requestId,reason}`. Regular Operations can reject a
  submitted rider application. Operations can suspend a pending Starter. Suspension stops Starter
  dispatch and trip actions. Super Admin can restore a Starter to their
  previous pending level. Existing approved-rider and other case-kind staff
  permissions still apply.

| `documentStatus` | Dashboard label |
|---|---|
| `needs_documents` | Needs documents |
| `starter` | Starter rider, X of 5 used |
| `waiting_for_review` | Waiting for review |
| `reupload_requested` | Re-upload requested |
| `approved` | Approved |
| `suspended` | Suspended |
| `rejected` | Rejected |

The newest actionable review state takes precedence over Starter progress, so a
Starter waiting on staff still has progress in `starter`. A rejected case keeps
its reason on the review detail. When new evidence restores a complete bundle
with recorded review consent, it returns to Waiting for review and preserves the
old decision in history. Older rejected cases without review consent use the
existing reapply endpoint.

The existing `approvalCase.status` and `riderVerification.status` remain
compatible with released builds. Case decisions, accepted-job history, audit
and durable inbox/outbox rows commit under the domain transaction lock.
Private file metadata and payout details stay within rider-self and
authorized staff review reads.
