/**
 * The shop "Add products" catalogue (gridgo-supplier#347, server PR S1).
 *
 * An Add products service is a product template that carries an `addProducts`
 * block (template v2). The block, plus `table`, `units`, `minimumOrder`,
 * `readyChips` and `expressReadyMinutes`, is everything the shop app needs to
 * draw the Category, Services and Price steps, so a new service is a template
 * row, not a new screen. v2 templates use their own IDs (`ap_*`): the v1
 * templates shops already priced are never rewritten, and the v1 picker and
 * the v1 template-product routes never see a v2 template.
 *
 * Saving a v2 table is a later release. Nothing here writes a listing, a
 * price, an order or a snapshot.
 */
import { defaultProductTemplates, READY_TIME_CHIPS } from "./product-template-data.js";
import { fail, object } from "./product-template-common.js";
import { defaultTaxonomy } from "./taxonomy.js";
export { addProductsSettings, validateAddProductsSettings } from "./add-products-settings.js";

export const ADD_PRODUCTS_STATUSES = ["open", "soon"];
export const ADD_PRODUCTS_UNIT_CODES = ["page", "sheet", "pc", "pack", "box", "set", "shirt", "dozen"];
const PACK_UNITS = ["pack", "box", "dozen"];
const MAX_TABLE_CELLS = 200;
const KEY = /^[a-z0-9][a-z0-9_]{0,39}$/;
const SYMBOL = /^[a-z][a-z0-9_]{0,39}$/;

// The Express price rows the table maps onto (supplier_catalog_express_prices).
const EXPRESS = {
  documents: { subcategoryCode: "document_printing", columns: { papers: ["a4", "short", "long", "a3"] }, rowTiers: ["bw", "light", "full"] },
  plans: {
    subcategoryCode: "blueprint_cad_plotting",
    columns: { sizes: ["20x30", "24x36", "30x40", "a2", "a1", "a0"] },
    planTiers: { whiteprint: ["bw", "colour"], blue_ink: ["blue"], blue_paper: ["blue"] },
  },
};

export const isAddProductsTemplate = (template) => Boolean(template && Object.hasOwn(template, "addProducts"));

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const bad = (message, field) => fail("invalid_template_table", message, 400, field ? { field } : {});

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
  object(value);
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
  const allowed = spec.planTiers[value.planType];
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
  if (table.notes != null) list(table.notes, 0, 6, `${field}.notes`).forEach((n, i) => words(n, 240, `${field}.notes[${i}]`));
  if (table.priceNote != null) {
    only(table.priceNote, ["title", "body"], `${field}.priceNote`);
    words(table.priceNote.title, 60, `${field}.priceNote.title`);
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
  const rows = list(tabs, 2, 4, "addProducts.tabs");
  rows.forEach((tab, i) => {
    const field = `addProducts.tabs[${i}]`;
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
  uniqueKeys(rows, "addProducts.tabs");
  // The table is the first tab; a tab without a table (Stickers per logo) is
  // only a placeholder until its own release opens it.
  if (rows[0].status !== "open" || rows[0].choices != null) bad("The first tab is the open price table.", "addProducts.tabs[0]");
  if (rows.slice(1).some((t) => t.status === "open")) bad("Only the price-table tab can be open in this release.", "addProducts.tabs");
}

/**
 * Validate the v2 keys of a template and return the options and option lists
 * derived from its table. Called by `PUT /ops/product-templates/:id` before the
 * v1 checks; the derived options replace whatever the caller sent, so a table
 * and its option keys can never disagree.
 */
export function validateAddProductsTemplate(store, template) {
  const ap = template.addProducts;
  only(ap, ["status", "serviceName", "subtitle", "symbol", "sortOrder", "express", "tabs", "bigOrderLimit"], "addProducts");
  if (!ADD_PRODUCTS_STATUSES.includes(ap.status)) bad("Use open or soon.", "addProducts.status");
  words(ap.serviceName, 60, "addProducts.serviceName");
  words(ap.subtitle, 120, "addProducts.subtitle");
  if (typeof ap.symbol !== "string" || !SYMBOL.test(ap.symbol)) bad("Use a lowercase symbol name.", "addProducts.symbol");
  integer(ap.sortOrder, 0, 999, "addProducts.sortOrder");
  if (ap.express != null) {
    if (!EXPRESS[ap.express]) bad("Use documents, plans or null.", "addProducts.express");
    if (template.subcategoryCode !== EXPRESS[ap.express].subcategoryCode) bad("Express services keep the subcategory the Express engine reads.", "addProducts.express");
  }
  if (ap.tabs != null) validateTabs(ap.tabs);
  if (ap.bigOrderLimit != null) {
    only(ap.bigOrderLimit, ["quantity", "unit"], "addProducts.bigOrderLimit");
    integer(ap.bigOrderLimit.quantity, 1, 1_000_000, "addProducts.bigOrderLimit.quantity");
    words(ap.bigOrderLimit.unit, 20, "addProducts.bigOrderLimit.unit");
  }
  const express = ap.express || null;
  const v2Keys = ["table", "units", "minimumOrder", "readyChips", "expressReadyMinutes"];
  if (ap.status === "soon") {
    // A SOON card needs no table yet; a table drawn early is still checked.
    if (template.table != null) validateTable(template.table, express);
    if (template.units != null) validateUnits(template.units);
    if (template.minimumOrder != null) validateMinimum(template.minimumOrder, "minimumOrder");
    if (template.readyChips != null) validateReadyChips(template.readyChips);
    if (template.expressReadyMinutes != null) validateExpressReady(template.expressReadyMinutes);
  } else {
    for (const k of ["table", "units"]) if (template[k] == null) bad(`An open service needs ${k}.`, k);
    validateTable(template.table, express);
    validateUnits(template.units);
    if (template.minimumOrder != null) validateMinimum(template.minimumOrder, "minimumOrder");
    if (express) {
      if (template.readyChips != null) bad("Express services use Express ready times.", "readyChips");
      if (template.expressReadyMinutes == null) bad("An Express service needs Express ready times.", "expressReadyMinutes");
      validateExpressReady(template.expressReadyMinutes);
    } else {
      if (template.expressReadyMinutes != null) bad("Only Express services use Express ready times.", "expressReadyMinutes");
      if (template.readyChips == null) bad("An open service needs ready-time chips.", "readyChips");
      validateReadyChips(template.readyChips);
    }
  }
  for (const k of v2Keys) if (!Object.hasOwn(template, k)) bad(`Send ${k} (null when unused).`, k);
  if (template.express !== Boolean(express)) bad("The template express switch must match addProducts.express.", "express");
  return template.table ? derivedOptions(template.table) : { options: template.options, optionLists: template.optionLists };
}

/** Stable option keys: `<row>.<column>[.<extra>]`, one per box. */
export function derivedOptions(table) {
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
          specBinding: null,
          axes: { row: row.key, column: column.key, ...(extra ? { extra: extra.key } : {}) },
        });
  const optionLists = [
    ...(table.extraAxis ? [{ name: table.extraAxis.label, options: table.extraAxis.values.map((v) => v.label) }] : []),
    { name: table.rowHeader, options: table.rows.map(rowLabel) },
    { name: "Column", options: table.columns.map((c) => c.label) },
  ];
  return { options, optionLists };
}

/* ------------------------------------------------------------------ */
/* Read route                                                          */
/* ------------------------------------------------------------------ */

const bySort = (a, b) => a.sortOrder - b.sortOrder || String(a.code || a.templateId).localeCompare(String(b.code || b.templateId));

/** `GET /me/add-products`: the Category and Services steps for the signed-in shop. */
export function addProductsCatalogue(store, supplierId) {
  const categories = (store.taxonomy?.categories || []).filter((c) => c.active !== false);
  const subcategories = new Map((store.taxonomy?.subcategories || []).map((s) => [s.code, s]));
  const services = (store.productTemplates || [])
    .filter((t) => isAddProductsTemplate(t) && t.active !== false
      && categories.some((c) => c.code === t.categoryCode)
      && subcategories.get(t.subcategoryCode)?.active !== false)
    .map((t) => ({
      templateId: t.id,
      templateVersion: t.version,
      categoryCode: t.categoryCode,
      subcategoryCode: t.subcategoryCode,
      name: t.addProducts.serviceName,
      subtitle: t.addProducts.subtitle,
      symbol: t.addProducts.symbol,
      status: t.addProducts.status,
      express: t.addProducts.express || null,
      sortOrder: t.addProducts.sortOrder,
      tabs: t.addProducts.tabs || null,
      bigOrderLimit: t.addProducts.bigOrderLimit || null,
      table: t.table ?? null,
      units: t.units ?? null,
      minimumOrder: t.minimumOrder ?? null,
      readyChips: t.readyChips ?? null,
      expressReadyMinutes: t.expressReadyMinutes ?? null,
      options: t.addProducts.status === "open" ? t.options : [],
      addedItemIds: (store.catalogItems || [])
        .filter((i) => i.supplierId === supplierId && i.templateData?.templateId === t.id && !i.templateData?.mergedInto)
        .map((i) => i.id),
    }))
    .sort(bySort);
  return {
    categories: categories
      .map((c) => {
        const own = services.filter((s) => s.categoryCode === c.code);
        const openCount = own.filter((s) => s.status === "open").length;
        return {
          code: c.code,
          name: c.name,
          shortName: c.shortName || c.name,
          subtitle: c.addProducts?.subtitle ?? null,
          symbol: c.addProducts?.symbol ?? null,
          sortOrder: c.addProducts?.sortOrder ?? 1000 + (c.sortOrder ?? 0),
          status: openCount ? "open" : "soon",
          openCount,
          soonCount: own.length - openCount,
        };
      })
      .sort(bySort),
    services,
    readyTimes: READY_TIME_CHIPS,
  };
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
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some((k) => !["subtitle", "symbol", "sortOrder"].includes(k))) invalid("addProducts");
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
const row = (k, label, hint = null, extra = {}) => ({ key: k, label, hint, ...extra });
const PIECE = { code: "pc" };
const pack = (code, qty, editable = true) => ({ code, packQty: qty, editable });

const SERVICES = [
  {
    id: "ap_document_printing", source: "document_printing", sortOrder: 10,
    addProducts: { serviceName: "Document printing", subtitle: "A4, Short, Long, A3 · B&W or colour", symbol: "document", express: "documents" },
    table: {
      title: "Your base prices",
      subtitle: "Price per page, whole pesos. Leave a box empty if you don't print it.",
      rowHeader: "Per page",
      rows: [
        row("bw", "B&W", "black text", { express: { tiers: ["bw"] } }),
        // One Colour box writes both Express colour tiers (pending CEO C3).
        row("colour", "Colour", "any colour on page", { express: { tiers: ["light", "full"] } }),
      ],
      columns: ["a4", "short", "long", "a3"].map((p) => ({ key: p, label: p === "a4" || p === "a3" ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1), hint: null, express: { papers: [p] } })),
      extraAxis: null,
      notes: [
        "Two-sided prints cost two pages.",
        "GRIDGO checks each page's colour, so students pay B&W for pages without colour.",
        "Every filled box takes Express orders. You can change prices anytime from Home.",
      ],
      priceNote: PRICE_NOTE,
    },
    units: { fixed: "page", choices: [], default: "page", allowOther: false },
    minimumOrder: null, readyChips: null,
    expressReadyMinutes: { choices: [15, 30, 60, 120], sameDay: false, default: 15 },
  },
  {
    id: "ap_id_photos", source: "id_photos", sortOrder: 20,
    addProducts: { serviceName: "ID photos", subtitle: "1×1, 2×2, passport", symbol: "id_photo", express: null },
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
    minimumOrder: null,
    readyChips: { choices: ["same_day", "next_day"], default: "same_day" },
    expressReadyMinutes: null,
  },
  {
    id: "ap_booklets", source: "booklets", sortOrder: 30, soon: true,
    addProducts: { serviceName: "Booklets", subtitle: "Saddle, ring, soft bound", symbol: "booklet", express: null },
  },
  {
    id: "ap_risograph", source: "risograph", sortOrder: 40, soon: true,
    addProducts: { serviceName: "Risograph printing", subtitle: "Bulk copies", symbol: "printer", express: null },
  },
  {
    id: "ap_binding_hardbound", source: "binding_hardbound", sortOrder: 50, soon: true,
    addProducts: { serviceName: "Binding & hardbound", subtitle: "Thesis, hardbound", symbol: "binding", express: null },
  },
  {
    id: "ap_flyers", source: "flyers", sortOrder: 110,
    addProducts: { serviceName: "Flyers", subtitle: "A6 to A4, one or two sides", symbol: "flyer", express: null },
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
    expressReadyMinutes: null,
  },
  {
    id: "ap_brochures", source: "brochures", sortOrder: 120,
    addProducts: { serviceName: "Brochures", subtitle: "Bi-fold, tri-fold, company profile", symbol: "brochure", express: null },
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
    expressReadyMinutes: null,
  },
  {
    id: "ap_stickers", source: "stickers_packaging_labels", sortOrder: 130,
    addProducts: {
      serviceName: "Stickers & labels", subtitle: "Sheets, vinyl, die-cut", symbol: "sticker", express: null,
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
    },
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
    expressReadyMinutes: null,
  },
  {
    id: "ap_business_cards", source: "business_cards", sortOrder: 140,
    addProducts: { serviceName: "Business cards", subtitle: "Standard, matte, glossy, textured", symbol: "business_card", express: null },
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
    expressReadyMinutes: null,
  },
  {
    id: "ap_posters_standees", source: "posters_standees", sortOrder: 150, soon: true,
    addProducts: { serviceName: "Posters & standees", subtitle: "Large prints, roll-up stands", symbol: "standee", express: null },
  },
  {
    id: "ap_tarpaulins_banners", source: "tarpaulins_outdoor_banners", sortOrder: 160, soon: true,
    addProducts: { serviceName: "Tarpaulins & banners", subtitle: "Eco-solvent, UV", symbol: "banner", express: null },
  },
  {
    // One service across three plotting subcategories; it keeps the one the
    // Express engine reads (plan B13).
    id: "ap_plans", source: "blueprint_cad_plotting", sortOrder: 210,
    addProducts: { serviceName: "Plans", subtitle: "Whiteprint, Blueprint", symbol: "plans", express: "plans" },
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
        { key: "a2_20x30", label: "A2", hint: "20×30", express: { sizes: ["a2", "20x30"] } },
        { key: "a1_24x36", label: "A1", hint: "24×36", express: { sizes: ["a1", "24x36"] } },
        { key: "30x40", label: "30×40", hint: "in", express: { sizes: ["30x40"] } },
        // Labelled as drawn; no 36×42 Express size exists (pending CEO C6).
        { key: "a0", label: "A0", hint: "36×42", express: { sizes: ["a0"] } },
      ],
      extraAxis: null,
      notes: [
        "Tap a name to add what you call it. Students see your name and the type.",
        "A2 and 20×30 share one price, same for A1 and 24×36.",
        "Plans print on one side. Every filled box takes Express orders.",
      ],
      priceNote: PRICE_NOTE,
    },
    units: { fixed: "sheet", choices: [], default: "sheet", allowOther: false },
    minimumOrder: null, readyChips: null,
    expressReadyMinutes: { choices: [30, 60, 120], sameDay: true, default: 60 },
  },
  {
    // Rows from report 7C573DCD's later screen (plan B14).
    id: "ap_shirts", source: "custom_apparel", sortOrder: 310,
    addProducts: { serviceName: "Shirts", subtitle: "Plain, sport, office", symbol: "shirt", express: null },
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
    // No minimum drawn (pending CEO C12).
    minimumOrder: null,
    readyChips: { choices: ["next_day", "2_3_days", "4_7_days"], default: "4_7_days" },
    expressReadyMinutes: null,
  },
];

/**
 * The seeded Add products services. Each is a complete product template so it
 * also satisfies the v1 template rules; v1 facts the new flow does not show
 * (stock photo, machines, file types, price-range hint) come from the v1
 * template for the same subcategory. The seed appends missing IDs only.
 */
export function defaultAddProductsTemplates() {
  const v1 = defaultProductTemplates();
  const subcategories = defaultTaxonomy().subcategories;
  return SERVICES.map(({ id, source, sortOrder, soon, addProducts, table = null, units = null, minimumOrder = null, readyChips = null, expressReadyMinutes = null }) => {
    const base = v1.find((t) => t.subcategoryCode === source);
    const derived = table ? derivedOptions(table) : { options: [], optionLists: [] };
    return {
      id,
      name: addProducts.serviceName,
      description: `${addProducts.serviceName}: ${addProducts.subtitle}.`,
      categoryCode: subcategories.find((s) => s.code === source).categoryCode,
      subcategoryCode: source,
      group: "add_products",
      unit: units?.fixed === "page" ? "page" : units?.fixed === "sheet" ? "sheet" : "piece",
      options: derived.options,
      optionLists: derived.optionLists,
      stockPhotos: structuredClone(base.stockPhotos),
      fileTypes: [...base.fileTypes],
      clientTips: [...base.clientTips],
      express: Boolean(addProducts.express),
      machinesNeeded: [...base.machinesNeeded],
      priceRange: { ...base.priceRange },
      addProducts: { status: soon ? "soon" : "open", ...addProducts, sortOrder },
      table, units, minimumOrder, readyChips, expressReadyMinutes,
      active: true,
      version: 1,
    };
  });
}
