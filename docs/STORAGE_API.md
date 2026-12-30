# GRIDGO Storage API contract

[Shop handover](SHOP_HANDOVER_API.md) adds `finished_product_photo` (supplier,
JPEG/PNG/WebP, 100 MB, production only) and permits the assigned rider to upload
and attach `packing_photo` after a version-2 unpacked inspection. Both follow
private production-photo retention. Legacy packing-photo permissions remain as
below; rider packing/signature references bind to the current inspection.

This is the authoritative contract for all three mobile apps. It covers client artwork, milestone Proofs of Fulfilment (POFs), rider delivery/checklist photos, supplier-service images, the platform payment QR, and private supplier and rider verification documents. Field names, states, status codes, and error codes are stable and case-sensitive.

## Architecture decision

GRIDGO uses the API as the **control plane** and MinIO as the **download data plane**:

1. `POST /files` streams file bytes from the multipart request to a temporary file and retains signature bytes for validation. After validation the API reads the spool into the MinIO SDK. The SDK buffers single PUTs up to 64 MiB and sends larger originals in bounded parts.
2. The API creates a durable `pending_upload` file record **before** `PutObject`. A successful response is sent only after MinIO confirms the put and the record is durably changed to `ready`.
3. `POST /files/:fileId/attach` separately binds a ready file to a domain record. It rechecks lifecycle state, uploader, purpose, detected media type, target ownership/state, metadata integrity, and MinIO object existence and byte size.
4. `GET /files/:fileId/download-url` authorizes the caller from current domain relationships, checks the object, and returns a short-lived presigned GET. MinIO serves the bytes.

Presigned GETs avoid routing large artwork back through the single Node process. Real artwork reaches 50–200 MiB and whole-file buffering exhausts mobile memory, which is why uploads stream to a temporary spool and downloads use presigned GETs. Payment proofs and payout/refund receipts additionally support an authenticated API byte read for browser receipt reading when a LAN storage origin is blocked. Uploads remain proxied because only the API can enforce byte limits and signature inspection before declaring a file ready.

The prior NestJS API's broader shape—upload, presigned URL, inspect, get, delete, and my-uploads—was evaluated. This contract adopts upload, metadata get, presigned GET, and safe delete. The opt-in client library is `GET /me/files` below; it lists only files explicitly saved by the client. Binary inspection remains deferred.

## MinIO origins and physical phones

`MINIO_ENDPOINT` and `MINIO_PUBLIC_URL` are intentionally separate fixed origins:

- `MINIO_ENDPOINT` is used by the API for put/stat/delete, normally `http://127.0.0.1:9000`.
- `MINIO_PUBLIC_URL` is used by the signer. It must be the exact origin the phone will request. A signed URL must never be rewritten afterward; changing its host, port, path, or signed query invalidates SigV4.
- The API never derives the signing origin from an HTTP `Host` header.

Safe desktop default:

```dotenv
MINIO_BIND_ADDRESS=127.0.0.1
MINIO_ENDPOINT=http://127.0.0.1:9000
MINIO_PUBLIC_URL=http://127.0.0.1:9000
```

Physical device on a trusted LAN, using an example API-host address of `192.168.1.10`:

```dotenv
MINIO_BIND_ADDRESS=192.168.1.10
MINIO_ENDPOINT=http://127.0.0.1:9000
MINIO_PUBLIC_URL=http://192.168.1.10:9000
```

Then restart Compose so the exact binding takes effect. This is an explicit LAN-only opt-in and is off by default. Never use `0.0.0.0` or a bare Docker port mapping; the Compose preflight accepts only one explicit IPv4 address and rejects wildcard/IPv6 forms. Docker-published ports bypass host `ufw`; do not expose MinIO on an untrusted LAN or the internet. The console stays on `127.0.0.1` in every mode. The bucket is private, and possession of a signed URL grants read access only until its five-minute expiry.

For the hosted pilot, `MINIO_ENDPOINT` is the single-label MinIO container origin on the private network while `MINIO_PUBLIC_URL` is the Cloudflare-facing public HTTPS origin. Caddy receives plain HTTP from Cloudflare Flexible TLS and exposes only the signed private-bucket path, never the MinIO port or console. Production startup rejects an absent or non-HTTPS public URL. See [`docs/DEPLOYMENT.md`](DEPLOYMENT.md) for the exact topology, backup, and restore procedure.

## Base conventions

- API example base: `http://127.0.0.1:18787`
- Auth header except on public catalogue media: `Authorization: Bearer <Clerk session JWT>`
- Errors: JSON `{ "error": "snake_case", "message": "concrete problem and recovery" }`, with only the documented additive detail fields
- Upload field names: exactly one binary `file`, one text `purpose`, and optional text `saveToMyFiles` (`"true" | "false"`)
- Upload, target-resolution, and attach role labels mean PostgreSQL memberships, not the legacy `users.role`; an identity that adds supplier membership can upload and attach its own supplier evidence and service images.
- The client must not supply a bucket, object key, URL, owner ID, lifecycle state, size, or detected MIME
- IDs are opaque. Clients may persist `fileId`, never an object key or presigned URL.

Obtain Clerk session JWTs from the corresponding signed-in development clients,
then export them for the examples below. The API never issues local tokens:

```bash
API=http://127.0.0.1:18787
CLIENT_TOKEN='<Clerk client session JWT>'
SUPPLIER_TOKEN='<Clerk supplier session JWT>'
RIDER_TOKEN='<Clerk rider session JWT>'
OPS_TOKEN='<Clerk Operations session JWT>'
```

## File metadata and parent references

A public file object has exactly this shape:

```json
{
  "fileId": "file_8c9f61e4b2aa",
  "purpose": "artwork",
  "originalFilename": "opening-banner-final.pdf",
  "declaredContentType": "application/octet-stream",
  "detectedContentType": "application/pdf",
  "size": 48231,
  "ownerId": "user_client",
  "state": "ready",
  "createdAt": "2026-08-09T10:15:30.000Z",
  "readyAt": "2026-08-09T10:15:31.000Z",
  "deleteRequestedAt": null,
  "deletedAt": null,
  "references": [
    { "type": "order", "id": "ord_demo_1", "field": "artworkFileIds" }
  ]
}
```

For `purpose: "verification_document"`, the attached file object additionally contains `verificationDocumentType: "business_permit" | "valid_id" | "id_selfie" | "sample_work"`, and its user reference contains the same value as `documentType`. That field is absent before attachment and for every other purpose.

Owning-client artwork/mockup projections additionally include `savedAt: string | null` (UTC save date). Other roles do not receive that private library choice. Missing legacy values mean unsaved.

The durable internal record additionally has a server-generated `objectKey`. It is never returned as a standalone metadata field. The authorized presigned URL necessarily encodes the bucket and key in its signed path; clients must treat the complete URL as an opaque, expiring capability and never parse those internals. `purpose` is the retention and authorization tag; it is not inferred from a target.

Parents contain IDs only:

| Purpose | Parent reference field |
|---|---|
| `artwork` | `order.artworkFileIds: string[]` |
| `production_photo` | `order.productionPhotoFileIds: string[]`; plain progress only |
| `finished_product_photo` | `order.finishedProductPhotoFileIds: string[]`; submitted snapshots in `order.shopHandover` |
| `packing_photo` | `order.packingPhotoFileIds: string[]`; packed-work evidence only |
| `fulfilment_proof` | `order.fulfilmentProofFileIds: string[]` and the selected `payoutMilestone.pofFileIds` |
| `delivery_photo` | `order.deliveryPhotoFileIds: string[]` |
| `handoff_signature` | `order.handoffSignatureFileIds: string[]`; the one the checklist was signed against is `order.pickupChecklist.handoffSignature.fileId` |
| `service_image` | `supplierService.imageFileIds: string[]` |
| `catalog_item_photo` | listing photo rows on `supplier_catalog_item` (`sortOrder` 0–7, optional `altText`) |
| `supplier_shop_image` | shop media slot `logo` or `cover` |
| `shop_photo` | [preview shop photos](SHOP_SETUP_API.md), bound through PATCH /me/shop-photos only |
| `verification_document` | `supplier.verificationDocumentFileIds: string[]` (private; never part of `PublicUser`) |
| `supplier_payout_qr` | `supplierPayoutAccount.qr.fileId` (private to that shop and Operations; bound through `PATCH /me/payout-account`, never through attach) |
| `refund_qr` | refund destination plate; owning client and ops/super only |
| `refund_evidence` | refund request evidence; owning client and ops/super only |
| `refund_receipt` | client-refund wallet transfer evidence; owning client and ops/super only |
| `promotion_logo` | ops/super | JPEG, PNG, WebP | 5 MiB (`5242880`) |
| `promotion_card_image` | ops/super | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `promotion_image` | ops/super | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `payout_receipt` | `order.payoutReceiptFileIds: string[]` and `payoutMilestone.receiptFileId` (Operations and the assigned shop; bound at `POST /orders/:id/milestones/:code/release`, never through attach) |
| `rider_verification_document` | `riderDocument.fileId: string` (private evidence; prior rows remain after replacement or deletion) |
| `tracker_decision` | `tracker_decisions.attachment_ids` (Super Admin only; bound by `POST /admin/tracker/:repo/:number/decisions`, never through attach) |
| `delivery_chat_image` | `delivery_chat_messages.attachment_file_ids` (the delivery's client and rider only; bound by `POST /orders/:id/delivery-chat/messages`, never through attach) |

Legacy orders may still return `proofFileIds` containing retired supplier-proof files. They remain readable evidence but the `proof` upload purpose and supplier-proof workflow no longer accept writes.

`order.artworkName` remains as a backward-compatibility display string and is populated from `originalFilename` when artwork is attached. It is never file identity, never accepted as a key, and never proves an object exists. No artwork and empty file-ID arrays are valid.

## Purpose policies

`invalid_file_purpose` from upload authorization lists only the purposes available to the caller’s selected GRIDGO memberships in `allowedPurposes`; staff-only promotion purposes are omitted for clients, suppliers and riders.

Validation uses the filename extension, the declared part MIME when it is specific, and file magic bytes. Magic bytes are authoritative; renaming a file is not enough. Empty or `application/octet-stream` declared MIME is accepted for iOS only when extension and magic agree. A conflicting specific MIME is rejected.

| Purpose | Upload role | Allowed detected types | Maximum |
|---|---|---|---|
| `organization_logo` | live partner officer | square JPEG, PNG or WebP, [review required](ORGANIZATION_MEMBERS_API.md#logo-and-partnership) | 5 MiB |
| `artwork` | client | JPEG, PNG, WebP, PDF, DOCX, Photoshop (`image/vnd.adobe.photoshop`, magic `8BPS`) | 100 MB (`99000000` bytes), DOCX 16 MiB (`16777216` bytes) |
| `mockup` | client | JPEG, PNG, WebP, PDF | 20 MiB (`20971520`) |
| `payment_proof` | client | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `production_photo` | supplier | JPEG, PNG, WebP | 100 MB (`99000000` bytes) |
| `finished_product_photo` | supplier | JPEG, PNG, WebP | 100 MB (`99000000` bytes) |
| `packing_photo` | supplier or rider; flow and assignment checked on attach | JPEG, PNG, WebP | 100 MB (`99000000` bytes) |
| `fulfilment_proof` | supplier or rider; assignment checked on attach | JPEG, PNG, WebP, PDF | 100 MB (`99000000` bytes) |
| `delivery_photo` | rider | JPEG, PNG, WebP | 20 MiB (`20971520`) |
| `handoff_signature` | rider | PNG | 2 MiB (`2097152`) |
| `service_image` | supplier | JPEG, PNG, WebP | 20 MiB (`20971520`) |
| `catalog_item_photo` | supplier | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `supplier_shop_image` | supplier | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `shop_photo` | preview storefront owner | JPEG, PNG, WebP | 15 MiB (`15728640`), retained as sanitized WebP only |
| `verification_document` | supplier, including pending | JPEG, PNG, WebP, PDF | 20 MiB (`20971520`) |
| `supplier_payout_qr` | supplier, including pending | JPEG, PNG, WebP | 5 MiB (`5242880`) |
| `rider_payout_qr` | rider, including pending | JPEG, PNG, WebP | 5 MiB (`5242880`) |
| `promotion_logo` | ops/super | JPEG, PNG, WebP | 5 MiB (`5242880`) |
| `promotion_card_image` | ops/super | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `promotion_image` | ops/super | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `payout_receipt` | ops/super | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `refund_qr` | client | JPEG, PNG, WebP | 5 MiB (`5242880`) |
| `refund_evidence` | client/ops/super | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `refund_receipt` | ops/super | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `delivery_chat_image` | client or rider | JPEG, PNG, WebP | 15 MiB (`15728640`) |
| `rider_verification_document` | rider, including pending | JPEG, PNG, WebP, PDF | 20 MiB (`20971520`) |
| `tracker_decision` | super | JPEG, PNG, WebP, PDF | 10 MiB (`10485760`) |

Promotion files bind through staff `POST/PATCH /ops/promotions` using `logo`/`cardImage`/`image` file refs, rather than `/files/:id/attach`. They are readable by clients and staff, and bound media is retained. See [Home promotions](HOME_PROMOTIONS_API.md).

Accepted detected types are `image/jpeg`, `image/png`, `image/webp`, and where shown `application/pdf`. Artwork also accepts Photoshop (`image/vnd.adobe.photoshop`) and DOCX (`application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `.docx`). HEIC/HEIF is deliberately rejected with `415 invalid_file_type` with `reason: "heic_not_supported"`; the app must request JPEG camera output or convert before upload. 3MF and STL are listing chips only until a dedicated model-file sniff exists — they are not stored through `POST /files`.

DOCX is artwork-only. The complete ZIP is checked before storage: at most 16 MiB
compressed, 2,048 entries, 16 MiB expanded per entry and 64 MiB expanded overall,
with at most a 200:1 compression ratio per entry. Stored and deflated entries,
including data descriptors, are supported. CRCs, declared lengths, local and
central headers must agree; duplicate/unsafe paths, overlaps, encrypted, ZIP64,
macro-bearing and unsupported compression containers are refused. A renamed
arbitrary ZIP is not a DOCX: `[Content_Types].xml` must identify the Word main
part and `word/document.xml` must contain Word document/body markup. Malformed
or over-budget packages return `415 invalid_file_type`; DOCX uploads above
16 MiB return `413 file_too_large`. No archive entry is extracted to disk, no
external XML entity or relationship is fetched, and no document is rendered.
This is a bounded package check, not a full Word validator or print preview.

The automatic artwork verdict accepts a structurally valid DOCX even without
page metadata. `detected` uses `kind: "document"`, `pageCount` from a positive
safe-integer `docProps/app.xml` `<Pages>` value, or `null` when absent/unusable.
Dimensions come from the first section's declared `<w:pgSz>` page size, and
`pageEnvelope` covers every section ([print layout](PRINT_LAYOUT_API.md#file-page-size));
both stay `null` when no section declares one. Word's cached page count is advisory and can depend on
fonts/layout; Operations still checks print readiness. See [document page
selection](ORDER_MATCH_API.md#document-page-selection) for manual DOCX counts.

Artwork `detected` also reports `colorMode` (`rgb | cmyk | grayscale | mixed`
or `null`), and WebP/PSD uploads report their pixel size. Resolution and colour
are warnings judged at the ordered size, never upload or checkout blocks; see
[ARTWORK_GUIDANCE_API.md](ARTWORK_GUIDANCE_API.md). Artwork `detected.colors`
lists the colours the file uses (PDF spot and process colours, PNG dominant
pixel colours, otherwise `status: "unknown"`); see
[EXACT_COLOURS_API.md](EXACT_COLOURS_API.md#colours-read-from-the-file).

Client file pickers must offer `.docx` and its MIME above (or use the governed
registry's uploadable types); clients must permit entering `measurement.pages`
when a DOCX's detected count is null. This API change does not update any app.


The upload request timeout defaults to 15 minutes. Clients may show transfer progress. Wait for a successful response containing `file.fileId` before using the file. That response confirms both MinIO storage and `ready` metadata.

## POST /files — streamed upload

Auth: `client` for `artwork`; `supplier` for `service_image`, `catalog_item_photo`, `supplier_shop_image`, `verification_document`, supplier `production_photo`, `finished_product_photo`, supplier `packing_photo`, and supplier `fulfilment_proof`; rider for version-2 `packing_photo`, `delivery_photo`, `handoff_signature`, `rider_verification_document`, and rider `fulfilment_proof`. Assignment and domain state are rechecked when a file is attached. Pending applicants may upload their own role-specific evidence; no other identity may upload it on their behalf.

Request: `multipart/form-data` with exactly:

| Field | Type | Required | Value |
|---|---|---|---|
| `purpose` | text | yes | one purpose enum |
| `file` | file | yes | one file with a filename; part MIME may be empty/generic on iOS |
| `saveToMyFiles` | text | no | `"true"` saves artwork/mockup to My files; `"false"` or omitted keeps the normal retention rule |

React Native / Expo:

```ts
const form = new FormData();
form.append("purpose", "artwork");
form.append("file", {
  uri: pickedAsset.uri,
  name: pickedAsset.name ?? "artwork.jpg",
  type: pickedAsset.mimeType ?? "application/octet-stream",
} as any);

const response = await fetch(`${apiUrl}/files`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}` },
  body: form,
});
```

Do not manually set the request `Content-Type`; React Native supplies the multipart boundary. The native fetch body streams from the file URI. Do not read the URI into base64 or a JavaScript buffer.

Put `purpose` before `file` when the uploader controls part order. That lets the
API enforce the purpose and DOCX limits while receiving the file. Native
uploaders that put the file first still work. A declared multipart request over
100,000,000 bytes gets `413 file_too_large` before the API reads its body,
including when the request uses `Expect: 100-continue`. The 99,000,000-byte
file cap leaves 1,000,000 bytes for multipart framing within that request limit.
Once the API has the purpose and file headers, a smaller file limit allows up
to 1 MiB beyond that limit for framing. The API also counts actual file bytes,
including when the request has no declared length. Compare against `maxBytes`
for exact validation and display the server's “100 MB” limit for these uploads.
If a client is already sending, the API sends the refusal and briefly discards
incoming bytes without spooling them, so an immediate socket close does not
hide the response.

Success: `201 { "file": File }`; returned `file.state` is always `ready`, `references` is initially `[]`, and `objectKey` is absent.

An optional `Idempotency-Key` header accepts 1–200 letters, digits, dots, underscores, colons, or hyphens. Generate one key per upload and reuse it after a lost response, with the same file bytes, filename, MIME type, purpose, and saved-files choice. A matching ready upload returns `200 { "file": File }` with its original ID. Keys are scoped to the authorized uploader, file owner, and purpose. Reusing a key with changed upload details returns `409 idempotency_key_conflict`. While the original attempt is pending, the API returns `409 upload_in_progress` with `Retry-After: 1`. A compensated attempt that never became ready may be retried with its key. A file removed after it became ready returns `409 idempotency_file_unavailable`; start a new upload with a new key.

Upload `Server-Timing` adds `receive`, `check`, `meta`, `store`, and `total` in milliseconds. The metadata phase combines both transactions, including lock waits. The request log records the phases with an opaque request ID.

For an opted-in upload, quota is reserved in the same transaction that creates `pending_upload`, before MinIO receives bytes. Concurrent uploads/saves cannot overspend it. A failed upload's durable pending row counts until compensation or normal unused-upload cleanup tombstones it; opt-in retention protects only ready files, not abandoned uploads. Saving payment, invoice, verification, delivery or any other evidence is refused with `400 saved_file_purpose_not_allowed`. Invalid save-flag text is `400 invalid_saved_file_choice`.

Curl for each purpose:

```bash
ARTWORK_FILE_ID=$(curl -fsS -X POST "$API/files" -H "Authorization: Bearer $CLIENT_TOKEN" \
  -F 'purpose=artwork' -F 'file=@./artwork.pdf;type=application/octet-stream' | tee /tmp/artwork-upload.json | jq -r .file.fileId)

POF_FILE_ID=$(curl -fsS -X POST "$API/files" -H "Authorization: Bearer $SUPPLIER_TOKEN" \
  -F 'purpose=fulfilment_proof' -F 'file=@./start-pof.png;type=image/png' | tee /tmp/pof-upload.json | jq -r .file.fileId)

DELIVERY_FILE_ID=$(curl -fsS -X POST "$API/files" -H "Authorization: Bearer $RIDER_TOKEN" \
  -F 'purpose=delivery_photo' -F 'file=@./handoff.jpg;type=image/jpeg' | tee /tmp/delivery-upload.json | jq -r .file.fileId)

SERVICE_FILE_ID=$(curl -fsS -X POST "$API/files" -H "Authorization: Bearer $SUPPLIER_TOKEN" \
  -F 'purpose=service_image' -F 'file=@./press.webp;type=image/webp' | tee /tmp/service-upload.json | jq -r .file.fileId)

VERIFICATION_FILE_ID=$(curl -fsS -X POST "$API/files" -H "Authorization: Bearer $SUPPLIER_TOKEN" \
  -F 'purpose=verification_document' -F 'file=@./business-permit.pdf;type=application/pdf' | tee /tmp/verification-upload.json | jq -r .file.fileId)

RIDER_LICENSE_FILE_ID=$(curl -fsS -X POST "$API/files" -H "Authorization: Bearer $RIDER_TOKEN" \
  -F 'purpose=rider_verification_document' -F 'file=@./drivers-license.jpg;type=image/jpeg' | tee /tmp/rider-license-upload.json | jq -r .file.fileId)

PAYMENT_QR_FILE_ID=$(curl -fsS -X POST "$API/files" -H "Authorization: Bearer $OPS_TOKEN" \
  -F 'purpose=payment_qr' -F 'file=@./gcash-qr.jpg;type=image/jpeg' | tee /tmp/payment-qr-upload.json | jq -r .file.fileId)
```

`payment_qr` is Operations / Super Admin only (JPEG/PNG/WebP, 5 MiB). It is not attachable to an order. Activate it with `POST /settings/payment-qr`; checkout reads the public `GET /public/payment-qr` path advertised as `settings.paymentQr.imageUrl`.

`payout_receipt` is the wallet screenshot Operations keeps after paying a shop (JPEG/PNG/WebP, 15 MiB). It is not attachable: upload it, then release the share with `receiptFileId` (and an optional `reference`) on `POST /orders/:id/milestones/:code/release`. Binding writes an `order` reference with field `payoutReceiptFileIds`, so the file reads as `file_in_use`; Operations and the assigned shop may read it, a client never can.

`tracker_decision` is evidence a Super Admin attaches to a tracker decision (JPEG/PNG/WebP/PDF, 10 MiB, at most 6 per decision). It is not attachable: upload it, then send its `fileId` in `attachmentIds` to `POST /admin/tracker/:repo/:number/decisions` ([Tracker API](TRACKER_API.md)). Binding writes a `tracker_decision` reference so the file reads as `file_in_use`. Only Super Admin may upload, read, sign or delete it; Operations gets `403`.

`supplier_payout_qr` is the shop's own receiving plate (JPEG/PNG/WebP, 5 MiB), the one Operations scans to release a payout. It is not attachable either: upload it, then send its `fileId` as `qrFileId` to `PATCH /me/payout-account` (see `docs/OPERATIONAL_MODEL_V2_API.md`, "Supplier payout account"). Binding writes a `supplier_payout_account` reference; replacement/removal unlinks the old plate. The old picture then follows unused-file cleanup, including its default-off deletion flag, just like a replaced platform QR. Only the owning shop and Operations / Super Admin may read the bytes through `GET /files/:id/download-url`.

## My files — opt-in client artwork library

These routes require the **selected `client` database membership** and the normal account-standing gates. Suspended/removed accounts cannot list or change their library. Operations, Super Admin, shops, riders and hub staff cannot use these library routes, even for files they can read through an existing order. No owner/user ID is accepted in a request. Another client's file is `404 file_not_found`. Existing order-based artwork permissions remain unchanged; saving does not grant new readers or expose other saved files.

### GET /me/files?offset=0

Lists only the caller's **ready, saved** artwork and mockup files, most recently saved first, with file ID as tie-breaker. Pages contain at most 50 entries. `offset` must be a nonnegative safe integer (`400 invalid_offset`). Responses are `Cache-Control: private, no-store, max-age=0`:

```json
{
  "files": [{
    "fileId": "file_8c9f61e4b2aa",
    "purpose": "artwork",
    "originalFilename": "opening-banner.png",
    "size": 48231,
    "detectedContentType": "image/png",
    "savedAt": "2026-10-29T10:15:31.000Z",
    "preview": { "status": "ready", "downloadUrlPath": "/files/file_8c9f61e4b2aa/preview-url", "retryPath": "/files/file_8c9f61e4b2aa/preview" },
    "previewUrl": "<short-lived signed image URL>",
    "downloadUrl": "<short-lived signed original URL>",
    "expiresAt": "2026-10-29T10:20:31.000Z"
  }],
  "usage": { "usedBytes": 48231, "limitBytes": 500000000 },
  "nextOffset": null
}
```

`previewUrl` is the signed original for JPEG/PNG/WebP, or an existing ready PDF thumbnail; it is `null` when a thumbnail is not available. Artwork PDF preview generation/retry continues through the existing `preview` paths. Mockup PDFs have `preview: null` and can be opened using `downloadUrl`. DOCX/PSD retain the existing unsupported-thumbnail behavior; the original can still be downloaded. Do not persist signed URLs. A storage failure leaves the entry visible with `unavailable: true`, an `error` (`minio_unavailable`, `storage_object_missing`, or `storage_object_mismatch`), and nullable URLs; retry/refetch later. No references, other clients' file details or standalone private object keys appear in the list.

### PATCH /me/files/:fileId

Body: `{ "saved": true }` or `{ "saved": false }`. The caller must own a ready `artwork` or `mockup` file. Returns `200 { file: File, usage: { usedBytes, limitBytes } }`. Saving twice preserves the original `savedAt` and does not consume extra quota; unmarking twice is also idempotent. An actual change writes `file.saved` / `file.unsaved` audit evidence in the same mutation transaction. Unmarking releases library quota immediately and resumes the **original** unsaved deadline, without resetting the completion/upload clock or deleting the object immediately. A file already past that deadline becomes eligible on the next enabled retention pass. Non-boolean `saved` is `400 invalid_saved_file_choice`; a non-artwork purpose is `400 saved_file_purpose_not_allowed`; a pending/deleted/deleting file is `409 file_not_ready`.

### DELETE /me/files/:fileId

Deletes an own saved artwork/mockup (also available through `DELETE /files/:fileId`). An unattached saved upload can be deleted. Every related order must already be `completed` or `payout_released`, and no draft cart, open Express group or live category request may still use it (`409 file_in_use`). An open case or unresolved relationship returns `409 file_retention_hold`; a refusal leaves the file saved. This deletes the original and any cached thumbnail, not merely the library choice. Use PATCH to unmark instead.

Successful deletion returns `200 { file: File, usage: { usedBytes, limitBytes } }` and frees space when its state is `deleted`. It uses the same durable intent, audit and locked storage deletion as ordinary early deletion. A later case can defer a pending deletion, and storage errors leave a retryable intent. Bytes still pending deletion count toward quota. Repeat deletion is safe. Super Admin early-deletion requests cannot erase saved artwork; only the owning client's explicit deletion or account closure can end the saved retention choice.

### Reuse without re-upload

Use a saved artwork `fileId` directly in the existing `POST /me/carts/:id/lines` or `PATCH /me/carts/:id/lines/:lineId`, either as `artworkFileId` or in `artworkAttachments: [{ "kind": "file", "fileId": "..." }]`. Reuse a saved mockup with the existing `PUT /me/carts/:id/lines/:lineId/mockup` body `{ "fileId": "..." }`. The normal ownership, ready-state, accepted-format, artwork-check and checkout rules still apply. Checkout adds the new order/line references to the same private original; it creates no byte copy or extra saved quota charge. The file remains saved across orders, and deletion checks every related order and case. Direct order attachment through `/files/:fileId/attach` retains its existing ownership checks too.

### Per-client limit and account closure

Artwork queued for account-closure deletion cannot acquire new cart or order references (`409 file_not_ready`). Existing open-order readers retain access while work/case holds defer cleanup; upload a new copy for a new request after restoration.

`settings.savedFilesLimitBytes` defaults to **500 MB (`500000000` bytes)**, including for settings created before this field existed. Super Admin changes it through the existing `PATCH /settings` with `{ expectedVersion, reason, savedFilesLimitBytes }`; stale versions return `409 settings_version_conflict`. It must be a nonnegative safe integer (`400 invalid_saved_files_limit`). Zero prevents new nonempty saves. Reducing it below current usage preserves existing saved files and blocks further saves until enough space is freed. There is no effect on ordinary unsaved uploads or evidence retention.

Usage sums the sizes of the caller's saved artwork/mockup files in `pending_upload`, `ready` or `delete_pending`. Saving past the limit returns:

```json
{
  "error": "saved_files_limit_reached",
  "message": "My files storage is full. Delete saved files or turn off Save to My files, then try again.",
  "limitBytes": 500000000,
  "usedBytes": 490000000,
  "fileSizeBytes": 20000000
}
```

This is `409` and leaves the save/upload uncommitted. Deleting files or unmarking them frees library capacity. Every save and upload reservation shares the domain transaction/advisory lock.

Account suspension preserves saved choices. Account removal (`PATCH /users/:id/account`, `status: "removed"`) and completion of a verified in-app account-deletion request end them, append `file.saved_account_closed` audit entries and persist deletion requests. The worker removes those bytes after commit, independently of the automatic-retention flag, and retries at startup/daily reconciliation. Open orders, unresolved relationships and open cases defer deletion; completed/payout-released/cancelled orders qualify once their holds clear. Old draft carts cannot prolong saved retention after account closure. Pending uploads finish/compensate before cleanup can delete them. Restoring a removed account does not restore its prior save choices. Public web deletion intake/completion never maps a library by an unverified email: Operations must verify ownership and remove the mapped account through its existing process. Merely filing a deletion request does not remove files. Payment, invoice, delivery and verification evidence retain their existing rules.

## POST /files/:fileId/attach — bind to a domain record

Auth: the caller must be the file owner **and** the relevant parent owner/assignee. Attaching `fulfilment_proof` or `delivery_photo` also requires current approval for the required supplier/rider membership. Verification-document intake remains available to its unapproved owner. The body is JSON and contains exactly the fields selected by the stored purpose:

| Purpose | Body | Required state/ownership |
|---|---|---|
| `artwork` | `{ "orderId": "..." }` | caller is `order.clientId`; any current order state |
| `production_photo` | `{ "orderId": "..." }` | assigned approved supplier, while order is `production` or `supplier_self_qc`; otherwise `409 production_photo_upload_not_allowed` |
| `finished_product_photo` | `{ "orderId": "..." }` | assigned approved supplier, version-2 handover in `production`; otherwise `409 finished_product_photo_upload_not_allowed` |
| `packing_photo` | `{ "orderId": "..." }` | legacy: assigned approved supplier in `production` or `supplier_self_qc`; version 2: assigned approved rider in `rider_assigned` after successful inspection, with no hold/escalation. Reference binds to the inspection ID; see [Shop handover](SHOP_HANDOVER_API.md) |
| `fulfilment_proof` | `{ "orderId": "...", "milestoneCode": "production_started" }` | a stage of the order's own payout plan that takes a file: assigned supplier for `production_started` (plan 2) or `printing`/`packaging_qc` (legacy plan 1); assigned rider for `delivered`. `issue_window` and `retention` take no direct upload |
| `delivery_photo` | `{ "orderId": "..." }` | caller is assigned `order.riderId`; state `rider_assigned`, `picked_up`, `out_for_delivery`, `delivered`, or `issue_window_open` |
| `handoff_signature` | `{ "orderId": "..." }` | caller is assigned `order.riderId`; state `rider_assigned` only, else `409 handoff_signature_upload_not_allowed`. Version 2 additionally requires the rider packed photo and binds to the current inspection. Named by `signature.fileId` on legacy `/pickup-checklist` or version-2 `/pickup-confirm` |
| `service_image` | `{ "supplierServiceId": "..." }` | caller is `supplierService.supplierId` |
| `verification_document` | `{ "documentType": "business_permit" }` or `{ "documentType": "sample_work", "replaceFileId": "..." }` | caller is a supplier; target is always derived from the token and cannot be supplied |
| `rider_verification_document` | `{ "riderDocumentType": "drivers_license", "expiresOn": "2028-06-30" }` | caller is the rider owner; license front requires future expiry; see [all required rider slots](RIDER_ONBOARDING_API.md) for back, OR/CR, motorcycle description and resume |

Immediately before commit the API revalidates: `state === "ready"`, caller equals `ownerId`, the file has no existing reference, purpose matches the target family, detected MIME is still allowed for that purpose, object key is nonempty, size is positive, domain ownership/state still permits attach, and MinIO `stat` finds the object with the recorded size. A `fileId` attaches once. A file cannot be rebound even if another user knows its ID.

Success: `200 { "file": File, "order": Order }` for order purposes, `200 { "file": File, "supplierService": SupplierService }` for a service image, or `200 { "file": File, "user": PublicUser, "verificationDocuments": File[] }` for a verification document. The returned parent projection already includes the attachment. A POF attach changes the selected milestone from `pending_pof` to `pof_attached`; on a legacy plan-1 order a delivered POF is also linked to `retention`. A stage takes any number of POF files, one upload per attach, before or after it is released (a released stage stays `released`; refund work holds still apply), up to 50 distinct pictures per stage. A file whose picture the stage already lists (the same bytes; between two files both stored before uploads were hashed, the same uploader, file name, size and type) still attaches with `200` and becomes the order's file, but the stage's `pofFileIds` keeps listing the picture once and the repeat never counts toward the limit. See [payout proofs](OPERATIONAL_MODEL_V2_API.md#payout-proofs).

A rider-document attach returns `{file,riderDocument,approvalCase}`. Attaching `drivers_license` replaces the prior current licence without deleting it but remains evidence-only; the explicit rider submit endpoint rechecks readiness and sets `submittedAt`. All five required slots and consent are enforced at submit; each replacement changes only its own slot. `selfie` remains optional legacy evidence. See [Rider onboarding](RIDER_ONBOARDING_API.md).

Verification-document attachment rules:

- `documentType` is required and must be exactly `business_permit`, `valid_id`, `id_selfie`, or `sample_work`.
- The API derives the supplier account from the bearer token. `userId`, `supplierId`, and all other target fields are rejected with `400 unexpected_target_field`; a supplier cannot target another account.
- Attaching `business_permit`, `valid_id`, or `id_selfie` automatically replaces every prior attachment in that singleton slot. Replaced files remain private and follow the verification retention policy below; only Super Admin may delete them early with a reason.
- `sample_work` without `replaceFileId` appends another photo/document. To replace one sample, send its currently attached `fileId` as `replaceFileId` with `documentType: "sample_work"`.
- `replaceFileId` may also select the current permit or ID explicitly. It must be attached to the caller in the same type slot or the API returns `409 verification_document_replacement_mismatch`.

Curl for all six targets:

```bash
curl -fsS -X POST "$API/files/$ARTWORK_FILE_ID/attach" -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H 'Content-Type: application/json' --data '{"orderId":"ord_demo_1"}' | jq

curl -fsS -X POST "$API/files/$POF_FILE_ID/attach" -H "Authorization: Bearer $SUPPLIER_TOKEN" \
  -H 'Content-Type: application/json' --data '{"orderId":"ord_production","milestoneCode":"production_started"}' | jq

curl -fsS -X POST "$API/files/$DELIVERY_FILE_ID/attach" -H "Authorization: Bearer $RIDER_TOKEN" \
  -H 'Content-Type: application/json' --data '{"orderId":"ord_active_delivery"}' | jq

curl -fsS -X POST "$API/files/$SERVICE_FILE_ID/attach" -H "Authorization: Bearer $SUPPLIER_TOKEN" \
  -H 'Content-Type: application/json' --data '{"supplierServiceId":"svc_demo_print"}' | jq

curl -fsS -X POST "$API/files/$VERIFICATION_FILE_ID/attach" -H "Authorization: Bearer $SUPPLIER_TOKEN" \
  -H 'Content-Type: application/json' --data '{"documentType":"business_permit"}' | jq

curl -fsS -X POST "$API/files/$RIDER_LICENSE_FILE_ID/attach" -H "Authorization: Bearer $RIDER_TOKEN" \
  -H 'Content-Type: application/json' --data '{"riderDocumentType":"drivers_license","expiresOn":"2028-06-30"}' | jq
```

## GET /files/:fileId — metadata

Private [preview product](PREVIEW_PRODUCTS_API.md) photos and Ask artwork
require the corresponding tester and review-data audience for staff reads,
downloads and previews. The shop needs a current, active owner enrolled in
its audience. Private shop photo reads by a supplier require that owner's
own sign-in. Clients keep access to their own artwork. A file
shared with an ordinary listing, ordinary brief or placed order keeps that
record's separate access rules. File metadata omits private product
references and any Ask references outside the reader's audience. The same
filter applies to save, unsave and deletion responses, including repeat
requests. The stored references are unchanged.

Auth for ordinary purposes: `ops_admin`, `super_admin`, file owner, or a user related to any current reference: the referenced order's client/assigned supplier/assigned rider, the referenced service's owner supplier, or any authenticated user when the referenced service is `live`. Unattached ordinary files are visible only to owner and ops/super. A `handoff_signature` is additionally never readable by the order's client — it is a person's handwriting, and the client has no part in the counter handoff. When acting as supplier/rider, an order-referenced file additionally requires current approval, even for its uploader. Explicit [actor role selection](OPERATIONAL_MODEL_V2_API.md#selecting-an-actor-role) applies to file authorization and returned parent projections throughout upload/attach transactions.

`packing_photo` metadata and signed reads on legacy handovers remain supplier/client/staff-only. Version-2 handovers additionally allow the currently assigned approved rider; unrelated riders cannot read them. Unattached uploads are owner-only apart from staff access. Both packing and finished-product photos use the existing one-year order-photo retention policy and open-case holds. See [Shop handover](SHOP_HANDOVER_API.md) for inspection-bound evidence.

`support_chat_image` reads use the conversation boundary (`canViewThread` in `src/support-chat.js`). Photos in a private staff-pair thread are available only to its participants, including against unrelated Operations/Super Admin callers. Photos in a party support thread remain available to that party and the shared staff inbox. Unsent uploads are owner-only. This applies to metadata and signed download URLs.

`delivery_chat_image` reads follow the delivery conversation (`canReadDeliveryChatPhoto` in `src/delivery-chat.js`): the order's client and the rider the photo was sent with, while that rider still has the job and the conversation is open or read-only. Operations, Super Admin, a reassigned rider and, after the conversation closes, the sender too are refused. When the lifecycle sweep deletes the conversation it removes the references, sets the photos `delete_pending` (`deletionSource: "early"`, `deletionReason: "delivery_chat_closed"`) and deletes their objects; the file retention pass retries any that storage refused. Unsent uploads are owner-only and expire as unused files.

Artwork and mockup reads for suppliers/riders follow the reader's assigned job lines, including `line:<lineId>:artwork|mockup` references. A line reference must resolve to that order's line, the requested file, and a job assigned to the reader; a primary order assignment, uploader ownership, or additional order-wide reference cannot bypass that check. For multi-attachment lines, the reference matches any uploaded file in `artworkAttachments`, including secondary uploads; it is not limited to `artworkFileId`. Files shared by multiple lines are readable through any assigned line. The same scope filters `artworkFileIds`, `mockupFileIds`, `productionItems[].artworkAttachments` (including their signed download URLs), and the artwork filename in order responses. The ordered attachment payload, limit, and proof/mockup source are documented in [Order matching](ORDER_MATCH_API.md#multiple-artwork-attachments). The owning client and Operations/Super Admin retain full access.

Operations supplier reassignment transfers the former supplier's jobs in the same transaction as the order assignment. Line snapshots and file references stay unchanged: the replacement can read those jobs' artwork, mockups, and design links, and the former supplier can no longer request their metadata or new download URLs. Other jobs retain their existing scope. Previously issued signed URLs remain usable until their normal expiry (five minutes by default, at most fifteen minutes); reassignment does not revoke those URLs.

For older order-level references, the API uses the line snapshots when available. Unattributed artwork/mockups retain legacy access on a single-shop order. On multi-shop orders they are omitted from supplier/rider lists and return `403 forbidden` for metadata and signed URLs; client/staff access remains available. Riders assigned multiple jobs can read all of those jobs' attributed files, preserving combined-delivery access without granting access to unassigned jobs. Current order-read authorization still selects one active rider; this file rule does not broaden order access.

Auth for `verification_document` is intentionally stricter and never inherits order/service visibility: only the supplier owner, `ops_admin`, or `super_admin` may read metadata or request a download URL. Another supplier, client, and rider always receive `403 forbidden`, even if a malformed legacy reference points at one of their orders/services. Supplier document lists use `GET /users/:id/verification-documents` as specified in `docs/OPERATIONAL_MODEL_V2_API.md`.

`rider_payout_qr` is bound through [the rider payout account](RIDER_ONBOARDING_API.md#private-rider-payout-qr). Only the rider owner and Operations/Super Admin can read it.

`rider_verification_document` is likewise private to its rider owner and Operations/Super Admin. It never inherits order or service visibility.

Success: `200 { "file": File }`.

```bash
curl -fsS "$API/files/$ARTWORK_FILE_ID" -H "Authorization: Bearer $CLIENT_TOKEN" | jq
```

## GET /files/:fileId/download-url — authorized read-back

Auth: same as metadata get. The file must be `ready`; MinIO must contain an object with the recorded byte size.

Success:

```json
{
  "fileId": "file_8c9f61e4b2aa",
  "url": "http://192.168.1.10:9000/gridgo-uploads/artwork/2026/08/09/file_8c9f61e4b2aa.pdf?X-Amz-Algorithm=...",
  "expiresAt": "2026-08-09T10:25:00.000Z",
  "expiresInSeconds": 300
}
```

The URL is an opaque, short-lived capability. Do not persist it, log it, rewrite it, or treat it as file identity. Request a new one when it expires.

```bash
DOWNLOAD_URL=$(curl -fsS "$API/files/$ARTWORK_FILE_ID/download-url" \
  -H "Authorization: Bearer $CLIENT_TOKEN" | jq -r .url)
curl -f "$DOWNLOAD_URL" --output ./artwork-readback.pdf
cmp ./artwork.pdf ./artwork-readback.pdf
```

## GET /files/:fileId/content — private payment image bytes

Auth: exactly the same `authorizeFileRead` gate as `download-url`, including current role selection and approval. Supported purposes are `payment_proof`, `payout_receipt`, and `refund_receipt` only (each at most 15 MiB). Operations and Super Admin may read these; other readers retain the existing purpose-specific rules: payment proof owner, approved assigned supplier for a payout receipt, and the refund's owning client for a bound refund receipt. No new reader is granted access.

Success: `200` with streamed MinIO bytes, `Content-Type` from the detected upload type, `Content-Length` from validated metadata, `Cache-Control: private, no-store, max-age=0`, and `X-Content-Type-Options: nosniff`. The object must exist and match the recorded size, as for `download-url`. Authorization failures and storage failures use the existing JSON error contract. A readable file of another purpose returns `400 file_content_not_supported`; non-ready or unknown files return `404 file_not_found`.

Dashboard integration: fetch this API path with `Authorization: Bearer <Clerk session JWT>` and the same `X-GRIDGO-Role` header used for other file reads, read the response as a blob, and pass a local object URL/data URL to the receipt reader. Revoke object URLs when finished. Do not use this authenticated path directly as an `<img src>` without fetching the bytes first. This avoids a browser request to the LAN storage origin; the API uses its internal MinIO connection. Large artwork and all other file purposes continue using `download-url`.

## DELETE /files/:fileId — file deletion

Auth: **Super Admin only**, or the owning client deleting their own `artwork` / `mockup` after every related order is `completed` or `payout_released`. Client artwork still used by a draft cart cannot be deleted. The owner may also delete an unattached **saved** file; unattached unsaved uploads follow scheduled cleanup. Super Admin cannot delete saved artwork (`409 file_retention_hold`). Operations, suppliers and riders cannot delete files early, including their own verification evidence.

Super Admin sends a JSON body `{ "reason": "Written reason for deletion" }`. A nonblank reason of at most 2,000 characters is required (`400 reason_required` / `reason_too_long`). Client deletion needs no body. Both actions append a durable `file.early_delete` audit entry with actor, file ID, purpose, timestamp, and the Super Admin's trimmed reason. Authorization follows the selected database membership, never token role claims.

**No role may bypass an open issue, claim, refund, dispute or pickup escalation.** The response is `409 file_retention_hold`; unresolved order/case references fail closed. This protection is rechecked under the domain mutation lock immediately before deleting storage bytes, including retries. For verification evidence, open cases on the owner's related orders also hold deletion.

The API commits `delete_pending` and its audit entry before deleting MinIO, then commits `deleted`. If storage fails, the durable pending intent remains for boot/daily retry. The domain lock covers the final check and MinIO delete so a case cannot open between them. References and domain snapshots remain for historical integrity; tombstones have no object key. When rider evidence is deleted, backing `rider_documents` become non-current and a pending application losing a required current document reverts to unsubmitted intake.

Success: `200 { "file": File }` with `state: "deleted"` and `deletedAt`. A case opened after the initial intent can defer deletion: the response retains `state: "delete_pending"` and retries wait until the hold clears. Existing signed URLs may remain usable until bytes are deleted.

```bash
curl -fsS -X DELETE "$API/files/$FILE_ID" -H "Authorization: Bearer $SUPER_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' --data '{"reason":"Duplicate upload confirmed during review"}'
```

## Small photo copies

Listing photos (`catalog_item_photo`) and shop images (`supplier_shop_image`:
logo and cover) carry two small WebP copies next to the original object, made
by `src/photo-variants.js` with `sharp` (EXIF auto-oriented and stripped,
`fit: "inside"`, never enlarged, 120 MP input pixel cap, 15 s render timeout):

| Copy | Longest edge | WebP quality | Object key | Client cache key |
| --- | --- | --- | --- | --- |
| `thumb` | 400 px | 78 | `<objectKey>.thumb-v1.webp` | `<fileId>:thumb-v1` |
| `medium` | 1200 px | 82 | `<objectKey>.medium-v1.webp` | `<fileId>:medium-v1` |

The descriptor lives in `files.data.photoVariants` (no migration). Object keys
stay private. Clients receive photo links and cache keys.

- **On upload.** `POST /files` makes both copies for every JPEG, PNG or WebP
  upload of those two purposes, whatever the `shopProfile` switch says. At most
  two renders run at once per API process. A failed render never fails the
  upload: the file becomes `ready` without copies and the backfill retries it.
  The upload response is unchanged.
- **Cleanup.** Failed-upload compensation and file retention delete both copy
  keys with the original.

### Photo fields on catalogue reads

Every response that runs through the shared catalogue photo decorator
(`decorateCatalogPhotoUrls`, `src/catalog-photo-urls.js`) adds these fields to
each linked photo, next to the existing `fileId`, `url`, `downloadUrl` and
`downloadUrlExpiresAt`:

| Field | Meaning |
| --- | --- |
| `thumbUrl` | Link to the 400 px copy. Use it for tiles, cards, thumbnails and logos. |
| `thumbCacheKey` | Stable key for the bytes behind `thumbUrl`. |
| `mediumUrl` | Link to the 1200 px copy. Use it for the listing gallery and full-width photos. |
| `mediumCacheKey` | Stable key for the bytes behind `mediumUrl`. |
| `hasSmallCopy` | `true` when the copies exist. |

`downloadUrl` stays the original, for full-screen zoom. By default all three links are
signed together and expire at `downloadUrlExpiresAt`. For revalidated public
photos the same field is a five-minute refresh hint.

Until a photo has copies (not backfilled yet, or permanently skipped for its
pixel count), `thumbUrl` and `mediumUrl` are the original's link and both cache
keys are the bare `fileId`, the key clients already use for the original. A
cache key therefore always names exactly the bytes its link returns, and it
never changes while those bytes stay the same: a file id names one object that
is never rewritten, and a new copy recipe bumps the `-v1` suffix. GRIDGO stock
photos (no stored file) get the same links with `hasSmallCopy: false` and
`null` cache keys. A signing failure leaves the photo stub without any link.

The decorator covers category walls and shop boards (`GET /catalog/shops`,
`GET /catalog/shops/:id`), catalogue listing and item reads, match
(`listings`, `otherListings`), carts and quotes (`cart.lines[].listing`), Home
Featured prints, Express printer cards (`shop.logo`, `shops[].logo`) and the
client order `logo`. `GET /shops/:supplierId/profile` links its work photos and
logo with the same fields (`docs/SHOP_PROFILE_API.md`). Order progress and
packing photos are order evidence, not listing photos, and get no copies.

### Revalidated public catalogue photos

Set `GRIDGO_CATALOG_MEDIA_ORIGIN` to the phone-visible API origin to enable
stable image links. Leaving it unset keeps the signed URLs and disables the
new byte route. The existing `GET /catalog/media/:fileId` always returns
metadata. Private listing editors and file download routes keep signing.

The public route accepts GET and HEAD at `/catalog/media/:fileId/:name`.
The name is `original.jpeg`, `original.png` or `original.webp` according to the
detected type, or the current copy recipe (`thumb-v1.webp`, `medium-v1.webp`).
Shop boards also include the photo fields on public `media[]` logos and covers.
Only a ready, current photo on an anonymously visible approved listing or a
visible shop's logo or cover qualifies. The approved snapshot stays public
during draft review. Replacing a photo issues a new file ID and URL. Reads
without sufficient publication facts retain their existing signed links.

Every request checks the anonymous catalogue in a fresh database snapshot,
including conditional requests. A matching `If-None-Match` returns `304`
without reading MinIO. A successful GET streams the requested image. Both
responses carry `Cache-Control: public, no-cache, max-age=0, must-revalidate`.
Caches can store the bytes and must validate before reuse. Revoked, unknown
and ineligible URLs return `404 catalog_media_not_found` with
`private, no-store, max-age=0`. Existing signed URLs remain valid until
their original expiry. Copies already downloaded by a device cannot be recalled.

### Backfill

`npm run backfill:photo-variants` makes copies for ready rows of both purposes
that lack them. It is safe on production:

- **Dry run by default.** `--dry-run` reads PostgreSQL only and prints JSON
  counts, including `eligible` and `eligibleBytes`. `--execute` writes.
- **Batched.** It reads `files` in keyset pages (`--batch-size N`, default
  100, oldest first), so memory stays flat whatever the photo count. Each page
  prints a progress line on stderr.
- **Resumable.** Each photo commits on its own. Stopping the command (or
  `--limit N`, which stops after N eligible rows) loses nothing; the next run
  skips rows that already have copies and continues. Re-running a finished
  backfill processes nothing.
- **Pixel-limit rows.** A photo over the 120 MP cap is marked
  `skipped_pixel_limit` and never retried; reads keep its original link.
- **Bounded CPU.** One photo at a time, one libvips thread, no libvips cache,
  lowest scheduling priority (nice 19), and a pause between photos
  (`--pause-ms N`, default 50).
- **No domain lock.** Each row update is guarded by its `object_key` and
  `ready` state, so a file deleted or replaced mid-run is left alone (its new
  copies are removed), and concurrent domain saves keep `photoVariants`.

It exits non-zero only when a photo failed for a reason that can be retried
(for example a missing object); `errors` lists those file ids. The report
carries `elapsedMs` and `msPerProcessedPhoto` for planning.

Measured on the development host (one thread, private MinIO, 60 photos: ten
13 MP phone photos, forty 1080 × 1440 photos, ten logos): 52 processed in
9.8 s, about 140 ms per photo, at 85% of one core. At that rate 100 photos
take about 15 s and 1,000 about 2.5 minutes; allow up to 1 s per photo on a
slower production core (1,000 photos in under 17 minutes). Run
`--dry-run` first for the exact count, then `--execute --limit 20` as a pilot
and read its `msPerProcessedPhoto`.

After any roll-forward that follows a rollback to an older binary, re-run
`--execute` to restore descriptors the older binary may have overwritten.

## Retention and daily cleanup

A live [category request](ORDER_FLOW_API.md) protects its artwork from early
deletion, retries and cleanup until expiry, decline, replacement or checkout.
A historical `order_flow_request` reference alone does not keep the bytes.
The order created at checkout carries its own artwork references.

An active member's file selection in an `open` or `checkout_open` Express group
protects their artwork from owner deletion (`409 file_in_use`) and unused-file
cleanup, including before the host prepares a group cart. Removing the selection
or ending the group releases that reference. Any other cart, group, order or case
continues to apply its own protection.

The retention policy is implemented in `src/file-retention-policy.js`. All deadlines use UTC instants. A year means a calendar year (29 February rolls to 1 March in a non-leap year).

| File type | Retention |
| --- | --- |
| Unsaved client artwork and design files (`artwork`, `mockup`) | 30 days after order completion. Cancelled orders do not qualify as completed. |
| Ready client artwork/design files explicitly saved to My files | Until the client deletes/unmarks them or closes/deletes the account; open-order and case holds still apply. Unfinished uploads keep the existing grace/compensation lifecycle. |
| Money proof (`payment_proof`, `payout_receipt`, `refund_receipt`) | 5 years after the order closes (completed, payout released, or cancelled). |
| Refund QR revisions and supporting refund evidence (`refund_qr`, `refund_evidence`) | 5 years after order closure, as part of the financial evidence. |
| Production and delivery photos, legacy fulfilment proofs, handoff signatures, client approval signatures and received-sample photos | 1 year after order closure. |
| Shop, rider, business/organization ID and verification evidence | While the account is active, then 1 year after removal/closure or rejection of the corresponding application. Suspension is not closure. Replaced verification evidence follows this same rule. |
| Unused uploads and unlinked listing/shop images or receiving QRs | Eligible after a 24-hour upload grace period; each daily pass removes those no longer used. Active cart artwork, current media/settings references, and historical order evidence are not orphans. |

Files referenced by multiple orders use the latest applicable closure and require every order to qualify. Closure comes from the explicit completion/closure timestamp or the first terminal timeline event, never the mutable `updatedAt`. Missing closure evidence, unresolved references, and unknown attached purposes are retained for review. Open issues, claims, refunds, disputes and pickup escalations block **all** deletion, including Super Admin requests and recovery of pending deletions. Financial metadata, audit records, order snapshots and external artwork links are not deleted by this job; only GRIDGO-managed file bytes are removed and file rows tombstoned.

The API runs a pass after storage initialization and every 24 hours thereafter. **Automatic deletion is OFF unless `GRIDGO_FILE_RETENTION_DELETE_ENABLED=true` is explicitly configured.** Missing, false or any other value keeps the pass read-only. This flag does not disable explicitly authorized early deletion. Failed deletions keep their durable intent and retry on later passes. Legacy pending deletions without an audited source must qualify under the retention policy and the automatic-deletion flag before the worker adopts them with a new audit intent. Pending uploads are subject to the upload grace period and the automatic-deletion flag; a restart alone never discards an in-flight upload.

### GET /admin/files/retention — dry-run counts

Auth: Super Admin. Always read-only, regardless of the deletion flag; it performs no MinIO operation and changes no file rows. Returns `{at,dryRun:true,deletionEnabled,total,byPurpose,deleted:0,failed:0}`. `byPurpose` maps each eligible purpose to its count (absent purposes have zero candidates). Counts include eligible pending retries and exclude protected files. No filenames, private keys or URLs are returned.

The operator CLI uses the same policy and defaults to dry run:

```bash
npm run files:retention -- --dry-run
# Only after reviewing counts and approving the first production cleanup:
GRIDGO_FILE_RETENTION_DELETE_ENABLED=true npm run files:retention -- --execute
```

Even `--execute` only reports counts while the flag is off. Real passes also report `deleted` and `failed`; a CLI pass with failures exits nonzero. Keep the flag off for the first production rollout. Firstmate must run the production dry run, report counts by file type, and stop for approval before enabling deletion. This implementation does not execute production cleanup.

Replacement artwork wording for the landing/client privacy notice (website publication is a separate release task): “Artwork and design files, and mockups: 30 days after the order is completed. Files you choose to keep with 'Save to My files' stay in My files until you delete them or close your account. You can delete any of them sooner yourself once the order is completed and nothing about it is still open.” Money evidence stays at five years after order closure, production/delivery evidence at one year, and verification documents while an account is active plus one year after closure or application rejection; open cases pause deletion.

## File lifecycle and crash recovery

```text
pending_upload --PutObject + metadata commit--> ready
ready --authorized delete request--> delete_pending
pending_upload --compensation/reconciliation--> deleted
delete_pending --MinIO delete + metadata commit--> deleted
```

- `pending_upload` is written before MinIO receives bytes.
- `ready` is the only attachable, readable state.
- If final metadata persistence fails after `PutObject`, the API attempts compensating object deletion. The durable pending row remains a reconciliation marker if cleanup cannot finish.
- On boot and daily retry, authorized `delete_pending` intents are rechecked against open cases before storage deletion; automatic intents additionally require the deletion flag.
- Age-based retention follows the policy above, with automatic deletion disabled by default.

## Proof of Fulfilment lifecycle

Which stages take a Proof of Fulfilment comes from the order's `payoutPlanVersion` (`docs/OPERATIONAL_MODEL_V2_API.md#supplier-payout-milestones`). Upload the bytes, attach the ready file to one milestone, then Operations/Super Admin may release that milestone through the operational-model endpoint. Nothing releases on attach.

| Milestone (plan) | Uploader | Attach result |
|---|---|---|
| `production_started` (2) | assigned supplier | start-of-production milestone becomes `pof_attached` |
| `delivered` (2) | assigned rider | delivered milestone becomes `pof_attached`; `POST /dispatch/:id/delivery` evidence does the same without a separate upload |
| `printing` (1) | assigned supplier | printing milestone becomes `pof_attached` |
| `packaging_qc` (1) | assigned supplier | packaging/QC milestone becomes `pof_attached` |
| `delivered` (1) | assigned rider | delivered and retention milestones become `pof_attached` |

The retired states `supplier_proof_review`, `supplier_proof_changes_requested`, and `supplier_proof_approved` are never accepted as transitions or valid PostgreSQL order states. Legacy POF compatibility uses `fulfilment_proof` file references only.

## Error contract

| HTTP | `error` | When / client fix |
|---:|---|---|
| 400 | `invalid_file_purpose` | Purpose is absent/unknown; send one documented enum. |
| 400 | `file_content_not_supported` | Byte route requested for another readable purpose; use `download-url`. |
| 400 | `invalid_multipart` | Multipart framing is malformed/incomplete; recreate `FormData` and retry. |
| 400 | `unexpected_form_field` | Upload includes a text field other than `purpose`; remove it. |
| 400 | `file_required` | Missing or multiple/wrong-named file part; send exactly one `file`. |
| 400 | `file_empty` | Zero bytes; choose a nonempty file. |
| 400 | `filename_required` | Picker supplied no name; provide a name with a supported extension. |
| 400 | `attachment_target_required` | Attach body lacks `orderId`, `milestoneCode`, or `supplierServiceId`; send the purpose-specific fields. |
| 400 | `unexpected_target_field` | Attach JSON includes a field other than the purpose-specific target; remove it. |
| 400 | `invalid_milestone_code` | POF target is not a file-taking stage of the order's plan (`details.allowed` lists them); choose the stage represented by the file. |
| 400 | `invalid_verification_document_type` | `documentType` is missing/unknown; choose `business_permit`, `valid_id`, `id_selfie`, or `sample_work`. |
| 400 | `invalid_rider_document_type` | `riderDocumentType` is missing/unknown; choose `drivers_license`, `or_cr`, or `selfie`. |
| 400 | `invalid_application` | A driver's-licence expiry is missing, malformed, or not a real calendar date; send `expiresOn` as `YYYY-MM-DD`. |
| 400 | `invalid_json` | Attach/transition JSON is malformed; fix JSON. |
| 401 | `unauthorized` | Token absent, invalid, or expired; sign in and retry. |
| 403 | `forbidden` | Wrong role, file owner, parent owner/assignee, or read relationship; open the caller's own record. |
| 404 | `file_not_found` | No readable ready file for that ID; refresh parent metadata. |
| 404 | `order_not_found` | Target order does not exist; refresh orders. |
| 404 | `service_not_found` | Target supplier service does not exist; refresh services. |
| 409 | `file_not_ready` | File is not `ready`; only use the ID returned by successful upload. |
| 409 | `file_already_attached` | File already has a parent reference; upload a new file for another record. |
| 409 | `file_state_conflict` | Requested lifecycle operation is invalid for current state; refresh metadata. |
| 409 | `file_metadata_invalid` | Purpose/media/key/size metadata is internally inconsistent; upload again. |
| 409 | `file_in_use` | Client artwork is not exclusively tied to completed orders, or remains in an active cart, Express group or category request. |
| 409 | `file_retention_hold` | An open case or unresolved reference prevents deletion, including for Super Admin. |
| 409 | `proof_limit_reached` | The payout stage already lists 50 distinct proof pictures (`details.milestoneCode`, `details.maxProofs`); ask GRIDGO Team if more evidence is needed. A picture the stage already lists is never refused. |
| 409 | `delivery_photo_upload_not_allowed` | Delivery is not in an allowed active/post-delivery state; refresh order state. |
| 409 | `verification_document_replacement_mismatch` | `replaceFileId` is not attached to the caller in the requested document slot; refresh the supplier's documents and choose the matching file. |
| 409 | `document_expired` | The driver's-licence expiry is not in the future in Asia/Manila; upload current evidence. |
| 409 | `transition_not_allowed` | Requested order step is not reachable from the current state/role; refresh and use an available action. |
| 409 | `storage_object_missing` | Ready metadata has no MinIO object; upload and attach a replacement. |
| 409 | `storage_object_mismatch` | MinIO byte size differs from metadata; upload and attach a replacement. |
| 413 | `file_too_large` | The file or multipart request exceeds the applicable limit. Response includes `maxBytes`, `maxMiB` and `purpose` when known. |
| 413 | `request_body_too_large` | Non-file JSON exceeds 1 MiB; remove extra data. |
| 415 | `multipart_required` | Upload is not multipart; send `FormData`. |
| 415 | `invalid_file_type` | Unsupported, mismatched, or purpose-ineligible format. Response includes a plain `message`, `purpose`, `allowedContentTypes`, and `reason`: `content_type_not_allowed`, `file_type_mismatch`, `purpose_media_type_not_allowed`, or `heic_not_supported`. Export to an accepted format. |
| 503 | `minio_unavailable` | MinIO is unreachable; run `docker compose up -d --wait` and retry. Non-file endpoints remain available. |
| 503 | `storage_initializing` | Boot-time MinIO recovery is still running; wait briefly and retry the file action. |

Upload validation runs before storage access, including during storage recovery. Dashboards should show the response `message` for `invalid_file_type` and `file_too_large`. Use `maxBytes` for exact size checks. Reserve a storage-unavailable message for `503 minio_unavailable` or `storage_initializing`. Type errors formerly returned the individual reason as the top-level `error`. That detail now lives in `reason`.

No file route returns raw SDK exceptions, stack traces, credentials, or standalone bucket/key metadata. The one deliberate exception is the authorized presigned URL, whose signed path necessarily contains the bucket and key and must remain opaque.

## Legacy-audit trap checklist

| Trap | Resolution in this contract |
|---|---|
| Blobs/base64 in PostgreSQL | Prohibited; only metadata, private object keys, and opaque file references enter the database. |
| Public bucket | Prohibited; reads require an API-authorized five-minute signed GET. The signed path exposes bucket/key text only as part of that opaque capability. |
| Client-supplied keys | Prohibited for upload, attach, read, presign, and delete; keys are generated server-side. |
| Persist signed/raw URLs as identity | Prohibited; persist only `fileId`. URLs are ephemeral response data. |
| Rewrite host after signing | Prohibited; signer uses fixed `MINIO_PUBLIC_URL`. |
| Trust extension or declared MIME alone | Prohibited; extension, optional specific declared MIME, and magic bytes must agree. |
| Create multiple whole-file buffers for a large upload | Multipart intake retains the parser tail and signature bytes while spooling to disk. The MinIO SDK uses bounded multipart buffers for a large transfer. |
| Assume object put + database commit are atomic | Avoided; pending record first, ready commit second, compensating delete, and boot reconciliation. |
| Delete referenced evidence on uploader request | Only Super Admin with a reason, or a client’s own artwork after completion; open cases always block. |
| API uses root credentials | Prohibited; Compose provisions a separate bucket-policy API user. Root credentials are init/console only. |
| Floating MinIO image | Prohibited; compose and CI smoke pin GRIDGO's own `ghcr.io/gridgoph/minio` and `ghcr.io/gridgoph/mc` by release tag **and** digest. See [MinIO images](#minio-images). |

## MinIO images

Upstream withdrew the MinIO images GRIDGO used to pin: `quay.io/minio/minio` and `quay.io/minio/mc` release tags return "no such manifest", and Docker Hub `minio/minio` / `minio/mc` deny anonymous pulls. GRIDGO therefore builds the same releases itself from the official AGPL-3.0 source and publishes them as private GHCR packages linked to this repository (same access as `ghcr.io/gridgoph/gridgo-api`):

| Image | Upstream source | Pinned reference |
| --- | --- | --- |
| MinIO server | `github.com/minio/minio` tag `RELEASE.2025-07-23T15-54-02Z`, commit `7ced9663e6a791fef9dc6be798ff24cda9c730ac` | `ghcr.io/gridgoph/minio:RELEASE.2025-07-23T15-54-02Z@sha256:ec083fa6b02af8f3f971def273b3ab2f1a102ca0aa74e6b45c0bcb462f0f5cfe` |
| mc | `github.com/minio/mc` tag `RELEASE.2025-07-21T05-28-08Z`, commit `ee72571936f15b0e65dc8b4a231a4dd445e5ccb6` | `ghcr.io/gridgoph/mc:RELEASE.2025-07-21T05-28-08Z@sha256:e114957171327027e2440679742baff3dfb4acccf883471061b070926dad7342` |

- Build definitions are `docker/minio-images/{minio,mc}.Dockerfile`; `.github/workflows/minio-images.yml` builds, version-checks, and publishes them (linux/amd64 and linux/arm64). Each build clones the tag, refuses to continue unless it resolves to the pinned commit, uses the go.mod `toolchain` with `GOTOOLCHAIN=local` and `CGO_ENABLED=0`, and stamps upstream's own release ldflags, so `minio --version` / `mc --version` report the exact release and commit. OCI labels carry the upstream source URL, commit, release, and license.
- The server image keeps the upstream entrypoint, `curl` (compose healthchecks use it), `/data`, and root as its user, because existing `gridgo_minio_data` volumes were written by the root-run upstream image. The `mc` image keeps `/bin/sh` for the compose/CI init scripts and runs as uid 10001.
- A published tag is never re-pushed; the workflow only re-verifies an existing tag and reports its digest. Moving to a new MinIO release means new Dockerfile pins, a new tag, and updating every digest reference (both compose files, the deploy smoke job, and this table) together.

## PostgreSQL reconciliation

Versioned migrations create file metadata and reference tables; there is no JSON import or load-time structural migration. Boot retries durable deletion intents using the same hold checks as daily cleanup. Pending uploads use the 24-hour grace and automatic-deletion flag.

## Private refund files

The [refund contract](REFUNDS_API.md#files-privacy-and-retention) owns QR/evidence/receipt binding and retention rules. Refund purposes bind through refund routes, never `/files/:id/attach`. `refund_qr` is owned and supplied by the client; `refund_receipt` is uploaded by the operator and becomes readable by that refund's client after binding. Neither is readable by shops, riders, other clients, public media, or the support desk. Bound old QR revisions remain pinned evidence. Financial image object metadata, signed-response overrides and API metadata/signing responses use `private, no-store, max-age=0`; infrastructure must preserve this through the proxy.

The separately authorized shop settlement payout uses existing `payout_receipt` privacy (owning supplier plus ops/super), with mandatory reference and receipt on `/refund-requests/:id/supplier-payout`. All wallet screenshots are **transfer evidence**, not official receipts.

## Production photo visibility

Progress images use the same private read gate as artwork. The client gallery and packing refusal contract are [Production progress photos](OPERATIONAL_MODEL_V2_API.md#production-progress-photos). A start-of-production image counts, including legacy shop image proofs; PDFs do not. Client/rider file metadata strips internal reference fields and calls legacy fulfilment evidence `order_photo`. Attached evidence follows the retention and audited early-deletion policy above.

### Client application documents

`client_verification_document` uploads are client-owned JPEG/PNG/WebP/PDF files up to 20 MiB. Complete application submission attaches them through the existing file-reference mechanism. Only Operations and Super Admin can read metadata or signed bytes, including after submission; the owner receives the opaque file ID at upload. Track checklists, rejected-revision retention and handover rules are in [Organization accounts](ORGANIZATION_ACCOUNTS_API.md). Automatic deletion remains disabled by default.

### Pick-up chat photos

`pickup_chat_image` accepts supplier/rider JPEG, PNG and WebP images up to 15 MiB, using the usual upload verification. Up to four own ready unsent photos bind through `POST /orders/:id/pickup-chat/messages`. Generic attach is refused with `pickup_chat_image_not_attachable`. Sent metadata/downloads are private to the approved assigned supplier and rider while the conversation is readable, including Office transfers; reassignment revokes access. The chat sweep queues byte deletion when the conversation closes; retained opaque order references preserve open-case holds on every retry. See [pick-up messages](OPERATIONAL_MODEL_V2_API.md#pick-up-messages).

## Artwork visual previews

PDF artwork has a **first-page PNG rendition**. `POST /files` returns the ready
original with `file.preview.status: "pending"`, then the API renders the first
page in the background. Read `GET /files/:fileId` for the updated state or use
`preview.downloadUrlPath` to resolve and sign the preview. That route renders
on demand if needed, including for older ready uploads. An owning client
stream receives a `files` invalidation when the preview state changes.
JPEG/PNG/WebP use their original image bytes. Original
upload/download behavior, inspection measurements, page-count metadata and
Operations' print-readiness decision are unchanged. A preview is advisory,
not a print-ready conversion. Word previews are deferred to a separate isolated
converter; the API does not run an office suite.

`file.preview` on upload, metadata and attach responses is additive:

```json
{
  "status": "ready",
  "downloadUrlPath": "/files/file_abc/preview-url",
  "retryPath": "/files/file_abc/preview"
}
```

Statuses are `pending` (legacy/not yet rendered), `ready`, `failed`, and
`unsupported`. A stored failure adds `error`, a stable code. DOCX always projects
`status: "unsupported"` and `error: "preview_word_not_available"`, including files
with older cached preview metadata. Authorized GET/Retry requests for DOCX return
`422` with `{error: "preview_word_not_available", message: "Preview not available for Word files yet - open the original"}`.
The client should show that message and retain **Open original file**. Word
uploads, page counts, checkout and original downloads are unchanged. No Word
rendition is generated, read or signed; Retry returns the same reason without
starting conversion. The existing Retry contract for PDFs and images is unchanged.

`downloadUrlPath` and `retryPath` are resolver paths, **not image URLs**. Order responses add `artworkPreviews`, containing
`{fileId, ...preview}` entries only for the artwork IDs visible to that reader.
A supplier still receives no artwork before Operations releases the file check;
multi-shop and per-line access rules apply unchanged. No preview object key,
source path, document content, or renderer stderr appears in these projections.

- `GET /files/:fileId/preview-url`: authorize the original ready artwork, lazily
  render if necessary, check the rendition exists and matches its recorded size,
  and return `{fileId, contentType, page: 1, url, expiresAt, expiresInSeconds}`.
  The image URL is independently signed, with the existing storage TTL and
  `private, no-store` response caching. Refresh it through this route on expiry.
- `POST /files/:fileId/preview` with `{}`: explicit Retry. Regenerate a PDF
  rendition and return a fresh signed response. Attempts have a 30-second
  cooldown (`429 preview_retry_later`, or the last generation error); concurrent
  conversions of other files receive `503 preview_busy`. Retrying an ordinary
  image refreshes its signed original URL.
- `POST /files/:fileId/preview-failure` with
  `{ "reason": "image_load_failed" }` or `{ "reason": "download_failed" }`:
  report a device-side read/decode failure after original-file authorization.
  Returns `{ok:true}`. Arbitrary messages, URLs and document text are not accepted.
  This is needed because direct signed MinIO reads do not pass through the API.

Prepared Express PDFs additionally accept `?page=N` on `preview-url` and
`preview`. N is an integer output position from 1 to the prepared page count
(at most 200); invalid/out-of-range values return `400 invalid_preview_page`.
Omitting it retains page one. The prepared file's `preview.pages` and ready
Express `pages[].preview` expose the per-page resolver paths. Each image is
rendered lazily from the print-ready PDF and cached independently, with the
same 1600-pixel/8-MiB rendition limits and private signing. A failed later page
does not replace page one's cache or status. Retry cooldown is per page.
These page paths are private to the owning client and assigned shop (existing
file-check and per-line gates), plus Operations/Super Admin. Every cached page
shares the parent's retention, deletion and open-case holds. See
[Express preview](EXPRESS_API.md#per-page-preview-orientation-and-plans-ceb14ba0)
for source/output numbering and the prepared colour/layout contract.

Client follow-up: resolve `downloadUrlPath` with the Clerk bearer, then use `url`
as the image source in the visual proof. Display an obvious error with Retry
for non-2xx responses and image-load failures, keep **Open original file**, and
report device failures through `preview-failure`. Retry calls `retryPath`; respect
429/503 backoff. Never render the original PDF or DOCX URL as an image, and do not
mistake `pending` for a permanently unsupported type.

Generation and API preview-read failures log structured `artwork_preview_failed`
records with `fileId`, `phase` and a bounded reason code. Examples include
`preview_rasterization_failed`, `preview_render_timeout`,
`preview_word_not_available`, `preview_source_too_large`,
`storage_object_missing` and `minio_unavailable`. Upload success is independent
of rendition success; a failed preview leaves the original ready and downloadable.

Rendition metadata lives on the parent `files.data.preview`; the private PNG is
a deterministic derived MinIO object, not an independently attachable upload.
It inherits every authorization/hold from its parent. Early and scheduled deletion
remove both objects, including a rendition written just before a metadata-commit
failure. A post-conversion transaction rechecks the parent under the domain lock
before writing, so deletion cannot be undone by an in-flight renderer. Rendering
uses a separate PostgreSQL advisory lock and does not hold the domain lock while
converting. No migration or boot-time schema change is needed.

The Docker image adds Alpine `poppler-utils` and `util-linux` (`prlimit`).
LibreOffice, its office libraries and the explicitly installed Liberation fonts
are not included. Poppler rasterizes only page 1 to at most 1600 pixels on the
long edge. There is no new npm runtime dependency. Each render has a private
temporary directory, no inherited API credentials, a 25-second wall-clock
timeout, 20 CPU seconds, 1 GiB virtual-memory and 8 MiB per-output-file limits.
PDF source reads are bounded at 64 MiB. PDFs above that size can still be uploaded
up to the artwork cap and downloaded as originals. One render runs across API
replicas at a time. Temporary data is removed after success or failure.

The existing DOCX upload/package limits and stricter preview inspection helper
remain intact, including guards against active content disguised by extension.
No Word content is sent to a converter in this release. Preview eligibility uses
the detected content type, so a Word upload named `.pdf` cannot enable conversion.
Password-protected or malformed PDFs receive an explicit error; PSD visual
conversion and legacy binary `.doc` are not implemented. CI installs Poppler for
fixture tests and also renders real small PDFs and verifies Word refusal inside
the built production image, as uid 1001 with no network.

## Supplier invoice scans

`supplier_invoice` uses the existing supplier-owned multipart upload and order
attachment flow: JPEG/PNG/WebP/PDF, maximum 15 MiB. `POST /files/:fileId/attach`
accepts `{orderId}` and writes `supplierInvoiceFileIds`; approved owning shops and
Operations/Super Admin alone can read metadata and signed bytes. Invoice uploads,
metadata reads and signed downloads use private/no-store caching. Scans remain
optional for dispatch and payouts. An invoice obligation snapshots the shop on
first readiness; subsequent invoice attachments honor that owner after recovery.
Refund work holds do not block invoice paperwork. Existing financial retention
and open-case holds still apply.

Use [Supplier invoices](SUPPLIER_INVOICES_API.md) for entered invoice number/date/
amount, monthly expected/received/missing counts, the shop reminder and audited
paper collection. Reuse this file purpose; do not introduce another upload flow.

## Approval signature and received-sample evidence

`approval_signature` is a client-owned PNG up to 2 MiB; `approval_sample_photo` is a client-owned JPEG/PNG/WebP up to 20 MiB. They upload through `/files` and bind atomically through checkout, final-quote acceptance or sample approval, never generic file attach. Reads are owning-client/Operations/Super Admin or the assigned approved shop after file-check release; riders are denied. Metadata and signed responses use private no-store caching. Both use the existing one-year order-evidence retention and all open-case holds. The contract, immutable record and PDF export are in [Approval proof](APPROVAL_PROOF_API.md).
