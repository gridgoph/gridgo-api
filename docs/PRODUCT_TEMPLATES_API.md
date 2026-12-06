# Product templates

API support for supplier issue 268. Supplier mobile, supplier web (My shop →
Products), and admin screens are separate releases. No checkout, matching,
service-capability, custom-product review, or accepted-order arithmetic changes.
All money below is integer PHP minor units.

## Recommended first catalogue

`npm run seed` appends 25 recommended templates in eight groups and preserves
team edits. Add products services are separate records in their own table
(see [Add products catalogue](#add-products-catalogue-template-v2)); nothing
below reads them. This is a **first list the team can edit**, not a fixed final list.
`src/product-template-data.js` derives complete option combinations from the
existing product starters; A3 document choices are included. A shop selects the
combinations it actually offers and prices each selected combination in full.
Unselected combinations are unavailable; a selected row with an empty, zero,
negative, fractional, string, or unsafe price is rejected.

| Group | First templates |
| --- | --- |
| `documents` | Document printing, photocopies, ID photos, photo prints, PVC cards, risograph |
| `books_binding` | Booklets, hardbound & binding, lamination |
| `marketing` | Flyers, brochures, business cards |
| `large_format` | Tarpaulin, posters & standees, blueprint plotting |
| `stickers_labels` | Stickers & labels |
| `wearables` | Custom apparel, lanyards, tote bags |
| `gifts` | Drinkware, giveaways, notebooks |
| `recognition` | Certificates, plaques & trophies, medals |

Specialized quote-only work, 3D work, and custom signage remain in the existing
custom builder and full review. No final decision on that list is implied.

Each template carries `id`, `version`, `active`, name, description, canonical
category/subcategory, group, `unit: page | sheet | sq_ft | piece`, complete
`options: [{key,label,specBinding?}]`, descriptive `optionLists`, `fileTypes`,
`clientTips`, `express`, `machinesNeeded`, `stockPhotos`, and advisory
`priceRange: {minMinor,maxMinor}`. The initial broad ranges are launch review
hints, not surveyed market prices, caps, or a promise to the client. Team edits
can refine them. Machines are advisory: pass a shop-declared machine code list
for the picker; existing category service lines remain the capability boundary.

Stock photographs are shipped reference assets copied into MinIO by the seed
CLI when `MINIO_ENDPOINT` is configured (as in production). Existing object keys
are retained. Re-run `npm run seed` with the normal storage environment before
releasing the companion screens. Tests and database-only seeds can omit storage.
There is no upload or schema repair at API boot. Metadata stores governed photo
references; catalogue, match and cart responses receive signed `downloadUrl`
values through the existing photo decorator. The stock `url` also redirects to
a signed MinIO read. Photograph bytes are never stored in PostgreSQL.

## Supplier app and supplier web calls

Both clients use the same calls with their current Clerk session and selected
shop headers. Existing shop-team owner restrictions apply.

1. **Choose products:** `GET /me/product-templates?q=&group=&machines=`. Search is
   case-insensitive, up to 120 characters. `machines` is a comma-separated list;
   absent machines produce `machineMatch:null`, not an inferred capability.
   Response: `{templates,readyTimes,checkYourProducts}`. Each template adds
   `addedItemIds` (including hidden products) for the “Added” state and an
   advisory `machineMatch`. The picker never creates a service line.
2. **Prices and ready time:** `POST /me/template-products` with the body below.
   Returns `201 {item}` in the existing private catalogue shape, plus `template`.
   Duplicate additions return `409 template_already_added`; edit the existing
   product instead. Up to 200 chosen combinations fit in the existing single
   required option group. The server chooses the smallest full price as base and
   subtracts it from every row; it never approximates a cross-product price table.
3. **Edit/resume:** `GET /me/template-products/:id` returns `{item,prices}`;
   `PUT /me/template-products/:id` replaces the complete selected price table,
   ready time and bulk/rush fields with `expectedVersion`. Omitted bulk/rush
   arrays clear those offers. Repricing an unpriced migrated item may select its
   template explicitly. `item.template` carries confirmation, review flags,
   chosen ready-time code and template version. Colour-tier legacy products retain
   their existing editor; a full-table PUT returns
   `409 template_manual_conversion_required` until the team reviews conversion.
4. **Ready-by example before saving:** `POST /me/template-products/preview` with
   the complete proposed creation body (or `itemId` for an owned product being
   edited). Returns `{item,prices,scheduling,calendar,productionTime}` without
   saving a product, audit, inbox row or review submission. This is the final
   screen's dated example and “client sees” preview. After creation, `POST
   /me/template-products/:id/ready-preview` with `{readyTime}` gives the same
   scheduling/calendar projection for just a chip change. Choices: `same_day`
   (two hours of effort), `next_day` (one working day), `2_3_days`, `4_7_days`.
   Display server scheduling timestamps, not “today” inferred from the chip.
   Queue, capacity, opening hours and platform allowance still apply.
5. **Client sees:** use the template's name, stock photo, chosen unit, complete
   selected row labels and full prices for the three-step preview. After saving,
   use the returned item and the existing catalogue preview. Client fee quotes
   continue to use the existing quote endpoint, not a sum of marked-up components.
6. **More options:** send `minimumOrderQuantity`, `clientTips` (a string),
   `priceTiers` and `speedTiers` using their existing catalogue contracts. Bulk
   rates and explicit rush prices must be positive. Rush surcharges retain the
   existing nonnegative-money validation. Extras use existing option-group and
   option endpoints; own photographs use `POST /files` with
   `purpose=catalog_item_photo`, then the existing attach endpoint. Template
   photo projections mark actual shop photos `realPhoto:true`, stock photos
   `realPhoto:false`. Photo/spec/extra edits through the legacy builder retain
   its full review and photo attestation.
7. **Hide instantly:** existing versioned `PATCH /me/catalog-items/:id` with
   `{expectedVersion,active:false}`. Pending price review never prevents hiding.
   Publishing uses `active:true`; an unpriced, unconfirmed or taken-down product
   cannot bypass its hold. A hidden product stays hidden when repriced until the
   shop turns it on.

```json
{
  "templateId": "tpl_flyers",
  "supplierServiceId": "existing_service_id",
  "readyTime": "next_day",
  "prices": [{ "optionKey": "standard", "priceMinor": 1200 }],
  "minimumOrderQuantity": 10,
  "priceTiers": [],
  "speedTiers": [],
  "clientTips": "Send a print-ready file."
}
```

Use keys and full labels from the current template catalogue, never invent option
keys. Tarpaulin creation also requires `printerMaxWidthFeet` (integer 1–20).
The unit adapter uses existing `per_page`, `per_area` with feet, or `per_unit`
(sheet/piece) pricing. Prices are supplier principal; existing client service
fees are calculated by checkout as before.

## Template requests and assisted setup

- `POST /me/product-setup-requests` with
  `{kind:"template",requestedName,message}` requests a template, with a shop
  notice allowing about one working day. This does not invent taxonomy or grant
  capabilities. Existing custom-product creation remains available.
- For “Let GRIDGO set it up”, upload price-list images/PDFs or voice notes using
  `POST /files` with `purpose=product_setup`, then send
  `{kind:"setup",message?,fileIds?}` to that same request endpoint. At least a
  message or file is required. Up to ten ready, owned files are accepted. Upload
  maximum: 20 MiB; JPEG, PNG, WebP, PDF, M4A (`audio/mp4`), MP3, Ogg, WAV. Filename,
  declared type and byte signature must agree. These files are owner and
  Operations/Super Admin only; use existing `/files/:id` signed reads.
- `GET /me/product-setup-requests?status=` returns `{requests}` scoped to the shop.
  The initial queue returns the last 100 matching rows.
- Prepared items arrive with `template.shopConfirmed:false` and `active:false`.
  Show all full prices, then `POST /me/template-products/:id/confirm` with
  `{expectedVersion}`. Confirmation enables the product's switch and queues the
  price check; it does not approve it. Saving a corrected complete price table
  through the owning shop's PUT also records its confirmation. A later staff
  edit requires a fresh shop confirmation and version. Review and legacy
  active/submit routes cannot bypass this gate.

## Admin review screens

| Screen/action | Call |
| --- | --- |
| Template catalogue/editor | `GET /ops/product-templates?q=&group=`; `PUT /ops/product-templates/:id` with `{expectedVersion,template}` (version omitted only for a new ID). Full definition required. Stock photos choose existing governed `/product-template-photos/lst_….jpg` URLs. Disabling a template affects new additions; copied products keep their own facts. |
| Price-check queue | Existing `GET /ops/catalog-reviews?status=pending&after=`. `item.template.managed && item.template.priceOnly` identifies price-only template products. Show full prices, `template.priceCheck.flags`, submission timestamp and Manila `targetBy` day for same-day triage; show confirmation status. |
| Price-check decision | Existing `POST /ops/catalog-reviews/:id/decision` with `{expectedVersion,status:"approved"}` or `{expectedVersion,status:"needs_revision",reason}`. Untouched template stock photos need no repeated `photosUnbranded` attestation. Own photos and legacy spec/extra edits keep existing full-review attestation. Flags require a human price check, not automatic rejection. Approval clears no service/account/take-down holds. |
| Requests inbox | `GET /ops/product-setup-requests?status=pending`; `POST /ops/product-setup-requests/:id/decision` with `{expectedVersion,status:"completed"|"needs_revision",reason,templateId?}`. Completing a template request requires an available template ID. |
| Prepare products | `POST /ops/shops/:supplierId/template-products` with the supplier creation body; revise using `PUT /ops/shops/:supplierId/template-products/:id` plus `expectedVersion`. Never publish directly. |
| Resolve existing A3/product-type requests | `POST /ops/product-templates/:id/resolve-requests` with `{requests:[{id,expectedVersion}]}`. Select pending requests in the same category; resolves them against the existing template subcategory and notifies each shop. This is explicit admin work, not seed behavior. Newly requested template names can also be resolved when a matching template is saved. |
| Migration preview/apply | `POST /ops/shops/:supplierId/template-migration`, described below. |

Approval writes the durable `template_product_live` supplier inbox event when
the product is publicly eligible (`template_product_price_checked` while hidden or held), and
copies each current Operations and Super Admin membership. Submission,
preparation, confirmation and request decisions use the same save/outbox and
catalogue invalidation boundary. Existing push privacy allowlists remain intact.
A price check can be completed immediately; the server does not automatically
approve prices or guarantee a staffing SLA.

Existing approved composites remain the client price until a replacement is
approved. Accepted order-line money, options, promises and invoices stay
immutable. New selections use the approved replacement and existing version
checks. Custom-product approval behavior is unchanged.

## Explicit existing-product migration

No migration file, boot or seed matches, hides or merges operational listings.
The admin operation defaults to a read-only dry run:

```json
{
  "dryRun": true,
  "templateMatches": { "existing_item_id": "tpl_flyers" },
  "mergeGroups": [{
    "keepId": "a4_item_id",
    "sourceIds": ["a3_item_id"],
    "labels": { "a4_item_id": "A4 flyer", "a3_item_id": "A3 flyer" }
  }]
}
```

Response: `{supplierId,dryRun,actions,manual}`. By default, unique subcategory
matches are suggested, exactly identical pricing/configuration duplicates are
merged, and zero-effective-price products are hidden. Ambiguous families require
`templateMatches` or manual work. Explicit variant merges accept simple flat
listings with identical service, pricing unit, turnaround, formats and other
pricing rules, distinct variant labels, and positive full prices. Bulk/rush override tables, colour tiers, complex options
or differing pricing configurations are reported for manual work, never guessed.

Review the preview, then repeat it with `dryRun:false` and
`expectedVersions:{itemId:version,...}` for every action and every variant source.
The operation recomputes the plan under the normal transaction lock; stale
versions return `409 catalog_item_stale`. Applied sources remain as hidden rows
with `template.mergedInto`, all photos and order references intact. Merged history
cannot be republished or edited into another duplicate (`409 product_merged`);
edit the surviving product. The survivor
retains all explicit variant prices as normal options. Nothing is deleted.
Repeated runs report previously matched records rather than rewriting them.

**Open orders are a hard guard:** any listing referenced by a nonterminal order,
including delivered work still being closed, is manual-only. Missing order
context is treated as open. Legacy open shop work without attributable line
references conservatively blocks the shop's listings. If any explicit merge
member has open work, the entire group is reported as `merge_has_open_orders` and
left unchanged. Review/suspension holds are also manual-only. Staff must resolve
these cases separately before retrying; this operation offers no override.

## Storage and compatibility

The additive migration creates the reference/workflow tables and a nullable
`template_data` composite on listings. It relaxes only the existing option
ordering bound to 200 so complete apparel tables fit; legacy callers retain their
existing editor limits. It extends the installed file-reference type constraint, preserving all existing
reference types and populated rows (including team photographs), and adds only
`product_setup_request`.
It does not impose a new CHECK that a historical catalogue upsert can violate.
Historical mappings omit `template_data`, so their updates preserve it. No domain
row is rewritten by DDL. Rollback is forward-only to preserve team work and shop
confirmations.

## Add products catalogue (template v2)

Server part 1 of the new shop **Add products** flow (gridgo-supplier#347):
Category → Services → Prices → Files → Review. This release only *describes*
the flow. It saves no table and creates or rewrites no listing, price, option,
order or snapshot. Saving is a later release. Existing responses change only by
additive fields: the settings projection (`GET`/`PATCH /settings`,
`POST /settings/payment-qr`) and settings audit snapshots carry `addProducts`;
taxonomy categories (`GET /taxonomy`, flat and tree, and the category
`POST`/`PATCH` echo) carry `shortName` and `addProducts` once set.

### The switch

`GET /settings` carries `addProducts: {enabled, autoApprove}`; both default
`false` (absent on an older database means off). The shop app shows the new flow
only when `enabled === true` and keeps the v1 flow otherwise. `autoApprove` is
read by the later save release. Super Admin writes it through `PATCH /settings`
(`expectedVersion`, `reason`); a partial object keeps the other switch, and
anything other than those two booleans is `400 invalid_add_products_settings`.
A change writes an extra audit row `settings.add_products_update` with
`detail: {previous, current}` beside the usual `settings.operational_update`.
The server routes below answer whatever the switch says, so the server ships
first.

### Services (template v2)

An Add products **service** is one card of the Services step plus its Price
step. Services live in their own table, `add_products_services` (migration
`1796530000000`, additive), not in `product_templates`. No v1 code reads that
table: the v1 template lists, template-product saves, request decisions and the
migration planner behave exactly as before, on this binary and on an older one
after a rollback, and whatever a v1 template row contains (an `addProducts`
field, an `ap_*` ID) it stays a v1 template. A service stores its subcategory
only; its `categoryCode` is always the live taxonomy parent, so a subcategory
Super Admin moves takes its service along. The table has no foreign key to the
taxonomy, so an older binary's taxonomy delete is never refused by a service
it cannot see. This binary refuses that delete itself (`409
catalog_entry_in_use` with `usage.addProductsServices`), and every read hides a
service whose subcategory or category is missing or inactive (the staff list
shows it with `categoryCode: null`).

```jsonc
{
  "id": "ap_flyers", "version": 1,
  "subcategoryCode": "flyers", "active": true,
  "status": "open" | "soon",
  "name": "Flyers", "subtitle": "A6 to A4, one or two sides",
  "symbol": "flyer", "sortOrder": 110,
  "express": null | "documents" | "plans",
  "tabs": null | [{"key","label","hint","status","minimumOrder?","choices?"}],
  "bigOrderLimit": null | {"quantity", "unit"},   // room for api#562
  "table": null | {                                // null only on a SOON service
    "title", "subtitle", "rowHeader",
    "rows":    [{"key","label","hint","renamable?","express?"}],   // 1–20
    "columns": [{"key","label","hint","express?"}],                // 1–8
    "extraAxis": null | {"key","label","values":[{"key","label","hint"}]}, // 2–6, e.g. sheet size
    "notes": ["…"], "priceNote": {"title": "…" | null, "body"}
  },
  "units": null | {"fixed": null | "page"|"sheet"|"pc"|"set"|"shirt",
            "choices": [{"code"}, {"code":"pack"|"box"|"dozen","packQty","editable"}],
            "default", "allowOther"},
  "minimumOrder": null | {"default", "word", "hint"},
  "readyChips": null | {"choices": ["same_day"|"next_day"|"2_3_days"|"4_7_days"], "default"},
  "expressReadyMinutes": null | {"choices": [15,30,60,120], "sameDay", "default"},
  "goLive": "auto" | "review"
}
```

`goLive` is the per-service go-live rule (CEO answer Q10), stored for the save
release to read. A shop's save of an `auto` service goes live at once only while
the global `addProducts.autoApprove` switch is on; with the switch off (the
default), or for a `review` service, the save enters the price check. A row
without `goLive` (one the team saved before this field existed, which the seed
leaves as it is) is served as `review` on every read (staff list and
`GET /me/add-products`); the stored row is not changed. Staff edits from the dashboard go live at
once, audited (also Q10); that belongs to the staff edit release.

Staff routes (Operations and Super Admin):

- `GET /ops/add-products/services` returns `{services}`, each with its live
  `categoryCode` and derived `options`.
- `PUT /ops/add-products/services/:id` with `{expectedVersion, service}` (no
  version for a new ID) saves the whole definition: every field above except
  `id`, `version`, `categoryCode` and `options`, with unused ones sent as
  `null`. `goLive`, when sent, must be `auto` or `review`; omitted, it keeps
  the service's current policy (a row without one stays without one and reads
  as `review`), and a new service starts at `review`. A stale version is `409 add_products_service_stale`. It audits
  `add_products_service.save` and sends the catalogue-updated inbox notice.
  `active:false` hides a service.

Validation (`src/add-products.js`): every refusal, including a wrong shape
such as `null` where an object belongs, is `400 invalid_template_table` with
the offending `field`.

- The subcategory and its parent category must be active. `express` and every
  Express `planType` must be strings from their lists before any lookup. Keys are lowercase
  `[a-z0-9_]`, unique per axis. At most 200 boxes.
- Options are derived, never stored: one per box, key
  `<row>.<column>[.<extra>]`, label `[extra /] row / column` (a row label used
  twice adds its hint), `axes: {row, column, extra?}`.
- Units: a fixed unit has no choices and no Other. `pack`/`box` carry
  `packQty` 2–10000 and `editable`; `dozen` is a fixed 12.
- An open regular service needs `readyChips` and no `expressReadyMinutes`; an
  open Express service the reverse.
- Express services keep the Express subcategory (`document_printing`,
  `blueprint_cad_plotting`) and map every row and column to Express price rows:
  Documents rows `{tiers:[bw|light|full]}` and columns `{papers:[a4|short|long|a3]}`;
  Plans rows `{planType, tiers}` (`whiteprint` bw/colour, `blue_ink`/`blue_paper`
  blue) and columns `{sizes}` from `20x30, 24x36, 30x40, a2, a1, a0, 36x42`.
  Two boxes may not write the same Express row. An Express table has no extra
  axis. `36x42` is catalogue-only for now: the Express engine, its price-row
  constraint and the client size picker gain it with the Express-from-table
  release, before any save writes it.
- `priceNote.title` may be `null` (one paragraph, no bold title).
- Tabs: the first is the open price table; others stay `soon` this release.

### Seeded services

`npm run seed` appends missing service IDs; a deleted one comes back, as with
every reference row. It never writes `product_templates` beyond the v1 list
above.

**Catalogue revisions** (`src/add-products-revision.js`). The same seed step
brings a revised definition only to rows the seed provably owns:

- a row with `seeded_version` (migration `1796540000000`, additive) is the
  seed's while its `version` still equals it. The seed sets it on every row it
  appends or revises; a staff `PUT` writes a new version and clears it;
- a row without it (written by the first seed, S1) is the seed's only at
  version 1 with no `add_products_service.save` entry in `audit_log`;
- and in both cases the row must still equal, field for field (key order,
  `version` and `seeded_version` ignored), a definition an earlier seed wrote.

Such a row takes this build's definition, its `version` advances by one, and
`seeded_version` records it. Anything staff ever saved, even a save that
restored the seeded content, and anything else unproven is left exactly as it
is and reported. A seed-owned row already equal to this build's definition is
left alone, so a second run changes nothing. The seed logs each update and
each skip:

```
Add products service ap_plans: updated to this build's catalogue (version 1 -> 2).
Add products service ap_brochures: skipped, saved by the team (version 2 kept as it is).
```

Earlier definitions are kept as SHA-256 fingerprints in
`ADD_PRODUCTS_EARLIER_SEEDS`; revision 1 is S1 (gridgo-api#569), whose exact
rows are `tests/fixtures/add-products-services-s1.json`. A later revision
appends the fingerprint of each definition the current build seeds and never
removes one. Only `add_products_services` rows are written: no listing, price,
option, snapshot or v1 template.

| Category | Open | SOON |
| --- | --- | --- |
| Documents & Publications | Document printing (Express documents), ID photos | Booklets, Risograph printing, Binding & hardbound |
| Marketing & Promotional | Flyers, Brochures, Stickers & labels (Per sheet; Per logo tab SOON), Business cards | Posters & standees, Tarpaulins & banners |
| Specialized & Prototyping | Plans (Express plans, `blueprint_cad_plotting`) | — |
| Corporate & Event Merchandise | Shirts (`custom_apparel`) | — |
| Recognition, Awards & Signage | — (category shows SOON) | — |

The CEO's answers of 6 December 2026 (plan questions C1–C12), as seeded in
catalogue revision 2:

- **Q3:** Document printing has two colour rows, `light` "Light colour" and
  `full` "Full colour", each writing its own Express tier. Automatic colour
  detection is kept. Row hints and other copy wait for the updated screen.
- **Q4:** Documents and Plans carry the note "Clients pay these prices. You can
  lower a price in chat anytime. Big jobs above the limit can be talked over in
  chat." (`priceNote.title` `null`). The other services keep the base-price note.
- **Q6:** the Plans A0 column writes both `a0` and `36x42`.
- **Q10:** `goLive` is `auto` on Documents and Plans and `review` elsewhere; the
  global `autoApprove` stays `false`.
- **Q12:** Shirts has the minimum-order control (`{default: 1, word: "shirts"}`);
  ID photos, Documents and Plans have none.
- Unchanged: Stickers per logo SOON (Q11), no PVC service (Q9), Shirts rows
  Plain/Sport/Office. Whole pesos (Q5) is a save rule for the later release. The
  Extras table (Q8) waits for its screen.

### Category card fields

Taxonomy categories gain two optional fields, written by Super Admin through
`POST /taxonomy/categories` and `PATCH /taxonomy/categories/:idOrCode`:
`shortName` (≤ 40 characters, or `null`) and
`addProducts: {subtitle (≤ 120), symbol, sortOrder 0–999} | null`. Invalid values
are `400 invalid_category`. The seed fills them only on a category that has no
such key, so an edit, including `null`, stays. `GET /taxonomy` returns them on
the category like any other field.

### `GET /me/add-products`

Supplier membership required (`401`/`403` otherwise).

```jsonc
{
  "categories": [{"code","name","shortName","subtitle","symbol","sortOrder",
                  "status":"open"|"soon","openCount","soonCount"}],
  "services": [{"id","version","subcategoryCode","categoryCode","status","name",
                "subtitle","symbol","sortOrder","express","tabs","bigOrderLimit",
                "table","units","minimumOrder","readyChips","expressReadyMinutes",
                "options","addedItemIds"}],
  "readyTimes": [/* READY_TIME_CHIPS */]
}
```

- Active categories, ordered by `addProducts.sortOrder` (then taxonomy order);
  `shortName` falls back to `name`. A category with no open service is `soon`.
- Services are active services whose subcategory and live parent category are
  active, ordered by `sortOrder`, each with its live `categoryCode` and derived
  `options` (`[]` for a SOON service). `active` is omitted.
- `addedItemIds` are the shop's own listings saved from that service
  (`templateData.addProductsServiceId`, written by the later save release),
  merged-away rows excluded. Existing v1 or custom listings are not counted;
  nothing converts them.
