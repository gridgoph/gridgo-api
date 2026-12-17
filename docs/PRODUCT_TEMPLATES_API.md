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
Category → Services → Prices → Files → Review. This part only *describes*
the flow. It saves no table and creates or rewrites no listing, price, option,
order or snapshot. Saving a table is part 2, below
([Saving a price table](#saving-a-price-table-v2-body)). Existing responses change only by
additive fields: the settings projection (`GET`/`PATCH /settings`,
`POST /settings/payment-qr`) and settings audit snapshots carry `addProducts`;
taxonomy categories (`GET /taxonomy`, flat and tree, and the category
`POST`/`PATCH` echo) carry `shortName` and `addProducts` once set.

### The switch

The stored switch is `addProducts: {enabled, autoApprove}`; both default
`false` (absent on an older database means off). `enabled` governs every server
behaviour below, and `autoApprove` is read by the save
([Files and save and go live](#files-and-save-and-go-live)).

`GET /settings` (and every other settings projection: `PATCH /settings`,
`POST /settings/payment-qr`) always carries
`addProducts: {enabled, autoApprove, shopFlowEnabled}`:

- `shopFlowEnabled` is the real `enabled` value, for every caller. The shop app
  opens the new flow only when `shopFlowEnabled === true` and keeps the v1 flow
  otherwise (absent means off).
- `enabled` is the real value only for an Operations or Super Admin caller. Every
  other caller reads `enabled: false` whatever the switch says. Shop builds
  released before the 8 December 2026 Add products answers (1.0.623 and
  1.0.633 to 1.0.658) open the flow on `enabled === true` and cannot add a
  product there, and the server cannot tell builds apart, so those builds must
  keep today's add flow.
- `autoApprove` is the real value for every caller.

Super Admin writes the switch through `PATCH /settings`
(`expectedVersion`, `reason`); a partial object keeps the other switch, and
anything other than those two booleans is `400 invalid_add_products_settings`.
A `shopFlowEnabled` key sent back from a read is ignored, so an editor may send
the object it read with `enabled` changed.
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

`goLive` is the per-service go-live rule (CEO answer Q10), read by the save
([Go live](#go-live)). A shop's save of an `auto` service goes live at once only while
the global `addProducts.autoApprove` switch is on; with the switch off (the
default), or for a `review` service, the save enters the price check. A row
without `goLive` (one the team saved before this field existed, which the seed
leaves as it is) is served as `review` on every read (staff list and
`GET /me/add-products`); the stored row is not changed. Staff edits from the dashboard go live at
once, audited (also Q10): [Staff edits of Add products data](#staff-edits-of-add-products-data).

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
  axis. `36x42` is an Express Plans paper since the Express-from-table release
  (S3, migration `1796570000000`) while `addProducts.enabled` is on; the client
  size picker is a client change.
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
| Corporate & Event Merchandise | Shirts (`custom_apparel`) | Jackets (`custom_apparel`) |
| Recognition, Awards & Signage | — (category shows SOON) | — |

The CEO's answers of 6 December 2026 (plan questions C1–C12), as seeded in
catalogue revision 2 (and revision 3 for [gridgo-api#562](https://github.com/gridgoph/gridgo-api/issues/562)
starting `bigOrderLimit` values and Jackets SOON, revision 4 for the Business cards limit of 1,000; see `docs/BIG_ORDERS_API.md`):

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
  Plain/Sport/Office. Whole pesos (Q5) is a save rule (see below). The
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
                  "status":"open"|"soon","openCount","soonCount","serviceLine"}],
  "services": [{"id","version","subcategoryCode","categoryCode","status","name",
                "subtitle","symbol","sortOrder","express","tabs","bigOrderLimit",
                "table","units","minimumOrder","readyChips","expressReadyMinutes",
                "options","serviceLine","addedItemIds","added"}],
  "readyTimes": [/* READY_TIME_CHIPS */]
}
```

- Active categories, ordered by `addProducts.sortOrder` (then taxonomy order);
  `shortName` falls back to `name`. A category with no open service is `soon`.
- Services are active services whose subcategory and live parent category are
  active, ordered by `sortOrder`, each with its live `categoryCode` and derived
  `options` (`[]` for a SOON service). `active` is omitted.
- `addedItemIds` are the shop's own listings saved from that service
  (`templateData.addProductsServiceId`, written by the v2 save below),
  merged-away rows excluded. Existing v1 or custom listings are not counted;
  nothing converts them.
- `added` (server part 4) is the same listings as
  `{id, version, status, holds, review?}` for the Review result: `status` is `live`,
  `in_review` or `held`, and `holds` lists why a held table is not on sale
  ([Holds](#holds)); an `in_review` one says why in `review`
  ([Go live](#go-live)). It is computed from data the route already loads: no
  extra query.
- `serviceLine` (server part 4, review finding F1 on gridgo-supplier#358) says
  whether the shop can save that card, per service and per category:
  `{status, supplierServiceIds}` with `status` `ready` (one line in the
  category: the save uses it), `choose` (several: the save must name one in
  `supplierServiceId`) or `missing` (none: the save is
  `400 template_service_required`). `supplierServiceIds` are the shop's lines
  in the category.

## Saving a price table (v2 body)

Server part 2 of Add products (gridgo-supplier#347, plan PR S2). A shop saves
one service's Price step through the existing template-product routes with a
**v2 body**: one that names `addProductsServiceId` instead of `templateId`.
The table is stored the way template products already are (one required option
group, one option per filled box, the cheapest box as the base price, every
other box as its exact difference), so checkout, the catalogue quote, the
"from" price, the price check and approved snapshots work unchanged. Accepted
files, the all-services save and go live are server part 4
([Files and save and go live](#files-and-save-and-go-live)). Staff edits are
[below](#staff-edits-of-add-products-data). Not here: the Extras table. Express price rows from a
Documents or Plans table are server part 3, below
([Express from the table](#express-from-the-table)).

### The switch

While `addProducts.enabled` is not `true` (absent counts as off), every v2
save is `409 add_products_disabled`: a v2 `POST /me/template-products`, a v2
`POST /me/template-products/preview`, and any `PUT` of a listing saved this
way. A stale `PUT` answers `409 catalog_item_stale` first. Reads keep working,
and so does the read-only per-listing `POST /me/template-products/:id/ready-preview`
with a ready-time chip code: it saves nothing and answers as it does for every
template listing. v1 bodies and every other route answer exactly as before,
whether the switch is on or off; `tests/fixtures/add-products-v1-baseline.json`
holds dev's answers for the v1 calls and the tests compare them byte for byte.

### Calls

| Call | Use |
| --- | --- |
| `POST /me/template-products` | First save of a service. `201 {item}`. A second save of the same service is `409 add_products_service_already_added` with `catalogItemId`; edit that listing instead. |
| `PUT /me/template-products/:id` | Replace the whole table of a listing saved from a service, with `expectedVersion` (stale: `409 catalog_item_stale`). `200 {item}`. A v1 body on such a listing is `409 add_products_body_required`; a v2 body on a v1 listing, or naming another service, is `400 template_change_not_allowed`. |
| `GET /me/template-products/:id` | `{item, prices}` where `prices` is `[{optionKey, priceMinor}]`, exactly the filled boxes, to redraw the grid. |
| `POST /me/template-products/preview` | The same v2 body (plus `itemId` when editing) returns `{item, prices, scheduling, calendar, productionTime}` without saving anything. |
| `POST /ops/shops/:supplierId/template-products` (and its `PUT …/:id`) | Operations and Super Admin save the shop's table with the same body plus a required `reason`; live at once. See [Staff edits of Add products data](#staff-edits-of-add-products-data). |

Flyers (a pack unit with a minimum):

```jsonc
{
  "addProductsServiceId": "ap_flyers",
  "supplierServiceId": "svc_…",          // optional: your one service line for the category
  "expectedVersion": 3,                   // PUT only
  "prices": [{ "optionKey": "a5.two_sides", "priceMinor": 65000 }],
  "unit": { "code": "pack", "packQty": 100 },   // optional: the service default
  "minimumOrder": { "pieces": 100 },      // optional; only on a service with minimumOrder
  "readyTime": "2_3_days"
}
```

Plans (a fixed unit, a renamed row, Express minutes):

```jsonc
{
  "addProductsServiceId": "ap_plans",
  "prices": [{ "optionKey": "blue_paper.a1_24x36", "priceMinor": 6000 }],
  "rowNames": { "blue_paper": "Blueprint" },    // optional; renamable rows only
  "readyTime": 60
}
```

No other field is accepted (`400 invalid_template_request` with `field`).

- **`prices`**: only the filled boxes. An empty box is simply not sent and is
  never created, so it cannot be ordered. `optionKey` is a key from the
  service's `options` in `GET /me/add-products` (`<row>.<column>[.<extra>]`);
  each box at most once (`400 invalid_template_options`). 1 to 200 entries:
  none is `400 template_price_required`, more than 200 is
  `400 template_price_limit`. `priceMinor` is a positive integer
  (`template_price_required`) in **whole pesos** (`priceMinor % 100 === 0`,
  else `400 template_price_whole_pesos`; CEO Q5). Whole pesos is a v2 rule
  only; v1 saves still take centavos. Errors carry `field`, e.g.
  `prices[2].priceMinor`.
- **`unit`**: `{code, packQty?, customName?}`, one for the whole table
  (`400 invalid_template_unit` with `field` otherwise). `code` is the
  service's `units.fixed`, one of its `units.choices` codes, or `other` where
  `units.allowOther`.
  - `page` is priced per page; `sheet`, `pc`, `set`, `shirt` per unit.
  - `pack`/`box` are per pack: `packQty` 2–10000 where the choice is
    `editable` (default: the choice's `packQty`), else exactly the choice's
    `packQty`. `dozen` is always 12.
  - `other`: `customName` (1–20 characters after trimming, plain text with no
    control characters) is the noun;
    with `packQty` (2–10000) it is a pack of that count ("ream" of 500),
    without it a single unit ("roll").
  - The noun is stored as the listing's `unitName` (`pack`, `box`, `ream`, …).
  Changing the unit keeps the typed numbers and changes what they mean.
- **`minimumOrder`**: `{pieces}`, counted in single pieces (sheets for
  Stickers, shirts for Shirts), even when the unit is a pack. It is stored as
  whole packs, rounded up (`ceil(pieces / packQty)`), because checkout counts
  ordered units; the stored value reads back as `minimumOrderPieces` (150
  pieces with packs of 100 is stored as 2 packs and reads back as 200).
  The limit is on the rounded value: at most 100000 pieces once rounded up to
  whole packs (100000 with packs of 9999 would be 109989 and is refused;
  99990 is 10 packs). So every `minimumOrderPieces` the server returns can be
  sent back unchanged with the same unit and stores the same packs. Step the
  control by the pack size to avoid the rounding. Omitted or `null`:
  no minimum. Sending one to a service whose `minimumOrder` is `null` (ID
  photos, Document printing, Plans) is `400 invalid_template_request`,
  `field: "minimumOrder"`.
- **`rowNames`**: what the shop calls a row, only on rows with
  `renamable: true` (Plans). Up to 30 characters after trimming, plain text
  with no control characters; `""` or `null` clears it.
  The option label becomes `"<name> (<type>) / <column>"`, e.g.
  `"Blueprint (Blue paper) / A1"`; a type whose label repeats keeps its hint
  (`"Xerox (Whiteprint, B&W lines) / A1"`). A rename changes option labels, so
  like any table save it goes through the price check before clients see it.
- **`readyTime`**: required; the server has no default. A regular service
  takes one of its `readyChips.choices` codes. An Express service (Document
  printing, Plans) takes one of its `expressReadyMinutes.choices` (a number of
  minutes, e.g. `15`) or `"same_day"` where `sameDay` is `true`. Anything else
  is `400 invalid_ready_time`. The app pre-selects `readyChips.default` or
  `expressReadyMinutes.default`; a screen that draws no ready-time control
  (Stickers per sheet has one chip, `next_day`) sends that default.
- **`supplierServiceId`**: optional. The app reads the shop's lines from
  `GET /me/supplier-services` (each has `categoryCode` and `state`); the
  eligible ones are those whose category is the service's `categoryCode` in
  `GET /me/add-products`. Omitted, the server uses the shop's one line in that
  category. With none, with several (even one live and one draft), or with a
  line in another category the save is `400 template_service_required`
  (`field: "supplierServiceId"`); with several the app must send one. Whether
  the app asks the shop to pick is a screen decision still open.
  A table can be saved on a draft or suspended line, and even approved, but it
  is not sold until the line is live (the ordinary `service_not_live` hold).

Other refusals: an unknown or hidden service (or one whose subcategory or
category is inactive) is `404 add_products_service_not_found`; a SOON service is
`409 add_products_service_not_open`; a suspended listing is
`409 listing_suspended`. A box name that a listing could not store (over 100
characters, or equal to another box's once case and accents are folded, as a
long row name can make it, e.g. "İpek" and "ipek") is
`400 template_option_label_invalid` with `optionKey` and `reason`
(`too_long` | `duplicate`), on preview and on save alike. The fold is at least
as strict as the database's `lower(label)` index; if the database still refuses
a label, the save answers the same 400 (with `reason`, without `optionKey`),
never a 500. Operations cannot define such a table:
`PUT /ops/add-products/services/:id` checks every composed box name and
answers `400 invalid_template_table`, `field: "table"`.

### What a save writes

Only the listing being saved; no other listing is converted, rewritten or
re-snapshotted.

- The listing takes the service's subcategory, name and subtitle (as its
  description); `fileFormatMode` starts `inherit` (the shop's service-line
  formats) and a later edit leaves files alone. It has no photo step, so it
  needs no photo to go live. A regular service leaves `express` as it is
  (false on a new listing); Document printing and Plans write their Express
  prices ([Express from the table](#express-from-the-table)).
- **Documents and Plans are Express-only** (CEO Q7). A table saved from an
  Express service records `template.addProductsExpress` (`documents` or
  `plans`) and is never sold as a regular order, however it is approved: the
  regular catalogue, shop pages, quotes, carts, matching and checkout treat it
  as not public (blocker `express_only`; checkout answers
  `409 catalog_item_stale` for a line already in a cart). It sells on Express
  only, from the price rows its table writes. A table saved before that
  release has none and stays off the Express map until the shop saves it again.
  Existing regular Documents and Plans listings are untouched. Only the
  classification stored at the shop's save counts: a later Operations edit of
  the service never changes whether a saved listing sells as Express or regular
  until the shop saves it again, and a listing with no stored classification is
  regular. (Boxes no longer on the table stop selling either way:
  [Prices no longer on the table](#prices-no-longer-on-the-table).)
- One required option group holds one option per filled box, in table order.
  An option keeps its ID while its box stays filled; a cleared box removes its
  option, and orders already placed keep their frozen lines. Each option's
  `specBinding` is `{fieldCode: "add_products_box", value: <optionKey>,
  axes: {row, column, extra?}}`, so a client can draw row and column controls.
  When the service's names change (even two boxes swapping names), the shop's
  next save renames the options in place, in one transaction, keeping their IDs
  and every cart line that points at them.
  Extras (addon groups) on the listing are kept.
- Review follows today's template rule: a new listing is `pending` and enters
  the price check; every shop save of an existing one reopens it, while an
  approved version keeps selling until staff decide. `unitName` is
  review-sensitive like the pricing unit and pack size.
- `template` (shop and staff) carries `addProductsServiceId`,
  `addProductsServiceVersion`, `addProductsUnit` (the unit as sent, with its
  resolved `packQty`), `readyTime`, `rowNames`, the table layout as saved, and
  the usual `managed`, `priceOnly`, `shopConfirmed` and `priceCheck`.
- Audit `template_product.save` (detail `addProductsServiceId`, `unitName`,
  `priceCheck`) and the usual price-check inbox notice.

### Express from the table

Server part 3 (plan PR S3). A save of a service with `express: "documents"`
or `"plans"` (Document printing, Plans) also writes **that listing's** Express
price rows from the same boxes, so the table is the one place a shop enters
them. Engine side: `docs/EXPRESS_API.md#express-prices-from-an-add-products-table`.
While `addProducts.enabled` is off the save is refused, nothing is written,
and Express answers as before: a table listing (even one approved with Express
rows while the switch was on) takes no part in Express, so a shop with only a
table listing is off Express until the switch is on again; nothing is
rewritten either way.

| Box | Express price row |
| --- | --- |
| Documents B&W / Light colour / Full colour, column A4, Short, Long, A3 | `expressPricing[<paper>].bw / .light / .full` |
| Plans Whiteprint B&W lines / colour lines | `expressPricing.plans.whiteprint[<size>].bw / .colour` |
| Plans Blue ink / Blue paper | `expressPricing.plans.blue_ink / blue_paper[<size>].blue` |
| Plans column A2, A1, 30×40, A0 | sizes `a2`+`20x30`, `a1`+`24x36`, `30x40`, `a0`+`36x42` |

- Only filled boxes are written; every save replaces the listing's rows, so a
  box cleared on the next save withdraws exactly that Express offer and nothing
  else. A paper with no filled box (A3 included) is not offered. A prepared
  document needs a box for each tier its pages print in, and only those (a
  light-only file needs only Light colour); before its pages are prepared a
  colour file needs Full colour and a black-and-white one B&W. An empty box is
  never priced from another tier.
  A save needs at least one box (`400 template_price_required`), so to stop
  Express altogether the shop hides the product.
- The save also sets `express: true` and every print layout (`printLayouts`,
  as an Ask price listing has), and records `template.expressBoxes`
  (`{<optionKey>: {papers, tiers} | {planType, sizes, tiers}}`): which Express
  rows each box writes, as saved, so a later Operations edit of the service
  never changes what the saved listing sells until the shop saves again, except
  that a box no longer on the table stops selling
  ([Prices no longer on the table](#prices-no-longer-on-the-table)).
  The shop's and staff item carry `expressPricing`; the audit
  `template_product.save` detail carries it too.
- **Express ready time.** `readyTime` minutes (Documents 15/30/60/120, Plans
  30/60/120) are the listing's production time, counted from acceptance within
  the shop's hours. The Express map's `readyAt` shows it. Plans `same_day`
  means ready before the shop closes today (CEO Q3): see
  [Same day on Plans](#same-day-on-plans).
- **What goes live, and when.** Express prices follow today's rule for any
  `expressPricing` change: they go live when Operations approves the listing in
  the price check; until then clients get the approved prices (none, for a new
  listing). The ready time is live at save, as for every listing. A suspended
  or draft service line, a hidden or taken-down listing, or an account hold
  keeps the listing off Express as for every listing. With
  `addProducts.autoApprove` on, Document printing and Plans (`goLive: auto`)
  are approved at save ([Go live](#go-live)). For the Review screen ("Goes
  live on the Express map"): show the saved boxes
  (`GET /me/template-products/:id` `prices`), the `template.readyTime`, and the
  save's `status` (`live`, `in_review` or `held` with its holds).
- **A shop with an older Express listing for the same product** (hand-entered
  prices, an Ask price answer or a signup listing) keeps it exactly as it is:
  the first save creates a separate listing and nothing converts, rewrites or
  re-prices the older one. On Express the table comes first (decided 6 Dec
  2026). Each file is priced by exactly one listing, and every page charge of that file comes from that listing. The table listing prices a file when its approved table covers everything the file needs (its paper and every tier actually present in the print; for Plans its type, ink and size); otherwise the shop's older listing prices the whole file if it alone can; otherwise the shop is not offered for that file. An order with several files chooses per file, as for a shop's older listings before this release, so two files of one order may come from two listings of the same shop; that is by design. So a print the table cannot price is still offered at the
  older listing's price if it has one, until the shop hides that listing (or
  the app's Replace step exists).
- No deploy, migration or seed writes any of this: Express rows appear only
  when a shop saves its own table, and only for that shop's listing.

## Files and save and go live

Server part 4 of Add products (gridgo-supplier#347, plan PR S4). Both routes
below are owner-only (a Manager is `403` as on other unlisted shop routes),
need a supplier membership, and answer `409 add_products_disabled` before
reading the body while `addProducts.enabled` is not `true`. Every other route
answers as before with the switch off.

### Files you accept: `PUT /me/accepted-formats`

"Same for all my services": one set of file types and links for every one of
the shop's service lines.

```jsonc
{
  "formatCodes": ["pdf", "docx", "canva_link"],     // active accepted-file-format codes, 1 or more
  "expectedVersions": {"<supplierServiceId>": 3},   // every one of the shop's lines, each at its current version
  "items": [{"id": "<catalogItemId>", "expectedVersion": 4}]   // optional
}
```

- Every line gets exactly `formatCodes`, its version is bumped and audited
  (`supplier_service.formats_update`, detail `addProducts: "same_for_all"`).
- A listing with its own files (`fileFormatMode: "override"`) keeps them. Only
  a listing the shop names in `items` (one of its own Add products listings)
  leaves its own files for the lines' set: `fileFormatMode` becomes
  `inherit`, `template.filesMode` `same_for_all`, its version is bumped,
  audited (`catalog_item.formats_update`) and, as on the per-listing route, a
  change to its checked files reopens its price check. Any other listing named
  is `404 catalog_item_not_found`; none is ever changed without being named.
- A missing, extra or out-of-date line version is `409 supplier_services_stale`
  with `currentVersions`; a stale item `409 catalog_item_stale` with `field`
  `items[i].expectedVersion` and `currentVersion`. A shop with no line is
  `409 template_service_required`. An unknown format is
  `400 invalid_file_format`.
- `200 {acceptedFormats, services: [{id, categoryCode, state, version,
  acceptedFormats}], items: [<shop item>]}`.

### Save every service: `POST /me/add-products/save`

```jsonc
{
  "acceptedFormats": {"formatCodes": [...], "expectedVersions": {...}},  // optional; no "items"
  "services": [ /* 1 to 20 v2 bodies (see Calls above), plus: */
    {"addProductsServiceId": "ap_flyers", "readyTime": "2_3_days", "prices": [...],
     "expectedVersion": 3,                                   // required when the shop already has this table
     "files": {"mode": "same_for_all"} | {"mode": "just_this", "formatCodes": ["pdf"]}}  // optional
  ]
}
```

- One transaction: `acceptedFormats` first (so each table is checked with the
  files it will take), then each service in order through the single-service
  save (same validation, same writes, same audit and price-check notices).
  The first refusal fails the whole save and nothing is written. The refusal
  keeps its usual `error` and adds `serviceIndex`, `addProductsServiceId`,
  `field` (`services[i].<field>`) and `step`: `services` (no or ambiguous
  service line, unknown or SOON service), `files`, `ready_time` or `prices`,
  so the app can send the shop to that step. An `acceptedFormats` refusal has
  `step: "files"` and `field` `acceptedFormats.<field>`.
- A service the shop already saved updates that listing (never a second one)
  and needs its `expectedVersion`: missing is `400 expected_version_required`,
  stale `409 catalog_item_stale` with `currentVersion`. An `expectedVersion`
  for a table that does not exist is `409 catalog_item_stale`. The same service
  twice is `400 invalid_template_request`.
- `files` sets this listing's files: `same_for_all` takes the lines' set
  (`fileFormatMode: inherit`), `just_this` stores its own (`override`). It is
  recorded as `template.filesMode`; omitted, a later save keeps the earlier
  choice and files.
- `200 {items: [{addProductsServiceId, status, holds, review?, item}], acceptedFormats}`
  with `acceptedFormats` `{formatCodes, services}` or `null`.

### Go live

Per report section 3.10 and CEO Q10. With `addProducts.autoApprove` on, a
save of a `goLive: auto` service (Document printing, Plans) is approved at
once, on this save route and on the single-service save alike (a preview never
is): `reviewStatus` `approved`, no approved snapshot left behind,
`template.priceCheck.autoApproved: true`, audit
`catalog_item.add_products_auto_live` (actor the shop; detail
`addProductsServiceId`, `version`, and `expressPricing` for an Express table),
a `catalog_review_decided` inbox notice to every Operations and Super Admin
membership, and a `template_product_live` notice to the shop. With the switch
off, or for a `review` service, the save enters the price check as before.

**Auto-approve covers the saved price table only** (firstmate decision of
6 December 2026). It covers what the table save writes: prices, unit,
minimum, its option group, Express rows, and the files when this save sends
`files`. It never carries an unreviewed ordinary-editor change to approved. A
listing with such a change pending against its approved version (or, never
approved, present at all): `photos`, `extras` (option groups other than the
table's own), `rush` (rush tiers) or `files` (its own files, unless this save
sends `files`), is not approved at save. The save enters the price check
exactly as with auto-approve off, and its approved version keeps selling
until staff decide. The save's item and `GET /me/add-products` `added[]` then
answer `status: "in_review"` with
`review: {code: "other_changes_pending", changes, message}`, and the price-check
notice to the shop, Operations and Super Admin says the new prices wait
together with those changes. Any other `in_review` answers
`review: {code: "price_check", message}`. The changes are looked for only on a
save that would otherwise go live at once, recorded at that save
(`template.waitingWith`) and cleared by the next save or by Operations' review
decision. They are compared in a canonical form (keys sorted at every level),
so an unchanged approved photo, Extra, rush tier or file read back from
PostgreSQL never counts as a change.

A save never changes an order already placed: orders keep their frozen lines
and prices.

### Holds

Existing holds still apply either way. An auto-approved table that is held is
approved but not on sale; it goes on sale the moment the hold clears, with no
further check. The save's `status`/`holds` and `GET /me/add-products`
`added[]` say so, each hold as `{code, message}` the app can show (a take-down
also carries the staff `reason`):

| `code` | When | Clears when |
| --- | --- | --- |
| `service_suspended` | the listing's service line is suspended | the line is restored |
| `service_not_live` | the line is draft, pending or withdrawn | the line is live |
| `shop_suspended` | the shop's approval case is suspended or rejected | the shop is restored |
| `listing_taken_down` | staff took the listing down | restored and turned on by the shop |
| `item_inactive` | the listing is turned off | the shop turns it on |
| `supplier_not_approved`, `verification_deadline`, `verification_recovery`, `payout_qr`, … | the shop's verification is not finished (`docs/SUPPLIER_VERIFICATION_API.md`) | verification allows selling |

Any other public blocker of the listing is listed with a general setup
message. Open hours, missed-job and payment pauses are not holds. An account
hold refuses every call of the shop (`403 account_suspended`), so it cannot
save. With a hold the staff notice reads "Prices approved without a check,
held" and names the holds; the shop's reads "Your prices are approved, on
hold" with the first hold's message. A taken-down listing still refuses a
save (`409 listing_suspended`).

### Same day on Plans

`readyTime: "same_day"` on Plans is stored as its own value, distinct from
2 hours: the listing keeps the two-hour production time and the new
`readyByClose: true` (column `supplier_catalog_items.ready_by_close`). It means
ready before the shop closes today (CEO Q3). Express offers the listing only
when the two-hour same-day finish, counted from now in the shop's own hours
(schedule, closures and same-day extension) with its queue and capacity, ends
by the shop's last closing today. GRIDGO's review calendar and the client
promise allowance do not apply to it (every other ready time keeps the
allowance; an accept-first send replaces the review calendar with an
elapsed accept-and-pay allowance, see `EXPRESS_API.md`); the ready time shown (`readyAt`, the draft's `shop.readyAt`)
and the order's `readyBy`/`promiseBy` are then that closing time. Too near
closing, closed, or a closed day: the shop is not offered for that file
(`409 express_same_day_unavailable` if a draft or send is made anyway). A shop
with no hours of its own uses the default hours (08:00 to 18:00, Monday to
Saturday). Delivery and pickup are offered alike by day; riders' hours bind a
night delivery only, as for every daytime Express listing. A ready time the
shop chooses in the ordinary editor (even 2 hours, which stores the same
minutes; the shop app sends one only when the shop touches it) or the bulk
ready-time route ends Same day; a rename or other edit keeps it. Engine side: `docs/EXPRESS_API.md#same-day-on-plans`.

Storage: migration `1796580000000` adds the nullable `ready_by_close` (true or
null) and writes no row.

### The ordinary editor and a saved table

Only the v2 save changes a table's grid. On a listing saved from a service the
ordinary listing routes (Owner and Manager alike, switch on or off) answer
`409 add_products_table_owned` before any other check when they would change:

- the item's `basePriceMinor`, `pricingUnit`, `packageQty`, `unitName`,
  `minimumOrderQuantity`, measurement minimums, `printerMaxWidthFeet`,
  `subcategoryCode`, `supplierServiceId`, colour pricing, `express`,
  `printLayouts`, `expressPricing` or `priceTiers`. A change is refused, not a
  presence: the released app's full editor sends all of these on every save
  (a rename included), so on `PATCH /me/catalog-items/:id` a field equal to the
  listing's current value (as stored, or as the shop's own item shows it;
  `null`, absent and an empty list are equal, as are `false` and absent for the
  switches) is accepted and ignored. Only a value that differs is refused;
- any option group or option (`/me/catalog-items/:id/option-groups…`,
  `/me/catalog-option-groups/…`).

The same routes still change the name, description, visibility (`active`),
photos, accepted files, prep steps, ready time and rush (`speedTiers`).

### Prices no longer on the table

Decided 8 December 2026 (gridgo-supplier#347, answer 2). A saved box is
**no longer on the table** when the listing's service, as it stands now, cannot
show it: Operations (or a seed revision) removed its row, column or sheet size,
or the service is hidden (`active: false`), back to SOON, or has no table. This
is the shop app's rule: a saved `optionKey` that is not one of the current
table's `<row>.<column>[.<extra>]` keys.

- **Clients never see, match on or pay such a box.** Every client read goes
  through the approved catalogue view, which drops the box's option, so the
  listing, shop pages, "from" price, quotes, carts, matching and checkout (a
  cart line already on it is refused like any withdrawn option) all skip it.
  On an Express table it also drops the Express rows that box wrote: the map,
  cards, drafts and checkout offer only the other boxes.
- **The client copy of the listing shows only kept boxes.** On a listing with
  a hidden box, its `table` drops the rows, columns and sheet sizes the
  service no longer has (a listing with no hidden box keeps its saved table,
  where a removed row it never priced shows empty, as before). When the
  cheapest box was dropped, `basePriceMinor` and `clientBasePriceMinor` show
  the cheapest kept box and each box option's `priceModifierMinor` and
  `clientPriceModifierMinor` are lowered by the same amount, so base plus
  modifier (what the client pays) is unchanged. Shop and staff reads keep the
  saved base and table.
- **A basket holding a line on such a box still reads.** `GET /me/carts/:id`
  and the line write responses show the line with `unavailable: {code:
  "option_not_available", optionIds}`, no price, and a `catalog_item_stale`
  quote reason; adding or updating a line to the box and checkout answer
  `400 invalid_catalog_options`, and `DELETE` of the line removes it
  (`docs/ORDER_MATCH_API.md`).
- **A listing with no box left reads as unavailable**, not priced: not on the
  catalogue (`404`), shop pages, matches or the Express map (its option group
  is empty).
- **The shop keeps every saved price.** `GET /me/template-products/:id`
  `prices`, `/me/catalog-items` and staff reads are unchanged, so the app can
  show "No longer on the table: … Contact GRIDGO support to change these
  prices." The next table save drops the box (the app does not send it); if
  Operations puts the row or column back first, the box sells again.
- Nothing is rewritten: no option, price, Express row or snapshot changes, and
  orders already placed keep their frozen lines. Extras (addon groups) and
  other listings are never affected.
- Each catalogue read of an Add products listing loads its service row in the
  same query, so a scoped read never judges a box without its table.

### Staff edits of Add products data

CEO Q10 (gridgo-supplier#347): staff edits from the dashboard go live at once
and are audited. Three routes, for `ops_admin` and `super_admin` memberships
only (anyone else `403 forbidden`, a shop included; no session `401`). Each
answers `409 add_products_disabled` while `addProducts.enabled` is not `true`,
needs a `reason` (trimmed, 1–2,000 characters: `400 reason_required` /
`400 reason_too_long`) and otherwise takes exactly the shop's own body and
refusals (same codes, fields and statuses), with nothing written on a refusal.

| Call | Body | Answer |
| --- | --- | --- |
| `POST /ops/shops/:supplierId/template-products` | The shop's v2 body ([Calls](#calls)) plus `reason`. | `201 {item, result}` |
| `PUT /ops/shops/:supplierId/template-products/:id` | The shop's v2 body with `expectedVersion`, plus `reason`. | `200 {item, result}` |
| `PUT /ops/shops/:supplierId/accepted-formats` | The shop's [Files you accept](#files-you-accept-put-meaccepted-formats) body (`formatCodes`, `expectedVersions`, optional `items`) plus `reason`. | `200 {acceptedFormats, services, items}` |

- `item` is the staff item; `result` is the shop's Review result
  (`{status: "live" | "held", holds}`): a staff save is approved at once
  (`reviewStatus: approved`, `reviewedBy` the staff user, no price check,
  `template.priceCheck.staffEdited: true`) whatever `goLive` or
  `addProducts.autoApprove` say; a hold (suspended line or shop, take-down)
  still keeps it off sale.
- A staff save never approves a change it does not own. A listing with a
  pending change from the ordinary editor (photos, Extras, rush prices, its own
  files unless this save sets `files`) is
  `409 add_products_staff_edit_pending_review` with `catalogItemId` and
  `changes`; decide that review first. An approved listing has nothing
  pending: its photos, Extras and own files stay as they are and the edit goes live. A listing that waits only for the price
  check of the shop's own table can be edited, and the staff table replaces it.
  On the accepted-formats route a named `items[i]` listing that is not approved
  is the same `409` with `field` `items[i].id`.
- Audit: `template_product.staff_edit` (detail `reason`, `supplierId`,
  `addProductsServiceId`, `created`, `version`, `before`, `after`, where
  `before`/`after` hold `prices` by option key, `unit`, `minimumOrderQuantity`,
  `rowNames`, `readyTime`, `readyByClose`, `supplierServiceId`, `files`,
  `expressPricing`, `reviewStatus`; `before` is `null` on a create). Staff
  accepted formats write the usual `supplier_service.formats_update` and
  `catalog_item.formats_update` rows with `reason`, `staff: true`,
  `supplierId`, `before` and `after`. The shop's own routes write exactly what
  they wrote before.
- Notice: one inbox row of type `add_products_staff_edit` to the
  shop and to every Operations and Super Admin membership, body
  `Reason: {reason}`, with `catalogItemId` on a table edit. The shop's title is
  "GRIDGO changed your {service} prices" ("GRIDGO added …" on a create,
  "GRIDGO changed the files you accept" on the formats route); staff read the
  same about "a shop" ("GRIDGO changed a shop's {service} prices", "GRIDGO
  changed the files a shop accepts").
- To redraw a shop's table, read the listing (`GET /ops/catalog/items/:id`):
  `table` is its layout and each option of its spec group carries its
  box in `specBinding.value` (`<row>.<column>[.<extra>]`) and its price as
  `basePriceMinor + priceModifierMinor`.

### New fields on the listing

Present only on listings saved through Add products; every other listing
answers as before. On the client catalogue item (`publicCatalogItem`: `GET /catalog/items/:id`, the
shop pages and full cart lines), the shop's own item (`/me/catalog-items`, `/me/template-products/:id`)
and the staff item (`/ops/catalog/items/:id`, review queue):

```jsonc
{
  "unitName": "pack",              // page | sheet | pc | pack | box | set | shirt | dozen | the shop's own word
  "minimumOrderPieces": 200,       // minimumOrderQuantity × packageQty for a pack, else minimumOrderQuantity; null when none
  "table": {                        // null on the shop's list rows, which omit the layout
    "rowHeader": "Size",
    "rows": [{ "key": "a6", "label": "A6", "hint": "postcard size", "shopName": null }],
    "columns": [{ "key": "one_side", "label": "One side", "hint": null }],
    "extraAxis": null               // or {key, label, values:[{key,label,hint}]} (Stickers sheet size)
  }
}
```

The table is the layout saved with the listing (clients see the approved one),
with the shop's row names in `shopName`. `pricingUnit`, `packageQty`,
`minimumOrderQuantity` and the "from" price keep their meaning; quotes still
come from `POST /me/catalog-quotes` with `optionIds`, and a quote's quantity
is in units (packs for a pack unit). Older clients ignore the new fields.

Storage: migration `1796560000000` adds the nullable
`supplier_catalog_items.unit_name` (1–20 characters) and writes no row; an
older binary's upsert does not list it and leaves it as it is.
