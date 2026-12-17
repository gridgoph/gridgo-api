/**
 * Saving a shop's Add products price table (gridgo-supplier#347, server PR S2).
 *
 * A v2 body on `POST /me/template-products` (and the shop's `PUT` of a listing
 * it saved this way) names an Add products service instead of a v1 template.
 * The table is stored the way template products already are: one required
 * option group with one option per filled box, the cheapest box as the base
 * price and every other box as its difference. An empty box is never created,
 * so it cannot be ordered. Option keys are stable (`<row>.<column>[.<extra>]`)
 * and every option carries its axes in `specBinding.axes`.
 *
 * Only the listing being saved is written. Nothing converts, rewrites or
 * re-snapshots another listing. The save goes through today's template review
 * rules: a new listing starts pending, and every shop save of an existing one
 * reopens the price check while its approved version keeps selling. A
 * Documents or Plans table also writes the listing's Express price rows from
 * the same boxes (S3, src/add-products-express.js); they go live with the
 * listing's approval. A staff edit (`args.staffEdit`, from
 * src/add-products-staff.js) passes the same checks and goes live at once.
 *
 * Contract: docs/PRODUCT_TEMPLATES_API.md#saving-a-price-table-v2-body.
 */
import { OPTION_LABEL_MAX, addProductsSettings, derivedOptions, liveCategoryCode, optionLabelProblem, shopServiceLines } from "./add-products.js";
import { fail, templateNotice } from "./product-template-common.js";
import { READY_TIME_CHIPS } from "./product-template-data.js";
import { productionTimeFields } from "./production-time.js";
import { shopProductionDayMinutes } from "./production-days.js";
import { manilaDay } from "./shop-availability.js";
import { bumpVersion } from "./supplier-catalog.js";
import { startListingReview, listingSnapshot, retainApprovedPhotos } from "./catalog-review-state.js";
import { addProductsHolds, changeName, otherPendingChanges } from "./add-products-holds.js";
import { privilegedAdminMemberships, queueInvalidate } from "./notifications.js";
import { expressBoxes, expressPricingFromTable, tableExpressFields } from "./add-products-express.js";
import { addProductsAuditView, staffEditNotice } from "./add-products-staff.js";

export const ADD_PRODUCTS_MAX_PRICES = 200;
const BODY_FIELDS = ["addProductsServiceId", "supplierServiceId", "expectedVersion", "prices", "unit", "minimumOrder", "rowNames", "readyTime", "files"];
const PACK_CODES = ["pack", "box", "dozen"];
const MAX_PACK_QTY = 10000;
const MAX_MINIMUM_PIECES = 100000;
const UNIT_NAME_MAX = 20;
const ROW_NAME_MAX = 30;
// One line of plain text: no C0 or C1 control characters (NUL cannot be stored).
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const invalid = (code, message, field, status = 400) => fail(code, message, status, field ? { field } : {});
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** A body is v2 when it names an Add products service. */
export const isAddProductsBody = (body) => isObject(body) && Object.hasOwn(body, "addProductsServiceId");
/** A listing is v2 when it was saved from an Add products service. */
export const isAddProductsItem = (item) => Boolean(item?.templateData?.addProductsServiceId);

/** Every v2 call is refused while `addProducts.enabled` is off. */
export function assertAddProductsEnabled(store) {
  if (addProductsSettings(store.settings).enabled !== true)
    fail("add_products_disabled", "Add products is not open yet. Use the current product screens.", 409);
}

function serviceFor(store, serviceId) {
  if (typeof serviceId !== "string" || !serviceId)
    invalid("add_products_service_not_found", "Choose an Add products service.", "addProductsServiceId", 404);
  const service = (store.addProductsServices || []).find((s) => s.id === serviceId);
  if (!service || service.active === false || !liveCategoryCode(store.taxonomy, service.subcategoryCode))
    invalid("add_products_service_not_found", "Choose an Add products service.", "addProductsServiceId", 404);
  if (service.status !== "open" || !service.table || !service.units)
    invalid("add_products_service_not_open", "This service is not open yet.", "addProductsServiceId", 409);
  return service;
}

/** Option labels with the shop's row names: "Blueprint (Blue paper) / A1". */
export function tableOptions(table, rowNames = {}) {
  const repeated = new Set(table.rows.filter((r, i) => table.rows.findIndex((o) => o.label === r.label) !== i).map((r) => r.label));
  const rowLabel = (row) => {
    const type = repeated.has(row.label) && row.hint ? [row.label, row.hint] : [row.label];
    return rowNames[row.key] ? `${rowNames[row.key]} (${type.join(", ")})` : type.length === 2 ? `${type[0]} (${type[1]})` : type[0];
  };
  const rows = new Map(table.rows.map((r) => [r.key, r]));
  const columns = new Map(table.columns.map((c) => [c.key, c]));
  const extras = new Map((table.extraAxis?.values || []).map((v) => [v.key, v]));
  return derivedOptions(table).map((option) => ({
    ...option,
    label: [extras.get(option.axes.extra)?.label, rowLabel(rows.get(option.axes.row)), columns.get(option.axes.column).label].filter(Boolean).join(" / "),
  }));
}

function parseRowNames(service, value) {
  if (value == null) return {};
  if (!isObject(value)) invalid("invalid_template_request", "Send row names as an object of row key to name.", "rowNames");
  const names = {};
  for (const [key, raw] of Object.entries(value)) {
    const row = service.table.rows.find((r) => r.key === key);
    if (!row || row.renamable !== true) invalid("invalid_template_request", "Only the rows marked renamable take your own name.", `rowNames.${key}`);
    if (raw == null || raw === "") continue;
    if (typeof raw !== "string" || !raw.trim() || raw.trim().length > ROW_NAME_MAX || CONTROL.test(raw))
      invalid("invalid_template_request", `Use a name of up to ${ROW_NAME_MAX} characters.`, `rowNames.${key}`);
    names[key] = raw.trim();
  }
  return names;
}

function parsePrices(options, prices) {
  if (!Array.isArray(prices) || !prices.length) invalid("template_price_required", "Fill at least one price box.", "prices");
  if (prices.length > ADD_PRODUCTS_MAX_PRICES)
    invalid("template_price_limit", `A table holds at most ${ADD_PRODUCTS_MAX_PRICES} prices.`, "prices");
  const seen = new Set();
  return prices.map((row, i) => {
    const field = `prices[${i}]`;
    if (!isObject(row) || Object.keys(row).some((k) => !["optionKey", "priceMinor"].includes(k)))
      invalid("invalid_template_request", "Send each box as {optionKey, priceMinor}.", field);
    const option = options.find((o) => o.key === row.optionKey);
    if (!option || seen.has(option.key)) invalid("invalid_template_options", "Price each box of this table once.", `${field}.optionKey`);
    seen.add(option.key);
    if (!Number.isSafeInteger(row.priceMinor) || row.priceMinor <= 0)
      invalid("template_price_required", "Enter a price greater than zero, or leave the box empty.", `${field}.priceMinor`);
    // Whole pesos (CEO Q5): a v2 rule only; v1 template saves are unchanged.
    if (row.priceMinor % 100 !== 0) invalid("template_price_whole_pesos", "Use whole pesos.", `${field}.priceMinor`);
    return { optionKey: option.key, label: option.label, axes: option.axes, priceMinor: row.priceMinor };
  });
}

/**
 * The unit the table is priced per. Returns the stored arithmetic
 * (`pricingUnit`, `packageQty`), the noun (`unitName`) and the choice as sent
 * back to the app (`choice`).
 */
function parseUnit(service, value) {
  const units = service.units;
  const choices = units.fixed ? [{ code: units.fixed }] : units.choices;
  const unit = value == null ? { code: units.default } : value;
  if (!isObject(unit) || Object.keys(unit).some((k) => !["code", "packQty", "customName"].includes(k)))
    invalid("invalid_template_unit", "Send the unit as {code, packQty?, customName?}.", "unit");
  if (unit.code === "other") {
    if (units.fixed || units.allowOther !== true) invalid("invalid_template_unit", "This service has no Other unit.", "unit.code");
    const name = typeof unit.customName === "string" ? unit.customName.trim() : "";
    if (!name || name.length > UNIT_NAME_MAX || CONTROL.test(unit.customName))
      invalid("invalid_template_unit", `Name your unit in up to ${UNIT_NAME_MAX} characters.`, "unit.customName");
    if (unit.packQty != null && (!Number.isSafeInteger(unit.packQty) || unit.packQty < 2 || unit.packQty > MAX_PACK_QTY))
      invalid("invalid_template_unit", `A count per unit is 2 to ${MAX_PACK_QTY}.`, "unit.packQty");
    const packQty = unit.packQty ?? null;
    return {
      pricingUnit: packQty ? "per_package" : "per_unit", packageQty: packQty, unitName: name,
      choice: { code: "other", ...(packQty ? { packQty } : {}), customName: name },
    };
  }
  const choice = choices.find((c) => c.code === unit.code);
  if (!choice) invalid("invalid_template_unit", `Use ${[...choices.map((c) => c.code), ...(units.allowOther ? ["other"] : [])].join(", ")}.`, "unit.code");
  if (unit.customName != null) invalid("invalid_template_unit", "Only an Other unit takes a name.", "unit.customName");
  if (!PACK_CODES.includes(choice.code)) {
    if (unit.packQty != null) invalid("invalid_template_unit", "Only a pack, box or dozen has a count.", "unit.packQty");
    return { pricingUnit: choice.code === "page" ? "per_page" : "per_unit", packageQty: null, unitName: choice.code, choice: { code: choice.code } };
  }
  const packQty = unit.packQty ?? choice.packQty;
  if (!choice.editable && packQty !== choice.packQty) invalid("invalid_template_unit", `A ${choice.code} is ${choice.packQty}.`, "unit.packQty");
  if (!Number.isSafeInteger(packQty) || packQty < 2 || packQty > MAX_PACK_QTY)
    invalid("invalid_template_unit", `A count per ${choice.code} is 2 to ${MAX_PACK_QTY}.`, "unit.packQty");
  return { pricingUnit: "per_package", packageQty: packQty, unitName: choice.code, choice: { code: choice.code, packQty } };
}

/**
 * The minimum in pieces, stored as ordered units (whole packs, rounded up).
 * The bound applies to the rounded value, so whatever reads back as
 * `minimumOrderPieces` can be sent again unchanged for the same unit.
 */
function parseMinimum(service, value, unit) {
  if (value == null) return null;
  if (!service.minimumOrder) invalid("invalid_template_request", "This service has no minimum order.", "minimumOrder");
  if (!isObject(value) || Object.keys(value).some((k) => k !== "pieces"))
    invalid("invalid_template_request", "Send the minimum as {pieces}.", "minimumOrder");
  if (!Number.isSafeInteger(value.pieces) || value.pieces < 1 || value.pieces > MAX_MINIMUM_PIECES)
    invalid("invalid_template_request", `Use a whole number from 1 to ${MAX_MINIMUM_PIECES}.`, "minimumOrder.pieces");
  if (unit.pricingUnit !== "per_package") return value.pieces;
  const packs = Math.ceil(value.pieces / unit.packageQty);
  if (packs * unit.packageQty > MAX_MINIMUM_PIECES)
    invalid("invalid_template_request", `Rounded up to whole ${unit.unitName}s this is more than ${MAX_MINIMUM_PIECES} pieces.`, "minimumOrder.pieces");
  return packs;
}

/**
 * The production time a ready-time answer means. Regular services take one of
 * their `readyChips` codes; Express services take one of their
 * `expressReadyMinutes` minutes, or `same_day` where the service offers it.
 */
export function addProductsProductionTime(service, readyTime) {
  if (service.express) {
    const ready = service.expressReadyMinutes;
    if (ready?.choices.includes(readyTime)) return { readyTime, productionTime: { mode: "same_day", hours: readyTime / 60 } };
    // Same day (CEO answer of 6 December 2026): ready before the shop closes
    // today. The turnaround keeps the two-hour same-day time, which is also
    // the margin: Express offers the listing only while that finish fits
    // before closing (readyByClose, src/order-match.js).
    if (ready?.sameDay && readyTime === "same_day")
      return { readyTime, productionTime: READY_TIME_CHIPS.find((c) => c.code === "same_day").productionTime, readyByClose: true };
    invalid("invalid_ready_time", "Choose one of this service's ready times.", "readyTime");
  }
  if (!service.readyChips?.choices.includes(readyTime)) invalid("invalid_ready_time", "Choose one of this service's ready times.", "readyTime");
  return { readyTime, productionTime: READY_TIME_CHIPS.find((c) => c.code === readyTime).productionTime };
}

/** The service a v2 body or listing is priced from (for previews). */
export function addProductsServiceFor(store, body, item = null) {
  return serviceFor(store, body.addProductsServiceId ?? item?.templateData?.addProductsServiceId);
}

function serviceLine(store, supplierId, service, body, item) {
  const lines = shopServiceLines(store, supplierId, liveCategoryCode(store.taxonomy, service.subcategoryCode));
  const wanted = body.supplierServiceId ?? item?.supplierServiceId;
  if (wanted != null) {
    const line = lines.find((s) => s.id === wanted);
    if (!line) invalid("template_service_required", "Choose your service line for this category.", "supplierServiceId");
    return line;
  }
  if (lines.length !== 1) invalid("template_service_required", "Choose your service line for this category.", "supplierServiceId");
  return lines[0];
}

/**
 * Save a shop's price table: create the listing (`item` null) or replace the
 * table of the listing it saved earlier from the same service. Returns the item.
 */
export function saveAddProductsTable(store, supplierId, body, args, item = null) {
  if (!isObject(body)) invalid("invalid_template_request", "Send a JSON object.");
  const unknown = Object.keys(body).find((k) => !BODY_FIELDS.includes(k) && !(k === "itemId" && args.preview));
  if (unknown) invalid("invalid_template_request", `Unknown field ${unknown}.`, unknown);
  if (item) {
    if (!isAddProductsItem(item)) invalid("template_change_not_allowed", "Add a separate product for another template.", "addProductsServiceId");
    if (item.templateData.mergedInto) fail("product_merged", "Edit the surviving product instead of its merged history.", 409, { catalogItemId: item.templateData.mergedInto });
    if (body.addProductsServiceId !== item.templateData.addProductsServiceId)
      invalid("template_change_not_allowed", "Add a separate product for another service.", "addProductsServiceId");
  }
  const service = serviceFor(store, body.addProductsServiceId);
  const line = serviceLine(store, supplierId, service, body, item);
  const rowNames = parseRowNames(service, body.rowNames);
  const options = tableOptions(service.table, rowNames);
  // Checked on every save and preview, renames included, so a preview never
  // accepts a table the save cannot store.
  const problem = optionLabelProblem(options);
  if (problem)
    fail("template_option_label_invalid", problem.reason === "too_long"
      ? `A box name is longer than ${OPTION_LABEL_MAX} characters. Use a shorter row name.`
      : "Two boxes would have the same name. Use a different row name.", 400,
      { field: Object.keys(rowNames).length ? "rowNames" : "addProductsServiceId", optionKey: problem.optionKey, reason: problem.reason });
  const rows = parsePrices(options, body.prices);
  const unit = parseUnit(service, body.unit);
  const minimumOrderQuantity = parseMinimum(service, body.minimumOrder, unit);
  const { readyTime, productionTime, readyByClose } = addProductsProductionTime(service, body.readyTime);
  const files = parseFiles(store, body.files);

  const at = args.now();
  const before = item ? listingSnapshot(store, item) : null;
  // A staff edit goes live at once, so it never carries a change the table
  // does not own (photos, Extras, rush, the listing's own files) to approved:
  // staff decide that review first. An approved listing has nothing pending
  // (no approved snapshot to compare with), so its photos, Extras and files stay.
  const staffEdit = args.preview ? null : args.staffEdit || null;
  const beforeView = staffEdit && item ? addProductsAuditView(store, item) : null;
  if (staffEdit && item) {
    const pending = (item.reviewStatus || "approved") === "approved" ? [] : otherPendingChanges(store, item, Boolean(files));
    if (pending.length)
      fail("add_products_staff_edit_pending_review", `Decide this listing's pending review first: ${pending.map(changeName).join(", ")}.`, 409,
        { catalogItemId: item.id, changes: pending });
  }
  if (!item) {
    const added = (store.catalogItems || []).find((i) => i.supplierId === supplierId && i.templateData?.addProductsServiceId === service.id && !i.templateData?.mergedInto);
    if (added) fail("add_products_service_already_added", "You already added this service. Edit its prices.", 409, { catalogItemId: added.id });
    item = {
      id: args.id("sci"),
      supplierId,
      sortOrder: (store.catalogItems || []).filter((i) => i.supplierId === supplierId).reduce((max, i) => Math.max(max, i.sortOrder + 1), 0),
      version: 1,
      createdAt: at,
      updatedAt: at,
      fileFormatMode: "inherit",
      active: true,
    };
    store.catalogItems.push(item);
  }
  if (item.suspendReason || item.suspendedAt) fail("listing_suspended", "The GRIDGO team has hidden this product.", 409);

  const basePriceMinor = Math.min(...rows.map((r) => r.priceMinor));
  const groupId = item.templateData?.groupId || `${item.id}_template_variants`;
  const oldKeys = item.templateData?.optionKeys || {};
  const previousOptions = store.catalogOptions.filter((o) => o.optionGroupId === groupId);
  Object.assign(item, {
    supplierServiceId: line.id,
    subcategoryCode: service.subcategoryCode,
    name: service.name,
    description: service.subtitle,
    basePriceMinor,
    pricingUnit: unit.pricingUnit,
    packageQty: unit.packageQty,
    unitName: unit.unitName,
    measureUnit: null,
    minimumWidthMilli: null,
    minimumHeightMilli: null,
    minimumLengthMilli: null,
    printerMaxWidthFeet: null,
    minimumOrderQuantity,
    // Documents and Plans: the table's boxes are the listing's Express prices (S3).
    ...(service.express
      ? { expressPricing: expressPricingFromTable(service, rows), ...tableExpressFields(item) }
      : { express: item.express === true }),
    ...productionTimeFields(productionTime, shopProductionDayMinutes(store, supplierId)),
    readyByClose: readyByClose ? true : null,
  });
  const filesMode = files?.mode ?? item.templateData?.filesMode ?? null;
  item.templateData = {
    addProductsServiceId: service.id,
    addProductsServiceVersion: service.version,
    // Documents and Plans tables are Express-only (CEO Q7); a regular order never sells them.
    addProductsExpress: service.express ?? null,
    // Which Express rows each box writes, as saved (src/add-products-express.js).
    ...(service.express ? { expressBoxes: expressBoxes(service, rows) } : {}),
    managed: true,
    priceOnly: !store.catalogOptionGroups.some((g) => g.catalogItemId === item.id && g.kind === "addon"),
    // The v1 unit word older clients read as templateUnit.
    unit: unit.pricingUnit === "per_page" ? "page" : unit.unitName === "sheet" ? "sheet" : "piece",
    addProductsUnit: unit.choice,
    readyTime,
    // The Files step's choice: same_for_all (the service line's formats) or just_this.
    ...(filesMode ? { filesMode } : {}),
    stockPhotos: [],
    clientTips: [],
    rowNames,
    table: {
      rowHeader: service.table.rowHeader,
      rows: service.table.rows.map(({ key, label, hint }) => ({ key, label, hint: hint ?? null })),
      columns: service.table.columns.map(({ key, label, hint }) => ({ key, label, hint: hint ?? null })),
      extraAxis: service.table.extraAxis
        ? { key: service.table.extraAxis.key, label: service.table.extraAxis.label, values: service.table.extraAxis.values.map(({ key, label, hint }) => ({ key, label, hint: hint ?? null })) }
        : null,
    },
    groupId,
    optionKeys: {},
    shopConfirmed: true,
    confirmedAt: at,
    priceCheck: { required: true, submittedAt: at, targetBy: manilaDay(at), flags: [] },
  };
  // The table owns the listing's spec groups; extras (addon groups) stay.
  const replaced = new Set(store.catalogOptionGroups.filter((g) => g.catalogItemId === item.id && (g.kind || "spec") === "spec").map((g) => g.id));
  replaced.add(groupId);
  store.catalogOptionGroups = store.catalogOptionGroups.filter((g) => !replaced.has(g.id));
  store.catalogOptions = store.catalogOptions.filter((o) => !replaced.has(o.optionGroupId));
  store.catalogOptionGroups.filter((g) => g.catalogItemId === item.id).forEach((g, i) => (g.sortOrder = i + 1));
  store.catalogOptionGroups.push({
    id: groupId, catalogItemId: item.id, name: "Option", kind: "spec", required: true, selectionMode: "single",
    sortOrder: 0, version: item.version, createdAt: at, updatedAt: at,
  });
  // Boxes keep the table's order, and an option keeps its ID while its box stays filled.
  const order = new Map(options.map((o, i) => [o.key, i]));
  rows.sort((a, b) => order.get(a.optionKey) - order.get(b.optionKey));
  for (const [i, row] of rows.entries()) {
    const optionId = previousOptions.find((o) => oldKeys[o.id] === row.optionKey)?.id || args.id("sco");
    item.templateData.optionKeys[optionId] = row.optionKey;
    store.catalogOptions.push({
      id: optionId, optionGroupId: groupId, label: row.label, priceModifierMinor: row.priceMinor - basePriceMinor,
      specBinding: { fieldCode: "add_products_box", value: row.optionKey, axes: row.axes },
      active: true, sortOrder: i, createdAt: at, updatedAt: at,
    });
  }
  if (files) applyFiles(store, item, files);
  if (staffEdit) return staffGoLive(store, item, service, args, { at, created: !before, beforeView, reason: staffEdit.reason });
  // Today's template rule: every shop save is price-checked again; an
  // approved version keeps selling until staff decide.
  if (before) {
    startListingReview(store, item, before);
    bumpVersion(item, at);
  } else {
    item.reviewStatus = "pending";
    item.reviewReason = null;
  }
  // Server part 4: a service whose goLive is auto is approved at once while
  // the addProducts.autoApprove switch is on. A hold (suspended line or shop,
  // account) still keeps it off sale, as it does any approved listing.
  // Only the table goes live without a check: a pending change from the
  // ordinary editor (photos, Extras, rush, files) still waits for staff.
  // Only a save that would go live at once looks for other pending changes.
  const atOnce = !args.preview && goesLiveAtOnce(store, service);
  const others = atOnce ? otherPendingChanges(store, item, Boolean(files)) : [];
  const live = atOnce && !others.length;
  // Recorded for the Review result: what else this save waits with.
  item.templateData.waitingWith = others.length ? others : null;
  args.audit?.(store, {
    actor: args.user,
    action: "template_product.save",
    entityType: "supplier_catalog_item",
    entityId: item.id,
    detail: { addProductsServiceId: service.id, unitName: unit.unitName, priceCheck: item.templateData.priceCheck,
      ...(service.express ? { expressPricing: structuredClone(item.expressPricing) } : {}) },
  });
  if (live) autoApprove(store, item, service, args, at);
  else if (others.length)
    templateNotice(store, item, args, "template_product_price_check",
      `New prices saved in Add products wait for a price check together with other changes on this product: ${others.map(changeName).join(", ")}.`);
  else templateNotice(store, item, args, "template_product_price_check", "Your product is queued for a price check today. We will tell you when it is live.");
  return item;
}

/** A staff save is live at once (CEO Q10): no price check, audited, the shop told why. */
function staffGoLive(store, item, service, args, { at, created, beforeView, reason }) {
  if (!created) bumpVersion(item, at);
  item.templateData.priceCheck = { ...item.templateData.priceCheck, required: false, reviewedAt: at, staffEdited: true };
  item.templateData.waitingWith = null;
  item.approvedSnapshot = null;
  item.reviewStatus = "approved";
  item.reviewReason = null;
  item.reviewedAt = at;
  item.reviewedBy = args.user.id;
  retainApprovedPhotos(store, item);
  args.audit?.(store, {
    actor: args.user,
    action: "template_product.staff_edit",
    entityType: "supplier_catalog_item",
    entityId: item.id,
    detail: { reason, supplierId: item.supplierId, addProductsServiceId: service.id, created, version: item.version,
      before: beforeView, after: addProductsAuditView(store, item) },
  });
  staffEditNotice(store, args, {
    supplierId: item.supplierId,
    catalogItemId: item.id,
    title: created ? `GRIDGO added your ${service.name} prices` : `GRIDGO changed your ${service.name} prices`,
    staffTitle: created ? `GRIDGO added a shop's ${service.name} prices` : `GRIDGO changed a shop's ${service.name} prices`,
    body: `Reason: ${reason}`,
  });
  return item;
}

/* ------------------------------------------------------------------ */
/* Files a listing accepts (server part 4)                             */
/* ------------------------------------------------------------------ */

/** Active registry codes, unique, in the order sent. */
export function addProductsFormatCodes(store, codes, field) {
  if (!Array.isArray(codes) || !codes.length || codes.length > 50) invalid("invalid_file_format", "Tick at least one file type or link.", field);
  const active = new Set((store.acceptedFileFormats || []).filter((f) => f.active !== false).map((f) => f.code));
  const unique = [...new Set(codes)];
  unique.forEach((code, i) => {
    if (typeof code !== "string" || !active.has(code)) invalid("invalid_file_format", "Choose an active governed file format.", `${field}[${i}]`);
  });
  return unique;
}

/**
 * `files` on a v2 body: `{mode: "same_for_all"}` (the listing takes its service
 * line's formats) or `{mode: "just_this", formatCodes}` (this listing only).
 * Omitted, the listing keeps its current files (a new one inherits).
 */
function parseFiles(store, value) {
  if (value == null) return null;
  if (!isObject(value) || !["same_for_all", "just_this"].includes(value.mode)) invalid("invalid_template_request", "Send files as {mode: same_for_all} or {mode: just_this, formatCodes}.", "files.mode");
  if (Object.keys(value).some((k) => !["mode", "formatCodes"].includes(k))) invalid("invalid_template_request", "Send files as {mode, formatCodes?}.", "files");
  if (value.mode === "same_for_all") {
    if (value.formatCodes != null) invalid("invalid_template_request", "Same for all my services takes its files from Files you accept.", "files.formatCodes");
    return { mode: "same_for_all" };
  }
  return { mode: "just_this", formatCodes: addProductsFormatCodes(store, value.formatCodes, "files.formatCodes") };
}

function applyFiles(store, item, files) {
  store.catalogItemFileFormats = (store.catalogItemFileFormats || []).filter((row) => row.catalogItemId !== item.id);
  item.fileFormatMode = files.mode === "just_this" ? "override" : "inherit";
  if (files.mode === "just_this") store.catalogItemFileFormats.push(...files.formatCodes.map((formatCode) => ({ catalogItemId: item.id, formatCode })));
}

/* ------------------------------------------------------------------ */
/* Go live (server part 4)                                             */
/* ------------------------------------------------------------------ */

/** `auto` services go live at once only while the global switch is on (CEO Q10). */
export function goesLiveAtOnce(store, service) {
  return (service.goLive ?? "review") === "auto" && addProductsSettings(store.settings).autoApprove === true;
}

function autoApprove(store, item, service, args, at) {
  item.templateData.priceCheck = { ...item.templateData.priceCheck, required: false, reviewedAt: at, autoApproved: true };
  item.approvedSnapshot = null;
  item.reviewStatus = "approved";
  item.reviewReason = null;
  item.reviewedAt = at;
  item.reviewedBy = null;
  retainApprovedPhotos(store, item);
  args.audit?.(store, {
    actor: args.user,
    action: "catalog_item.add_products_auto_live",
    entityType: "supplier_catalog_item",
    entityId: item.id,
    detail: { addProductsServiceId: service.id, version: item.version, ...(service.express ? { expressPricing: structuredClone(item.expressPricing) } : {}) },
  });
  // Operations and Super Admin look afterwards; the shop is told it is live.
  // A hold keeps the approved table off sale until it clears (report 3.10),
  // and both notices say so and why.
  const holds = addProductsHolds(store, item, at);
  const why = holds.map((h) => h.code.replaceAll("_", " ")).join(", ");
  store.notifications ||= [];
  const staff = privilegedAdminMemberships(store);
  for (const r of staff)
    store.notifications.push({ id: args.id("ntf"), userId: r.userId, appRole: r.role, type: "catalog_review_decided", at, read: false,
      title: holds.length ? "Prices approved without a check, held" : "Prices went live without a check",
      body: holds.length
        ? `A shop's ${service.name} prices were approved at once (Add products) but are not on sale while held: ${why}. Open the listing to look.`
        : `A shop's ${service.name} prices went live at once (Add products). Open the listing to look.`,
      catalogItemId: item.id, ...(holds.length ? { holds: holds.map((h) => h.code) } : {}) });
  store.notifications.push({ id: args.id("ntf"), userId: item.supplierId, appRole: "supplier", type: "template_product_live", at, read: false,
    catalogItemId: item.id,
    ...(holds.length
      ? { title: "Your prices are approved, on hold", body: holds[0].message, holds: holds.map((h) => h.code) }
      : { title: "Your prices are live", body: "Students can order now. Change prices or times anytime from Home." }) });
  queueInvalidate(store, { resource: "catalog", id: item.id, supplierId: item.supplierId, userIds: [item.supplierId, ...staff.map((r) => r.userId)] });
}

// What only the v2 save may change on a listing it saved: money, unit and
// pack, minimum, measurement, Express switches, every option group and option,
// and volume price tiers. Names, descriptions, visibility, photos, files,
// prep steps, ready time and rush stay editable in the ordinary editor.
const GRID_ITEM_FIELDS = [
  "supplierServiceId", "subcategoryCode", "basePriceMinor", "pricingUnit", "packageQty", "unitName", "minimumOrderQuantity",
  "measureUnit", "minimumWidthMilli", "minimumHeightMilli", "minimumLengthMilli", "printerMaxWidthFeet",
  "pricedByColour", "oneColour", "colourPricing", "expressPricing", "express", "printLayouts",
];

/** A stable fingerprint of the grid-owned data of a listing. */
export function gridFingerprint(store, item, { allowFinishing = false } = {}) {
  const groups = (store.catalogOptionGroups || []).filter((g) => g.catalogItemId === item.id
    && (!allowFinishing || g.kind !== 'addon' || g.id === item.templateData.groupId))
    .map(({ id, name, kind, required, selectionMode }) => ({ id, name, kind: kind ?? "spec", required: required ?? null, selectionMode: selectionMode ?? null }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const groupIds = new Set(groups.map((g) => g.id));
  const options = (store.catalogOptions || []).filter((o) => groupIds.has(o.optionGroupId))
    .map(({ id, optionGroupId, label, priceModifierMinor, priceMultiplierBps, specBinding, active }) =>
      ({ id, optionGroupId, label, priceModifierMinor: priceModifierMinor ?? null, priceMultiplierBps: priceMultiplierBps ?? null, specBinding: specBinding ?? null, active: active !== false }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const tiers = (store.catalogPriceTiers || []).filter((t) => t.catalogItemId === item.id)
    .map(({ version: _v, createdAt: _c, updatedAt: _u, id: _id, sortOrder: _s, ...tier }) => tier)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const fields = Object.fromEntries(GRID_ITEM_FIELDS.map((k) => [k, item[k] ?? null]));
  fields.express = item.express === true;
  fields.pricedByColour = item.pricedByColour === true;
  fields.oneColour = item.oneColour === true;
  if (Array.isArray(fields.printLayouts) && !fields.printLayouts.length) fields.printLayouts = null;
  return JSON.stringify({ fields, groups, options, tiers });
}

/** Item PATCH fields the ordinary editor may not send for a v2 listing. */
export const GRID_BODY_FIELDS = [...GRID_ITEM_FIELDS, "priceTiers"];

const BOOLEAN_GRID_FIELDS = new Set(["express", "pricedByColour", "oneColour"]);

function canonical(key, value) {
  if (BOOLEAN_GRID_FIELDS.has(key) && (value == null || value === false)) return false;
  if (value == null || (Array.isArray(value) && !value.length)) return null;
  if (key === "priceTiers" && Array.isArray(value))
    value = value.map((tier) => ({ minQuantity: tier?.minQuantity ?? null, unitPriceMinor: tier?.unitPriceMinor ?? null }))
      .sort((x, y) => (x.minQuantity ?? 0) - (y.minQuantity ?? 0));
  return value;
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

/**
 * The released full editor echoes every grid field on any save (a rename
 * included). A grid field equal to the listing's current value, as stored or
 * as the shop's own item shows it, is accepted and dropped; only a value that
 * differs is refused. Returns the body without the echoed grid fields.
 */
export function withoutEchoedGrid(store, item, shown, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const current = {
    ...Object.fromEntries(GRID_ITEM_FIELDS.map((key) => [key, item[key]])),
    priceTiers: (store.catalogPriceTiers || []).filter((tier) => tier.catalogItemId === item.id),
  };
  const rest = { ...body };
  for (const key of GRID_BODY_FIELDS) {
    if (!Object.hasOwn(body, key)) continue;
    const sent = stable(canonical(key, body[key]));
    if (sent !== stable(canonical(key, current[key])) && sent !== stable(canonical(key, shown?.[key]))) refuseGridWrite();
    delete rest[key];
  }
  return rest;
}

export function refuseGridWrite() {
  fail("add_products_table_owned", "Change this product's prices, unit, minimum and options in Add products.", 409);
}

/** The ordinary editor may not change a v2 listing's grid (any role, switch on or off). */
export function assertGridUnchanged(store, item, before, options) {
  if (before == null || !item || !(store.catalogItems || []).includes(item)) return;
  if (gridFingerprint(store, item, options) !== before) refuseGridWrite();
}
