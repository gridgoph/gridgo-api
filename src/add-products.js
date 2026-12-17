/**
 * The shop "Add products" catalogue (gridgo-supplier#347, server PR S1).
 *
 * An Add products service describes one card of the Services step and its
 * Price step: status (open or SOON), name, table, units, minimum order and
 * ready times. Services live in their own table, `add_products_services`,
 * which no v1 code reads: the v1 template picker, its saves and the migration
 * planner never see one, on this binary or on an older one after a rollback,
 * and nothing stored in a v1 template can turn it into a service.
 *
 * A service stores only its subcategory. Its category is always the live
 * taxonomy parent, so a subcategory moved by Super Admin takes its service
 * along. Saving a table is a later release; nothing here writes a listing,
 * price, option, order or snapshot.
 */
import { READY_TIME_CHIPS } from "./product-template-data.js";
import { fail, templateNotice } from "./product-template-common.js";
import { assertExpectedVersion } from "./supplier-catalog.js";
import { identityHasMembership } from "./authorization-context.js";
import { resolveCategoryCode } from "./taxonomy.js";
import { addProductsResult } from "./add-products-holds.js";
export { addProductsSettings, validateAddProductsSettings } from "./add-products-settings.js";

export const ADD_PRODUCTS_STATUSES = ["open", "soon"];
/** How a shop's save of this service goes live (CEO Q10): `auto` only while the global `addProducts.autoApprove` switch is on; `review` always enters the price check. */
export const ADD_PRODUCTS_GO_LIVE = ["auto", "review"];
export const ADD_PRODUCTS_UNIT_CODES = ["page", "sheet", "pc", "pack", "box", "set", "shirt", "dozen"];
const PACK_UNITS = ["pack", "box", "dozen"];
const MAX_TABLE_CELLS = 200;
const KEY = /^[a-z0-9][a-z0-9_]{0,39}$/;
const SYMBOL = /^[a-z][a-z0-9_]{0,39}$/;
const SERVICE_ID = /^[a-z][a-z0-9_]{0,99}$/;

// The Express price rows a table maps onto (supplier_catalog_express_prices).
const EXPRESS = {
  documents: { subcategoryCode: "document_printing", columns: { papers: ["a4", "short", "long", "a3"] }, rowTiers: ["bw", "light", "full"] },
  plans: {
    subcategoryCode: "blueprint_cad_plotting",
    // 36x42 is what Davao shops call A0 (CEO Q6); it shares the A0 box.
    columns: { sizes: ["20x30", "24x36", "30x40", "a2", "a1", "a0", "36x42"] },
    planTiers: { whiteprint: ["bw", "colour"], blue_ink: ["blue"], blue_paper: ["blue"] },
  },
};

const SERVICE_FIELDS = [
  "subcategoryCode", "active", "status", "name", "subtitle", "symbol", "sortOrder", "express", "tabs", "bigOrderLimit",
  "table", "units", "minimumOrder", "readyChips", "expressReadyMinutes", "goLive",
];

/* ------------------------------------------------------------------ */
/* Validation: every refusal is 400 invalid_template_table with field   */
/* ------------------------------------------------------------------ */

const bad = (message, field) => fail("invalid_template_table", message, 400, field ? { field } : {});
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function words(value, max, field, { optional = false } = {}) {
  if (optional && value == null) return null;
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) bad(`Enter ${field} (up to ${max} characters).`, field);
  return value.trim();
}

function key(value, field) {
  if (typeof value !== "string" || !KEY.test(value)) bad("Use lowercase keys of letters, digits and underscores.", field);
  return value;
}

function only(value, allowed, field) {
  if (!isObject(value)) bad("Send an object.", field);
  const extra = Object.keys(value).find((k) => !allowed.includes(k));
  if (extra) bad(`Unknown field ${extra}.`, `${field}.${extra}`);
}

function integer(value, min, max, field) {
  if (!Number.isSafeInteger(value) || value < min || value > max) bad(`Use a whole number from ${min} to ${max}.`, field);
  return value;
}

function list(value, min, max, field) {
  if (!Array.isArray(value) || value.length < min || value.length > max) bad(`Use ${min} to ${max} entries.`, field);
  return value;
}

function uniqueKeys(entries, field) {
  const seen = new Set();
  for (const [i, entry] of entries.entries()) {
    key(entry.key, `${field}[${i}].key`);
    if (seen.has(entry.key)) bad("Use unique keys.", `${field}[${i}].key`);
    seen.add(entry.key);
  }
}

function labelled(entry, field, extra = []) {
  only(entry, ["key", "label", "hint", ...extra], field);
  words(entry.label, 40, `${field}.label`);
  words(entry.hint, 60, `${field}.hint`, { optional: true });
}

function expressMapping(kind, side, value, field) {
  const spec = EXPRESS[kind];
  if (side === "column") {
    const [name] = Object.keys(spec.columns);
    only(value, [name], field);
    const codes = list(value[name], 1, 2, `${field}.${name}`);
    if (codes.some((c) => !spec.columns[name].includes(c)) || new Set(codes).size !== codes.length) bad(`Use ${spec.columns[name].join(", ")}.`, `${field}.${name}`);
    return codes;
  }
  if (kind === "documents") {
    only(value, ["tiers"], field);
    const tiers = list(value.tiers, 1, 3, `${field}.tiers`);
    if (tiers.some((t) => !spec.rowTiers.includes(t)) || new Set(tiers).size !== tiers.length) bad("Use bw, light or full.", `${field}.tiers`);
    return tiers;
  }
  only(value, ["planType", "tiers"], field);
  const allowed = typeof value.planType === "string" && Object.hasOwn(spec.planTiers, value.planType) ? spec.planTiers[value.planType] : null;
  if (!allowed) bad("Use whiteprint, blue_ink or blue_paper.", `${field}.planType`);
  const tiers = list(value.tiers, 1, allowed.length, `${field}.tiers`);
  if (tiers.some((t) => !allowed.includes(t)) || new Set(tiers).size !== tiers.length) bad(`Use ${allowed.join(" or ")}.`, `${field}.tiers`);
  return tiers.map((tier) => `${value.planType}/${tier}`);
}

function validateTable(table, express) {
  const field = "table";
  only(table, ["title", "subtitle", "rowHeader", "rows", "columns", "extraAxis", "notes", "priceNote"], field);
  words(table.title, 60, `${field}.title`);
  words(table.subtitle, 200, `${field}.subtitle`);
  words(table.rowHeader, 40, `${field}.rowHeader`);
  const rows = list(table.rows, 1, 20, `${field}.rows`);
  const columns = list(table.columns, 1, 8, `${field}.columns`);
  rows.forEach((row, i) => {
    labelled(row, `${field}.rows[${i}]`, ["renamable", "express"]);
    if (row.renamable != null && typeof row.renamable !== "boolean") bad("Set renamable to true or false.", `${field}.rows[${i}].renamable`);
  });
  columns.forEach((column, i) => labelled(column, `${field}.columns[${i}]`, ["express"]));
  uniqueKeys(rows, `${field}.rows`);
  uniqueKeys(columns, `${field}.columns`);
  let extraCount = 1;
  if (table.extraAxis != null) {
    only(table.extraAxis, ["key", "label", "values"], `${field}.extraAxis`);
    key(table.extraAxis.key, `${field}.extraAxis.key`);
    words(table.extraAxis.label, 40, `${field}.extraAxis.label`);
    const values = list(table.extraAxis.values, 2, 6, `${field}.extraAxis.values`);
    values.forEach((v, i) => labelled(v, `${field}.extraAxis.values[${i}]`));
    uniqueKeys(values, `${field}.extraAxis.values`);
    extraCount = values.length;
    if (express) bad("An Express table has no extra axis.", `${field}.extraAxis`);
  }
  if (rows.length * columns.length * extraCount > MAX_TABLE_CELLS) bad(`Keep the table to ${MAX_TABLE_CELLS} boxes.`, field);
  // Every box becomes a stored option; its composed name must fit one.
  const labelProblem = optionLabelProblem(derivedOptions(table));
  if (labelProblem) bad(labelProblem.reason === "too_long"
    ? `The box ${labelProblem.optionKey} would be named with more than ${OPTION_LABEL_MAX} characters.`
    : `The box ${labelProblem.optionKey} would have the same name as another box.`, field);
  if (table.notes != null) list(table.notes, 0, 6, `${field}.notes`).forEach((n, i) => words(n, 240, `${field}.notes[${i}]`));
  if (table.priceNote != null) {
    only(table.priceNote, ["title", "body"], `${field}.priceNote`);
    // A note may be one paragraph with no bold title (Documents and Plans).
    words(table.priceNote.title, 60, `${field}.priceNote.title`, { optional: true });
    words(table.priceNote.body, 240, `${field}.priceNote.body`);
  }
  // Every Express box must land on exactly one Express price row, and an
  // ordinary table must not pretend to.
  const cells = new Set();
  for (const [r, row] of rows.entries()) {
    if (!express) {
      if (row.express != null) bad("Only an Express service maps rows to Express prices.", `${field}.rows[${r}].express`);
      continue;
    }
    if (row.express == null) bad("Map every row to its Express price.", `${field}.rows[${r}].express`);
    const tiers = expressMapping(express, "row", row.express, `${field}.rows[${r}].express`);
    for (const [c, column] of columns.entries()) {
      if (column.express == null) bad("Map every column to its Express price.", `${field}.columns[${c}].express`);
      for (const size of expressMapping(express, "column", column.express, `${field}.columns[${c}].express`))
        for (const tier of tiers) {
          if (cells.has(`${size}:${tier}`)) bad("Two boxes write the same Express price.", `${field}.rows[${r}].express`);
          cells.add(`${size}:${tier}`);
        }
    }
  }
  if (!express) columns.forEach((c, i) => { if (c.express != null) bad("Only an Express service maps columns to Express prices.", `${field}.columns[${i}].express`); });
}

function validateUnits(units) {
  only(units, ["fixed", "choices", "default", "allowOther"], "units");
  if (typeof units.allowOther !== "boolean") bad("Set allowOther to true or false.", "units.allowOther");
  if (units.fixed != null) {
    if (!ADD_PRODUCTS_UNIT_CODES.includes(units.fixed) || PACK_UNITS.includes(units.fixed)) bad("A fixed unit is page, sheet, pc, set or shirt.", "units.fixed");
    if (!Array.isArray(units.choices) || units.choices.length || units.allowOther || units.default !== units.fixed)
      bad("A fixed unit has no choices, no Other, and is its own default.", "units");
    return;
  }
  const choices = list(units.choices, 1, 4, "units.choices");
  const seen = new Set();
  choices.forEach((choice, i) => {
    const field = `units.choices[${i}]`;
    only(choice, ["code", "packQty", "editable"], field);
    if (!ADD_PRODUCTS_UNIT_CODES.includes(choice.code) || seen.has(choice.code)) bad("Use unique known unit codes.", `${field}.code`);
    seen.add(choice.code);
    if (PACK_UNITS.includes(choice.code)) {
      integer(choice.packQty, 2, 10000, `${field}.packQty`);
      if (typeof choice.editable !== "boolean") bad("Say whether the pack size can be changed.", `${field}.editable`);
      if (choice.code === "dozen" && (choice.packQty !== 12 || choice.editable)) bad("A dozen is a fixed pack of 12.", field);
    } else if (choice.packQty != null || choice.editable != null) bad("Only pack, box and dozen carry a pack size.", field);
  });
  if (!seen.has(units.default)) bad("Pick the default from the choices.", "units.default");
}

function validateMinimum(minimum, field) {
  only(minimum, ["default", "word", "hint"], field);
  integer(minimum.default, 1, 100000, `${field}.default`);
  words(minimum.word, 20, `${field}.word`);
  words(minimum.hint, 60, `${field}.hint`, { optional: true });
}

function validateReadyChips(chips) {
  only(chips, ["choices", "default"], "readyChips");
  const codes = list(chips.choices, 1, READY_TIME_CHIPS.length, "readyChips.choices");
  if (codes.some((c) => !READY_TIME_CHIPS.some((chip) => chip.code === c)) || new Set(codes).size !== codes.length)
    bad(`Use ${READY_TIME_CHIPS.map((c) => c.code).join(", ")}.`, "readyChips.choices");
  if (!codes.includes(chips.default)) bad("Pick the default from the choices.", "readyChips.default");
}

function validateExpressReady(ready) {
  only(ready, ["choices", "sameDay", "default"], "expressReadyMinutes");
  const minutes = list(ready.choices, 1, 6, "expressReadyMinutes.choices");
  minutes.forEach((m, i) => integer(m, 1, 1440, `expressReadyMinutes.choices[${i}]`));
  if (minutes.some((m, i) => i && m <= minutes[i - 1])) bad("List the minutes from fastest to slowest.", "expressReadyMinutes.choices");
  if (typeof ready.sameDay !== "boolean") bad("Set sameDay to true or false.", "expressReadyMinutes.sameDay");
  if (!(minutes.includes(ready.default) || (ready.sameDay && ready.default === "same_day"))) bad("Pick the default from the choices.", "expressReadyMinutes.default");
}

function validateTabs(tabs) {
  const rows = list(tabs, 2, 4, "tabs");
  rows.forEach((tab, i) => {
    const field = `tabs[${i}]`;
    only(tab, ["key", "label", "hint", "status", "minimumOrder", "choices"], field);
    words(tab.label, 40, `${field}.label`);
    words(tab.hint, 40, `${field}.hint`, { optional: true });
    if (!ADD_PRODUCTS_STATUSES.includes(tab.status)) bad("Use open or soon.", `${field}.status`);
    if (tab.minimumOrder != null) validateMinimum(tab.minimumOrder, `${field}.minimumOrder`);
    if (tab.choices != null) {
      const groups = list(tab.choices, 1, 4, `${field}.choices`);
      groups.forEach((group, g) => {
        only(group, ["key", "label", "values"], `${field}.choices[${g}]`);
        words(group.label, 40, `${field}.choices[${g}].label`);
        const values = list(group.values, 1, 20, `${field}.choices[${g}].values`);
        values.forEach((v, j) => labelled(v, `${field}.choices[${g}].values[${j}]`));
        uniqueKeys(values, `${field}.choices[${g}].values`);
      });
      uniqueKeys(groups, `${field}.choices`);
    }
  });
  uniqueKeys(rows, "tabs");
  // The table is the first tab; a tab without a table (Stickers per logo) is
  // only a placeholder until its own release opens it.
  if (rows[0].status !== "open" || rows[0].choices != null) bad("The first tab is the open price table.", "tabs[0]");
  if (rows.slice(1).some((t) => t.status === "open")) bad("Only the price-table tab can be open in this release.", "tabs");
}

/** The live parent of a subcategory, or null when either is missing or inactive. */
export function liveCategoryCode(taxonomy, subcategoryCode) {
  const sub = (taxonomy?.subcategories || []).find((s) => s.code === subcategoryCode);
  if (!sub || sub.active === false) return null;
  const parent = (taxonomy?.categories || []).find((c) => c.code === sub.categoryCode);
  return parent && parent.active !== false ? parent.code : null;
}

/** The shop's service lines in a category: the lines a table of that category can be saved on. */
export function shopServiceLines(store, supplierId, categoryCode) {
  return (store.supplierServices || []).filter((line) => line.supplierId === supplierId
    && categoryCode != null && resolveCategoryCode(store.taxonomy, line.categoryCode)?.code === categoryCode);
}

/**
 * Whether the shop can save a table of this category without choosing: `ready`
 * (one line, used when the save names none), `choose` (several: the save must
 * send `supplierServiceId`) or `missing` (none: the save is refused with
 * `template_service_required`).
 */
export function serviceLineReadiness(store, supplierId, categoryCode) {
  const lines = shopServiceLines(store, supplierId, categoryCode);
  return {
    status: lines.length === 1 ? "ready" : lines.length ? "choose" : "missing",
    supplierServiceIds: lines.map((line) => line.id),
  };
}

/**
 * Validate a service definition as sent to `PUT /ops/add-products/services/:id`.
 * Every refusal is `400 invalid_template_table` with the offending `field`.
 */
export function validateAddProductsService(store, service) {
  only(service, SERVICE_FIELDS, "service");
  if (typeof service.subcategoryCode !== "string" || !liveCategoryCode(store.taxonomy, service.subcategoryCode))
    bad("Choose an active subcategory under an active category.", "service.subcategoryCode");
  if (typeof service.active !== "boolean") bad("Set active to true or false.", "service.active");
  if (!ADD_PRODUCTS_STATUSES.includes(service.status)) bad("Use open or soon.", "service.status");
  words(service.name, 60, "service.name");
  words(service.subtitle, 120, "service.subtitle");
  if (typeof service.symbol !== "string" || !SYMBOL.test(service.symbol)) bad("Use a lowercase symbol name.", "service.symbol");
  integer(service.sortOrder, 0, 999, "service.sortOrder");
  for (const k of ["express", "tabs", "bigOrderLimit", "table", "units", "minimumOrder", "readyChips", "expressReadyMinutes"])
    if (!Object.hasOwn(service, k)) bad(`Send ${k} (null when unused).`, k);
  // Omitted keeps the current policy (see the PUT route); sent, it must be valid.
  if (Object.hasOwn(service, "goLive") && !ADD_PRODUCTS_GO_LIVE.includes(service.goLive)) bad("Use auto or review.", "goLive");
  const express = service.express;
  if (express != null) {
    if (typeof express !== "string" || !Object.hasOwn(EXPRESS, express)) bad("Use documents, plans or null.", "service.express");
    if (service.subcategoryCode !== EXPRESS[express].subcategoryCode) bad("Express services keep the subcategory the Express engine reads.", "service.express");
  }
  if (service.tabs != null) validateTabs(service.tabs);
  if (service.bigOrderLimit != null) {
    only(service.bigOrderLimit, ["quantity", "unit"], "bigOrderLimit");
    integer(service.bigOrderLimit.quantity, 1, 1_000_000, "bigOrderLimit.quantity");
    words(service.bigOrderLimit.unit, 20, "bigOrderLimit.unit");
  }
  if (service.status === "soon") {
    // A SOON card needs no table yet; anything drawn early is still checked.
    if (service.table != null) validateTable(service.table, express);
    if (service.units != null) validateUnits(service.units);
    if (service.minimumOrder != null) validateMinimum(service.minimumOrder, "minimumOrder");
    if (service.readyChips != null) validateReadyChips(service.readyChips);
    if (service.expressReadyMinutes != null) validateExpressReady(service.expressReadyMinutes);
    return;
  }
  for (const k of ["table", "units"]) if (service[k] == null) bad(`An open service needs ${k}.`, k);
  validateTable(service.table, express);
  validateUnits(service.units);
  if (service.minimumOrder != null) validateMinimum(service.minimumOrder, "minimumOrder");
  if (express) {
    if (service.readyChips != null) bad("Express services use Express ready times.", "readyChips");
    if (service.expressReadyMinutes == null) bad("An Express service needs Express ready times.", "expressReadyMinutes");
    validateExpressReady(service.expressReadyMinutes);
  } else {
    if (service.expressReadyMinutes != null) bad("Only Express services use Express ready times.", "expressReadyMinutes");
    if (service.readyChips == null) bad("An open service needs ready-time chips.", "readyChips");
    validateReadyChips(service.readyChips);
  }
}

// Stored option labels: 1-100 characters, unique per group ignoring case
// (supplier_catalog_options_label_check and its unique index).
export const OPTION_LABEL_MAX = 100;

/**
 * The first composed option label a listing could not store: longer than 100
 * characters, or equal to another ignoring case. Returns `{optionKey, reason}`
 * (`too_long` | `duplicate`) or null. Used by the service definition and by
 * every table save and preview (with the shop's row names).
 */
export function optionLabelProblem(options) {
  const seen = new Set();
  for (const option of options) {
    if (option.label.length > OPTION_LABEL_MAX) return { optionKey: option.key, reason: "too_long" };
    const folded = foldedLabel(option.label);
    if (seen.has(folded)) return { optionKey: option.key, reason: "duplicate" };
    seen.add(folded);
  }
  return null;
}

/**
 * Label equality at least as strict as the database's `lower(label)` unique
 * index under any collation it may run: compatibility-decomposed, accents
 * dropped, then case-folded through upper and lower case ("İpek" = "ipek",
 * "ſ" = "s"). Stricter than the index is safe; looser would be a 500.
 */
export function foldedLabel(label) {
  return String(label).normalize("NFKD").replace(/\p{M}/gu, "").toUpperCase().toLowerCase().normalize("NFKC");
}

/** Stable option keys: `<row>.<column>[.<extra>]`, one per box. */
export function derivedOptions(table) {
  if (!table) return [];
  const extras = table.extraAxis?.values || [null];
  const repeated = new Set(table.rows.filter((r, i) => table.rows.findIndex((o) => o.label === r.label) !== i).map((r) => r.label));
  const rowLabel = (row) => (repeated.has(row.label) && row.hint ? `${row.label} (${row.hint})` : row.label);
  const options = [];
  for (const extra of extras)
    for (const row of table.rows)
      for (const column of table.columns)
        options.push({
          key: [row.key, column.key, ...(extra ? [extra.key] : [])].join("."),
          label: [extra?.label, rowLabel(row), column.label].filter(Boolean).join(" / "),
          axes: { row: row.key, column: column.key, ...(extra ? { extra: extra.key } : {}) },
        });
  return options;
}

/* ------------------------------------------------------------------ */
/* Projections and routes                                              */
/* ------------------------------------------------------------------ */

const bySort = (a, b) => a.sortOrder - b.sortOrder || String(a.code || a.id).localeCompare(String(b.code || b.id));

/** A service as served: its live category and derived options added. */
export function serviceProjection(store, service) {
  const { seededVersion: _seeded, ...served } = structuredClone(service);
  return {
    ...served,
    // A row saved before goLive existed reads as review; the row is not touched.
    goLive: service.goLive ?? "review",
    categoryCode: liveCategoryCode(store.taxonomy, service.subcategoryCode),
    options: service.status === "open" ? derivedOptions(service.table) : [],
  };
}

/**
 * The shop's saved table of a service: its id (`addedItemIds`, kept for
 * released builds) and, for the Review result, its version and whether it is
 * live, in review or held with the reasons (`added`).
 */
function added(store, supplierId, serviceId, at) {
  const items = (store.catalogItems || [])
    .filter((i) => i.supplierId === supplierId && i.templateData?.addProductsServiceId === serviceId && !i.templateData?.mergedInto);
  return {
    addedItemIds: items.map((i) => i.id),
    added: items.map((i) => ({ id: i.id, version: i.version, ...addProductsResult(store, i, at) })),
  };
}

/** `GET /me/add-products`: the Category and Services steps for the signed-in shop. */
export function addProductsCatalogue(store, supplierId, at = new Date().toISOString()) {
  const categories = (store.taxonomy?.categories || []).filter((c) => c.active !== false);
  const services = (store.addProductsServices || [])
    .filter((s) => s.active !== false && liveCategoryCode(store.taxonomy, s.subcategoryCode))
    .map((s) => {
      const { active: _active, ...served } = serviceProjection(store, s);
      return {
        ...served,
        // The line a save of this service lands on (gridgo-supplier#358 F1).
        serviceLine: serviceLineReadiness(store, supplierId, served.categoryCode),
        ...added(store, supplierId, s.id, at),
      };
    })
    .sort(bySort);
  return {
    categories: categories
      .map((c) => {
        const own = services.filter((s) => s.categoryCode === c.code);
        const openCount = own.filter((s) => s.status === "open").length;
        const card = isObject(c.addProducts) ? c.addProducts : {};
        return {
          code: c.code,
          name: c.name,
          shortName: c.shortName || c.name,
          subtitle: card.subtitle ?? null,
          symbol: card.symbol ?? null,
          sortOrder: card.sortOrder ?? 1000 + (c.sortOrder ?? 0),
          status: openCount ? "open" : "soon",
          openCount,
          soonCount: own.length - openCount,
          serviceLine: serviceLineReadiness(store, supplierId, c.code),
        };
      })
      .sort(bySort),
    services,
    readyTimes: READY_TIME_CHIPS,
  };
}

/**
 * `GET /me/add-products` (shops), `GET /ops/add-products/services` and
 * `PUT /ops/add-products/services/:id` (Operations and Super Admin).
 */
export async function routeAddProducts(args) {
  const { req, url, store, user } = args;
  const path = url.pathname;
  const own = path === "/me/add-products";
  const staffList = path === "/ops/add-products/services";
  const staffOne = path.match(/^\/ops\/add-products\/services\/([^/]+)$/);
  if (!own && !staffList && !staffOne) return null;
  if (!user) fail("unauthorized", "Sign in first.", 401);
  if (!(own ? ["supplier"] : ["ops_admin", "super_admin"]).some((r) => identityHasMembership(user, r)))
    fail("forbidden", "This role cannot read the Add products catalogue.", 403);
  store.addProductsServices ||= [];
  if (own && req.method === "GET") return { status: 200, body: addProductsCatalogue(store, user.id, args.now?.() ?? new Date().toISOString()) };
  if (staffList && req.method === "GET")
    return { status: 200, body: { services: [...store.addProductsServices].sort(bySort).map((s) => serviceProjection(store, s)) } };
  if (staffOne && req.method === "PUT") {
    const serviceId = decodeURIComponent(staffOne[1]);
    if (!SERVICE_ID.test(serviceId)) bad("Use a lowercase service ID.", "id");
    const body = await args.readBody(req);
    if (!isObject(body)) bad("Send a JSON object.", "body");
    const current = store.addProductsServices.find((s) => s.id === serviceId);
    if (current) assertExpectedVersion(req, body, "add_products_service_stale", current.version);
    validateAddProductsService(store, body.service);
    const next = { ...structuredClone(body.service), id: serviceId, version: (current?.version || 0) + 1 };
    // An omitted goLive keeps the current policy (none stays none, read as
    // review); a new service starts at review. A staff save is never seed-owned.
    if (!Object.hasOwn(body.service, "goLive")) {
      if (!current) next.goLive = "review";
      else if (Object.hasOwn(current, "goLive")) next.goLive = current.goLive;
    }
    store.addProductsServices = [...store.addProductsServices.filter((s) => s.id !== serviceId), next];
    args.audit?.(store, {
      actor: user,
      action: "add_products_service.save",
      entityType: "add_products_service",
      entityId: serviceId,
      detail: { version: next.version, status: next.status, active: next.active },
    });
    templateNotice(store, {}, args, "product_template_updated", "The Add products catalogue was updated.");
    return { status: 200, body: { service: serviceProjection(store, next) }, mutated: true };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Taxonomy category fields                                            */
/* ------------------------------------------------------------------ */

/**
 * Validate the Add products fields a Super Admin may set on a taxonomy
 * category. Returns `{shortName?, addProducts?}` with only the keys sent, or
 * throws `{status:400, code:"invalid_category"}`.
 */
export function categoryAddProductsFields(body) {
  const out = {};
  const invalid = (field) => { throw Object.assign(new Error("invalid_category"), { status: 400, code: "invalid_category", field }); };
  if (Object.hasOwn(body, "shortName")) {
    const v = body.shortName;
    if (v !== null && (typeof v !== "string" || !v.trim() || v.trim().length > 40)) invalid("shortName");
    out.shortName = v === null ? null : v.trim();
  }
  if (Object.hasOwn(body, "addProducts")) {
    const v = body.addProducts;
    if (v !== null) {
      if (!isObject(v) || Object.keys(v).some((k) => !["subtitle", "symbol", "sortOrder"].includes(k))) invalid("addProducts");
      if (typeof v.subtitle !== "string" || !v.subtitle.trim() || v.subtitle.trim().length > 120) invalid("addProducts.subtitle");
      if (typeof v.symbol !== "string" || !SYMBOL.test(v.symbol)) invalid("addProducts.symbol");
      if (!Number.isSafeInteger(v.sortOrder) || v.sortOrder < 0 || v.sortOrder > 999) invalid("addProducts.sortOrder");
    }
    out.addProducts = v === null ? null : { subtitle: v.subtitle.trim(), symbol: v.symbol, sortOrder: v.sortOrder };
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Seeded reference data                                               */
/* ------------------------------------------------------------------ */

const CATEGORY_DEFAULTS = {
  document_publication: { shortName: "Documents & Publications", addProducts: { subtitle: "Document printing, ID photos", symbol: "document", sortOrder: 10 } },
  marketing_collateral: { shortName: "Marketing & Promotional", addProducts: { subtitle: "Flyers, Brochures, Stickers, Business cards", symbol: "megaphone", sortOrder: 20 } },
  specialized_prototyping: { shortName: "Specialized & Prototyping", addProducts: { subtitle: "Plans (Whiteprint, Blueprint)", symbol: "plans", sortOrder: 30 } },
  corporate_event_merch: { shortName: "Corporate & Event Merchandise", addProducts: { subtitle: "Shirts", symbol: "shirt", sortOrder: 40 } },
  recognition_awards_signage: { shortName: "Recognition, Awards & Signage", addProducts: { subtitle: "Certificates, trophies, signage", symbol: "trophy", sortOrder: 50 } },
};

/** Category fields the seed fills only where a category has none yet. */
export function defaultCategoryAddProducts() {
  return structuredClone(CATEGORY_DEFAULTS);
}

const PRICE_NOTE = {
  title: "These are base prices",
  body: "Clients see them as starting prices. You can still talk and change the price for each job in chat.",
};
// Documents and Plans are fixed-price Express (CEO Q4, wording exactly as given).
const FIXED_PRICE_NOTE = {
  title: null,
  body: "Clients pay these prices. You can lower a price in chat anytime. Big jobs above the limit can be talked over in chat.",
};
const row = (k, label, hint = null, extra = {}) => ({ key: k, label, hint, ...extra });
const PIECE = { code: "pc" };
const pack = (code, qty, editable = true) => ({ code, packQty: qty, editable });
const soon = (id, subcategoryCode, sortOrder, name, subtitle, symbol) => ({
  id, subcategoryCode, sortOrder, status: "soon", name, subtitle, symbol,
  express: null, tabs: null, bigOrderLimit: null,
  table: null, units: null, minimumOrder: null, readyChips: null, expressReadyMinutes: null, goLive: "review",
});
const open = (fields) => ({ status: "open", express: null, tabs: null, bigOrderLimit: null, minimumOrder: null, readyChips: null, expressReadyMinutes: null, goLive: "review", ...fields });

const SERVICES = [
  open({
    id: "ap_document_printing", subcategoryCode: "document_printing", sortOrder: 10,
    name: "Document printing", subtitle: "A4, Short, Long, A3 · B&W or colour", symbol: "document", express: "documents",
    bigOrderLimit: { quantity: 1000, unit: "pages" },
    table: {
      title: "Your base prices",
      subtitle: "Price per page, whole pesos. Leave a box empty if you don't print it.",
      rowHeader: "Per page",
      rows: [
        row("bw", "B&W", "black text", { express: { tiers: ["bw"] } }),
        // Two colour rows, one Express tier each (CEO Q3). Copy beyond the
        // labels waits for the updated screen.
        row("light", "Light colour", null, { express: { tiers: ["light"] } }),
        row("full", "Full colour", null, { express: { tiers: ["full"] } }),
      ],
      columns: [
        row("a4", "A4", null, { express: { papers: ["a4"] } }),
        row("short", "Short", null, { express: { papers: ["short"] } }),
        row("long", "Long", null, { express: { papers: ["long"] } }),
        row("a3", "A3", null, { express: { papers: ["a3"] } }),
      ],
      extraAxis: null,
      notes: [
        "Two-sided prints cost two pages.",
        "GRIDGO checks each page's colour, so students pay B&W for pages without colour.",
        "Every filled box takes Express orders. You can change prices anytime from Home.",
      ],
      priceNote: FIXED_PRICE_NOTE,
    },
    units: { fixed: "page", choices: [], default: "page", allowOther: false },
    expressReadyMinutes: { choices: [15, 30, 60, 120], sameDay: false, default: 15 },
    goLive: "auto",
  }),
  open({
    id: "ap_id_photos", subcategoryCode: "id_photos", sortOrder: 20,
    name: "ID photos", subtitle: "1×1, 2×2, passport", symbol: "id_photo",
    table: {
      title: "Your base prices",
      subtitle: "Whole pesos. Leave a box empty if you don't offer it.",
      rowHeader: "Size",
      rows: [row("1x1", "1×1", "set of 8"), row("2x2", "2×2", "set of 4"), row("passport", "Passport", "35×45 mm, set of 4"), row("mixed_set", "Mixed set", "4 pcs 1×1 + 2 pcs 2×2")],
      columns: [row("print_my_photo", "Print my photo"), row("shoot_in_shop", "Shoot in shop")],
      extraAxis: null,
      notes: ["\"Print my photo\" = student uploads a photo. \"Shoot in shop\" = student comes in for the photo."],
      priceNote: PRICE_NOTE,
    },
    units: { fixed: null, choices: [{ code: "set" }, PIECE], default: "set", allowOther: true },
    readyChips: { choices: ["same_day", "next_day"], default: "same_day" },
  }),
  soon("ap_booklets", "booklets", 30, "Booklets", "Saddle, ring, soft bound", "booklet"),
  soon("ap_risograph", "risograph", 40, "Risograph printing", "Bulk copies", "printer"),
  soon("ap_binding_hardbound", "binding_hardbound", 50, "Binding & hardbound", "Thesis, hardbound", "binding"),
  open({
    id: "ap_flyers", subcategoryCode: "flyers", sortOrder: 110,
    name: "Flyers", subtitle: "A6 to A4, one or two sides", symbol: "flyer",
    bigOrderLimit: { quantity: 1000, unit: "pcs" },
    table: {
      title: "Your base prices",
      subtitle: "Full colour, whole pesos. Leave a box empty if you don't make it.",
      rowHeader: "Size",
      rows: [row("a6", "A6", "postcard size"), row("a5", "A5", "half of A4"), row("a4", "A4", "whole sheet"), row("short", "Short", "8.5 × 11 in")],
      columns: [row("one_side", "One side"), row("two_sides", "Two sides")],
      extraAxis: null, notes: [], priceNote: PRICE_NOTE,
    },
    units: { fixed: null, choices: [PIECE, pack("pack", 100)], default: "pack", allowOther: true },
    minimumOrder: { default: 100, word: "pcs", hint: "Smallest order you take" },
    readyChips: { choices: ["next_day", "2_3_days", "4_7_days"], default: "2_3_days" },
  }),
  open({
    id: "ap_brochures", subcategoryCode: "brochures", sortOrder: 120,
    name: "Brochures", subtitle: "Bi-fold, tri-fold, company profile", symbol: "brochure",
    bigOrderLimit: { quantity: 1000, unit: "pcs" },
    table: {
      title: "Your base prices",
      subtitle: "A4, full colour both sides. Folding included. Leave a box empty if you don't make it.",
      rowHeader: "Size", // As drawn; the rows are folds (plan section 2, item 2).
      rows: [row("bi_fold", "Bi-fold", "folded in 2"), row("tri_fold", "Tri-fold", "folded in 3"), row("z_fold", "Z-fold", "folded like a Z"), row("company_profile", "Company profile", "stapled, up to 8 pages")],
      columns: [row("matte_150gsm", "Matte 150gsm"), row("glossy", "Glossy")],
      extraAxis: null, notes: [], priceNote: PRICE_NOTE,
    },
    units: { fixed: null, choices: [PIECE, pack("pack", 100)], default: "pack", allowOther: true },
    minimumOrder: { default: 100, word: "pcs", hint: "Smallest order you take" },
    readyChips: { choices: ["next_day", "2_3_days", "4_7_days"], default: "2_3_days" },
  }),
  open({
    id: "ap_stickers", subcategoryCode: "stickers_packaging_labels", sortOrder: 130,
    name: "Stickers & labels", subtitle: "Sheets, vinyl, die-cut", symbol: "sticker",
    bigOrderLimit: { quantity: 1000, unit: "pcs" },
    tabs: [
      { key: "per_sheet", label: "Per sheet", hint: "fixed price", status: "open" },
      {
        // Needs Ask price for regular orders (plan S6); "not available yet" (pending CEO C11).
        key: "per_logo", label: "Per logo", hint: "ask price", status: "soon",
        minimumOrder: { default: 100, word: "logos", hint: "You can change this any time" },
        choices: [
          { key: "cuts", label: "Cuts you offer", values: [row("kiss_cut", "Kiss cut"), row("die_cut", "Die cut"), row("print_only", "Print only")] },
          { key: "materials", label: "Materials", values: [row("vinyl", "Vinyl"), row("matte_paper", "Matte paper"), row("glossy_paper", "Glossy paper"), row("clear", "Clear"), row("holographic", "Holographic")] },
        ],
      },
    ],
    table: {
      title: "Stickers",
      subtitle: "Set one or both ways to sell.",
      rowHeader: "Sticker",
      rows: [row("matte_paper", "Matte paper", "sticker paper"), row("glossy_paper", "Glossy paper", "sticker paper"), row("vinyl", "Vinyl", "waterproof"), row("clear", "Clear", "see-through")],
      columns: [row("print_only", "Print only"), row("kiss_cut", "Kiss cut"), row("die_cut", "Die cut")],
      extraAxis: { key: "sheet_size", label: "Sheet size", values: [row("a4", "A4"), row("a3", "A3")] },
      notes: ["Kiss cut stays on the sheet, peel off. Die cut is cut out one by one."],
      priceNote: PRICE_NOTE,
    },
    units: { fixed: "sheet", choices: [], default: "sheet", allowOther: false },
    minimumOrder: { default: 1, word: "sheets", hint: "Per order" },
    // The drawn screen shows no Ready in chips but "Clients see … next day".
    readyChips: { choices: ["next_day"], default: "next_day" },
  }),
  open({
    id: "ap_business_cards", subcategoryCode: "business_cards", sortOrder: 140,
    name: "Business cards", subtitle: "Standard, matte, glossy, textured", symbol: "business_card",
    bigOrderLimit: { quantity: 1000, unit: "pcs" },
    table: {
      title: "Your base prices",
      subtitle: "Whole pesos. Leave a box empty if you don't make it.",
      rowHeader: "Size",
      rows: [row("standard", "Standard"), row("matte", "Matte"), row("glossy", "Glossy"), row("textured", "Textured")],
      columns: [row("one_side", "One side"), row("two_sides", "Two sides")],
      extraAxis: null, notes: [], priceNote: PRICE_NOTE,
    },
    units: { fixed: null, choices: [PIECE, pack("box", 100)], default: "box", allowOther: true },
    minimumOrder: { default: 100, word: "pcs", hint: "Smallest order you take" },
    readyChips: { choices: ["same_day", "next_day", "2_3_days"], default: "2_3_days" },
  }),
  soon("ap_posters_standees", "posters_standees", 150, "Posters & standees", "Large prints, roll-up stands", "standee"),
  soon("ap_tarpaulins_banners", "tarpaulins_outdoor_banners", 160, "Tarpaulins & banners", "Eco-solvent, UV", "banner"),
  open({
    // One service across three plotting subcategories; it keeps the one the
    // Express engine reads (plan B13).
    id: "ap_plans", subcategoryCode: "blueprint_cad_plotting", sortOrder: 210,
    name: "Plans", subtitle: "Whiteprint, Blueprint", symbol: "plans", express: "plans",
    bigOrderLimit: { quantity: 100, unit: "sheets" },
    table: {
      title: "Your base prices",
      subtitle: "Price per sheet, whole pesos. Leave a box empty if you don't make it.",
      rowHeader: "Per sheet",
      rows: [
        row("whiteprint_bw", "Whiteprint", "B&W lines", { renamable: true, express: { planType: "whiteprint", tiers: ["bw"] } }),
        row("whiteprint_colour", "Whiteprint", "colour lines", { renamable: true, express: { planType: "whiteprint", tiers: ["colour"] } }),
        row("blue_ink", "Blue ink", "on white paper", { renamable: true, express: { planType: "blue_ink", tiers: ["blue"] } }),
        row("blue_paper", "Blue paper", null, { renamable: true, express: { planType: "blue_paper", tiers: ["blue"] } }),
      ],
      columns: [
        row("a2_20x30", "A2", "20×30", { express: { sizes: ["a2", "20x30"] } }),
        row("a1_24x36", "A1", "24×36", { express: { sizes: ["a1", "24x36"] } }),
        row("30x40", "30×40", "in", { express: { sizes: ["30x40"] } }),
        // A 36×42 sheet paired with A0, which Davao shops call A0 (CEO Q6).
        row("a0", "A0", "36×42", { express: { sizes: ["a0", "36x42"] } }),
      ],
      extraAxis: null,
      notes: [
        "Tap a name to add what you call it. Students see your name and the type.",
        "A2 and 20×30 share one price, same for A1 and 24×36.",
        "Plans print on one side. Every filled box takes Express orders.",
      ],
      priceNote: FIXED_PRICE_NOTE,
    },
    units: { fixed: "sheet", choices: [], default: "sheet", allowOther: false },
    expressReadyMinutes: { choices: [30, 60, 120], sameDay: true, default: 60 },
    goLive: "auto",
  }),
  open({
    // Rows and columns from report 7C573DCD (gridgo-api#562, supplier#347).
    id: "ap_shirts", subcategoryCode: "custom_apparel", sortOrder: 310,
    name: "Shirts", subtitle: "Plain, sport, office", symbol: "shirt",
    bigOrderLimit: { quantity: 50, unit: "pcs" },
    table: {
      title: "Your base prices",
      subtitle: "Price per shirt, shirt and full colour print included. Leave a box empty if you don't make it.",
      rowHeader: "Shirt",
      rows: [row("plain_shirt", "Plain shirt", "T-shirt, 220 GSM"), row("sport_shirt", "Sport shirt", "dri-fit, sublimation"), row("office_shirt", "Office shirt", "polo or uniform")],
      columns: [row("front_only", "Front only"), row("front_back", "Front + back")],
      extraAxis: null,
      notes: ["Sizes S to XL. 2XL and up, or the client's own shirt: talk in chat."],
      priceNote: PRICE_NOTE,
    },
    units: { fixed: null, choices: [{ code: "shirt" }, pack("dozen", 12, false)], default: "shirt", allowOther: true },
    // The minimum-order control, as on Flyers (CEO Q12); the shop sets its own.
    minimumOrder: { default: 1, word: "shirts", hint: "Smallest order you take" },
    readyChips: { choices: ["next_day", "2_3_days", "4_7_days"], default: "4_7_days" },
  }),
  // Report 7C573DCD (gridgo-api#562): Jackets stay SOON under Corporate & Event Merchandise.
  soon("ap_jackets", "custom_apparel", 320, "Jackets", "Hoodies, windbreakers, varsity", "jacket"),
];

/**
 * The seeded Add products services. The seed appends missing IDs and brings
 * rows nobody has edited up to this revision (`src/add-products-revision.js`).
 */
export function defaultAddProductsServices() {
  return SERVICES.map((service) => ({ ...structuredClone(service), active: true, version: 1 }));
}
