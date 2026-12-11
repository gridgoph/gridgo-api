# Shop profile and small photo copies

Refs `gridgoph/gridgo-client#560` (issue report `82A2F879`). No database migration is required; small copy descriptors live in `files.data.photoVariants` and the release switch `shopProfile` is already persisted on `platform_settings`.

## Release switch

`shopProfile: { enabled: boolean }` (off by default, Super Admin writable via `PATCH /settings`).

- **Off (default):** `GET /shops/:supplierId/profile` returns `404 { "error": "not_found" }` before authenticating or loading shop records. Older app builds and all existing endpoints see no response change.
- **On:** `GET /shops/:supplierId/profile` serves the public shop profile to signed-in clients.

## `GET /shops/:supplierId/profile`

Requires a signed-in client session (`401` without auth, `403 forbidden` for non-client roles or held accounts, `405 method_not_allowed` for non-GET methods). Optional `?lat=<number>&lng=<number>` computes `distanceMeters` (`400 invalid_location` if malformed or only one coordinate is sent). Responses send `Cache-Control: private, no-store`.

Returns `404 { "error": "shop_not_found" }` when the shop does not exist, has an inactive or suspended account, has a suspended/rejected/unapproved supplier approval case, is hidden from clients (`mapVisibility.clients === false`), belongs to a different review-data tier (`reviewData`), or has no live public listings.

### Response shape (`200 { "profile": ... }`)

- **Header:** `supplierId`, `printerType` (`shop | home`), `name` (barangay only for home printers), `initials`, `verified`, `verificationLevel` (`verified | starter`), `barangay`, `distanceMeters` (rounded up to 500 m for home printers; `null` when `lat`/`lng` omitted), `distanceApproximate`, `logo` (`null` for home printers or when absent).
- **Fulfillment:** `fulfillment: { pickup, delivery }`.
- **Hours (`hours`):** `timeZone`, `isOpenNow`, `temporarilyClosed`, `closedToday`, `usingDefaultHours`, `closesAt`, `nextOpeningAt`, `todayWindows`, and `weekly` (Monday through Sunday).
  - When open: `closesAt` holds the end of the current open stretch (or night window); `nextOpeningAt` is `null`.
  - When closed by weekly hours or a closure date: `nextOpeningAt` holds the next opening instant and `weekly` holds the 7-day schedule.
  - When opening time is unknown (temporarily closed, missed-job or overdue-fee pause, or offline/paused home printer): `nextOpeningAt` is `null` while `weekly` still holds the shop's weekly hours.
  - `usingDefaultHours` is `true` for a standard shop that has not saved its own `schedule` yet.
- **Accepted formats (`acceptedFormats`):** union of active formats across the shop's visible listings, split into `files` (`{ code, displayName, extensions }`) and `links` (`{ code, displayName }`).
- **Services (`services`):** visible listings grouped by service (`subcategoryCode`), each with `serviceKey`, `categoryCode`, `subcategoryCode`, `name`, `symbol`, `express`, `fromPriceMinor` (client-facing price inclusive of GRIDGO's service fee; never raw supplier base prices), `pricingUnit`, `unit`, `packageQty`, `measureUnit`, and `listingCount`.
- **Their work (`work`):** `photoCount`, `samplePhotos` (up to 3 photos for the map panel preview), `chips` (`{ key, label, count }` per service with photos plus `shop_front` when a cover photo exists), and `photos` (capped at 60).
  - Includes only the shop's own ready listing photos (from `approvedCatalogView`) plus its ready cover photo as `"Shop front"` (`kind: "shop_front"`).
  - GRIDGO stock/sample template pictures are never included. Home printers never expose shop media.
  - Each photo carries `thumbUrl` (400 px WebP copy), `mediumUrl` (1200 px WebP copy), `downloadUrl` (original full-size object), and `downloadUrlExpiresAt`. When a file has not been backfilled yet, `thumbUrl` and `mediumUrl` fall back to `downloadUrl`.
- **Reviews (`reviews`):** `starsVisible`, `minimumReviewsForStars` (default 5), `summary`, `featuredReview`, and `items` (up to 25 newest valid non-test reviews).
  - With at least `minimumReviewsForStars` valid reviews: `starsVisible: true`, `summary` carries `{ average, count, starBars, topTags }`, and each item includes `qualityStars`.
  - With fewer than `minimumReviewsForStars` reviews (1–4): `starsVisible: false`, `summary: null`, and items include `reviewer` (first name + last initial), `tags`, filtered `comment`, `orderedItem`, and `createdAt` with **no** `qualityStars`, average, star bars, or count.
  - With 0 reviews: `starsVisible: false`, `summary: null`, `featuredReview: null`, `items: []`.
  - All comments pass through `visibleReviewComment` with `reviewPrivateLabels`; client IDs, order IDs, and private labels are never exposed.

## Small photo copies

Generated with `sharp` (`fit: "inside"`, `withoutEnlargement: true`, EXIF auto-oriented and stripped, WebP, 120 MP input pixel cap, 15 s render timeout):

| Variant | Max edge | WebP quality | Deterministic object key |
| --- | --- | --- | --- |
| `thumb` | 400 px | 78 | `<objectKey>.thumb-v1.webp` |
| `medium` | 1200 px | 82 | `<objectKey>.medium-v1.webp` |

- **On upload:** While `shopProfile.enabled === true`, `POST /files` creates both copies for `catalog_item_photo` and `supplier_shop_image` uploads and records `files.data.photoVariants` when the file becomes `ready`. When `shopProfile` is off, uploads are completely untouched; the backfill covers photos uploaded while the switch was off. Upload responses are unchanged in both states.
- **Cleanup:** Failed-upload compensation and file retention (`src/file-retention.js`) remove both deterministic variant keys alongside the original object.

### Running the one-time backfill

Dry-run first (reads PostgreSQL only, writes nothing, prints JSON counts):

```bash
npm run backfill:photo-variants -- --dry-run
```

Execute against existing ready `catalog_item_photo` and `supplier_shop_image` rows (idempotent and safe to re-run; optional `--limit N` bounds a batch):

```bash
npm run backfill:photo-variants -- --execute
```

Files whose `files.data.photoVariants` already matches version 1 and the deterministic variant keys are skipped. Any file that permanently exceeds the 120 MP input pixel limit is marked `skipped_pixel_limit` in `files.data.photoVariants` so subsequent runs (and `--limit N` batches) skip it without retrying, while `GET /shops/:supplierId/profile` falls back to its original signed URL. Each row updates individually without taking the global domain lock, and concurrent `saveStore` writes preserve `photoVariants`. After any roll-forward that follows a rollback to an older binary, re-run `npm run backfill:photo-variants -- --execute` to restore any `photoVariants` descriptors overwritten by the older binary's `saveStore`.
