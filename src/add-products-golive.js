/**
 * Files a shop accepts and "Save and go live" (gridgo-supplier#347, server
 * part 4). Contract: docs/PRODUCT_TEMPLATES_API.md#files-and-save-and-go-live.
 *
 * - `PUT /me/accepted-formats` writes "Same for all my services": one set of
 *   file types and links to every one of the shop's service lines. A listing
 *   with its own files (an override) keeps them unless the shop names it.
 * - `POST /me/add-products/save` saves every service the shop set up, through
 *   the single-service table save (src/add-products-save.js), in one
 *   transaction: all or nothing. A refusal names the service and its step.
 *
 * - `PUT /ops/shops/:supplierId/accepted-formats` is the same write for
 *   Operations and Super Admin, with a required `reason`; it is live at once,
 *   audited with before and after, and the shop is told (src/add-products-staff.js).
 *
 * All answer `409 add_products_disabled` while `addProducts.enabled` is off.
 * Nothing here writes a listing, line or price the shop did not send.
 */
import { identityHasMembership } from "./authorization-context.js";
import { CatalogError, assertExpectedVersion, bumpVersion, privateCatalogItem } from "./supplier-catalog.js";
import { listingSnapshot, sensitiveSnapshot, startListingReview } from "./catalog-review-state.js";
import { catalogReviewNotice } from "./catalog-review-routes.js";
import { fail } from "./product-template-common.js";
import {
  addProductsFormatCodes,
  assertAddProductsEnabled,
  isAddProductsItem,
  saveAddProductsTable,
} from "./add-products-save.js";
import { addProductsResult } from "./add-products-holds.js";
import { listingFiles, staffEditNotice, staffReason } from "./add-products-staff.js";

const MAX_SERVICES = 20;
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const invalid = (code, message, field, status = 400, details = {}) => fail(code, message, status, { ...(field ? { field } : {}), ...details });

function only(body, allowed, field) {
  const unknown = Object.keys(body).find((k) => !allowed.includes(k));
  if (unknown) invalid("invalid_template_request", `Unknown field ${unknown}.`, field ? `${field}.${unknown}` : unknown);
}

/** The service lines a "Same for all my services" choice writes. */
function lineProjection(store, line) {
  return {
    id: line.id,
    categoryCode: line.categoryCode,
    state: line.state,
    version: line.version || 1,
    acceptedFormats: (store.supplierServiceFileFormats || []).filter((r) => r.supplierServiceId === line.id).map((r) => r.formatCode).sort(),
  };
}

/**
 * Write one set of formats to every one of the shop's service lines. `items`
 * names the shop's own Add products listings that leave their own files for
 * this set (`{id, expectedVersion}`); every other listing keeps its files.
 */
export function applyAcceptedFormats(store, supplierId, body, args, prefix = "") {
  const at = args.now();
  if (!isObject(body)) invalid("invalid_template_request", "Send {formatCodes, expectedVersions}.", prefix || null);
  // In the save, a listing being saved takes its files from its own `files`.
  only(body, prefix ? ["formatCodes", "expectedVersions"] : ["formatCodes", "expectedVersions", "items"], prefix);
  const field = (name) => (prefix ? `${prefix}.${name}` : name);
  const formatCodes = addProductsFormatCodes(store, body.formatCodes, field("formatCodes"));
  const lines = (store.supplierServices || []).filter((line) => line.supplierId === supplierId);
  if (!lines.length) invalid("template_service_required", "Add a service line before choosing files.", field("expectedVersions"), 409);
  // Every line is written, so every line's version is checked: a line added or
  // edited since the app read them is a stale screen.
  const versions = body.expectedVersions;
  if (!isObject(versions) || Object.keys(versions).length !== lines.length
    || lines.some((line) => !Object.hasOwn(versions, line.id) || versions[line.id] !== (line.version || 1)))
    invalid("supplier_services_stale", "Your services changed. Refresh them and choose your files again.", field("expectedVersions"), 409,
      { currentVersions: Object.fromEntries(lines.map((line) => [line.id, line.version || 1])) });
  const items = body.items == null ? [] : body.items;
  if (!Array.isArray(items) || items.length > 200) invalid("invalid_template_request", "Send items as a list of {id, expectedVersion}.", field("items"));
  const chosen = items.map((entry, i) => {
    if (!isObject(entry)) invalid("invalid_template_request", "Send each item as {id, expectedVersion}.", field(`items[${i}]`));
    only(entry, ["id", "expectedVersion"], field(`items[${i}]`));
    const item = (store.catalogItems || []).find((row) => row.id === entry.id && row.supplierId === supplierId);
    // Only listings saved from Add products follow this step; older listings keep their files.
    if (!item || !isAddProductsItem(item) || item.templateData.mergedInto)
      invalid("catalog_item_not_found", "Choose one of your Add products listings.", field(`items[${i}].id`), 404);
    if (entry.expectedVersion !== item.version)
      invalid("catalog_item_stale", "This product changed. Refresh it and try again.", field(`items[${i}].expectedVersion`), 409,
        { catalogItemId: item.id, currentVersion: item.version });
    // A staff change is live at once, so it never edits a listing waiting for review.
    if (args.staffEdit && (item.reviewStatus || "approved") !== "approved")
      invalid("add_products_staff_edit_pending_review", "Decide this listing's pending review first.", field(`items[${i}].id`), 409,
        { catalogItemId: item.id });
    return item;
  });
  if (new Set(chosen.map((item) => item.id)).size !== chosen.length) invalid("invalid_template_request", "Name each listing once.", field("items"));

  // Staff rows also carry the reason and the before and after values.
  const staff = args.staffEdit ? { reason: args.staffEdit.reason, staff: true } : null;
  for (const line of lines) {
    const previous = staff ? lineProjection(store, line).acceptedFormats : null;
    store.supplierServiceFileFormats = (store.supplierServiceFileFormats || []).filter((r) => r.supplierServiceId !== line.id);
    store.supplierServiceFileFormats.push(...formatCodes.map((formatCode) => ({ supplierServiceId: line.id, formatCode })));
    bumpVersion(line, at);
    args.audit?.(store, { actor: args.user, action: "supplier_service.formats_update", entityType: "supplier_service", entityId: line.id,
      detail: { formatCodes, addProducts: "same_for_all",
        ...(staff ? { ...staff, supplierId, before: { formatCodes: previous }, after: { formatCodes: [...formatCodes].sort() } } : {}) } });
  }
  for (const item of chosen) {
    const before = listingSnapshot(store, item);
    const previous = staff ? listingFiles(store, item) : null;
    const priorStatus = item.reviewStatus || "approved";
    store.catalogItemFileFormats = (store.catalogItemFileFormats || []).filter((r) => r.catalogItemId !== item.id);
    item.fileFormatMode = "inherit";
    item.templateData = { ...item.templateData, filesMode: "same_for_all" };
    // A listing's own files are part of its checked listing, as on the
    // per-listing route; a staff change (on an approved listing) is live at once.
    if (!staff && sensitiveSnapshot(before) !== sensitiveSnapshot(listingSnapshot(store, item))) {
      startListingReview(store, item, before);
      if (priorStatus !== "pending") catalogReviewNotice(store, item, args, "catalog_review_pending");
    }
    bumpVersion(item, at);
    args.audit?.(store, { actor: args.user, action: "catalog_item.formats_update", entityType: "supplier_catalog_item", entityId: item.id,
      detail: { mode: "inherit", addProducts: "same_for_all",
        ...(staff ? { ...staff, supplierId, before: previous, after: listingFiles(store, item) } : {}) } });
  }
  return { formatCodes, services: lines.map((line) => lineProjection(store, line)), itemIds: chosen.map((item) => item.id) };
}

// Which step of the flow a refusal sends the shop back to.
function stepFor(error) {
  const field = String(error.details?.field || "");
  if (["template_service_required", "add_products_service_not_found", "add_products_service_not_open"].includes(error.code)) return "services";
  if (field.startsWith("files") || error.code === "invalid_file_format") return "files";
  if (field === "readyTime" || error.code === "invalid_ready_time") return "ready_time";
  return "prices";
}

/** Save every service in order; the first refusal fails the whole save, naming its service. */
function saveServices(store, supplierId, entries, args) {
  if (!Array.isArray(entries) || !entries.length) invalid("invalid_template_request", "Choose at least one service to save.", "services");
  if (entries.length > MAX_SERVICES) invalid("invalid_template_request", `Save at most ${MAX_SERVICES} services at once.`, "services");
  const seen = new Set();
  return entries.map((entry, index) => {
    const serviceId = isObject(entry) ? entry.addProductsServiceId : undefined;
    try {
      if (!isObject(entry)) invalid("invalid_template_request", "Send each service as an object.", null);
      if (seen.has(serviceId)) invalid("invalid_template_request", "Send each service once.", "addProductsServiceId");
      seen.add(serviceId);
      // A missing service ID never matches a listing (the save answers 404 at step services).
      const existing = typeof serviceId === "string" && serviceId ? (store.catalogItems || []).find((i) => i.supplierId === supplierId
        && i.templateData?.addProductsServiceId === serviceId && !i.templateData?.mergedInto) : null;
      // An existing table is updated with its version, never duplicated.
      if (existing) assertExpectedVersion({ headers: {} }, entry, "catalog_item_stale", existing.version);
      else if (entry.expectedVersion != null)
        invalid("catalog_item_stale", "This product is no longer there. Refresh Add products.", "expectedVersion", 409);
      const item = saveAddProductsTable(store, supplierId, entry, args, existing || null);
      return { addProductsServiceId: serviceId, item };
    } catch (error) {
      if (!(error instanceof CatalogError) && !(error?.status && error?.code)) throw error;
      const details = error.details || {};
      throw new CatalogError(error.status, error.code, error.message, {
        ...details,
        ...(details.field ? { field: `services[${index}].${details.field}` } : { field: `services[${index}]` }),
        serviceIndex: index,
        addProductsServiceId: typeof serviceId === "string" ? serviceId : null,
        step: stepFor(error),
      });
    }
  });
}

export async function routeAddProductsGoLive(args) {
  const { req, url, store, user } = args;
  const path = url.pathname;
  const files = path === "/me/accepted-formats";
  const save = path === "/me/add-products/save";
  const staffFiles = path.match(/^\/ops\/shops\/([^/]+)\/accepted-formats$/);
  if (staffFiles) return staffAcceptedFormats(args, decodeURIComponent(staffFiles[1]));
  if (!files && !save) return null;
  if (!user) fail("unauthorized", "Sign in first.", 401);
  if (!identityHasMembership(user, "supplier")) fail("forbidden", "This role cannot manage products.", 403);
  if ((files && req.method !== "PUT") || (save && req.method !== "POST")) return null;
  assertAddProductsEnabled(store);
  const body = await args.readBody(req);
  if (!isObject(body)) invalid("invalid_template_request", "Send a JSON object.");
  if (files) {
    const result = applyAcceptedFormats(store, user.id, body, args);
    return {
      status: 200,
      body: { acceptedFormats: result.formatCodes, services: result.services,
        items: result.itemIds.map((id) => privateCatalogItem(store, store.catalogItems.find((i) => i.id === id))) },
      mutated: true,
    };
  }
  only(body, ["services", "acceptedFormats"]);
  // "Same for all my services" first, so every saved table is checked with
  // the files it will take.
  let formats = null;
  try {
    if (body.acceptedFormats != null) formats = applyAcceptedFormats(store, user.id, body.acceptedFormats, args, "acceptedFormats");
  } catch (error) {
    if (error instanceof CatalogError) throw new CatalogError(error.status, error.code, error.message, { ...error.details, step: "files" });
    throw error;
  }
  const saved = saveServices(store, user.id, body.services, args);
  const at = args.now();
  return {
    status: 200,
    body: {
      items: saved.map(({ addProductsServiceId, item }) => ({
        addProductsServiceId,
        ...addProductsResult(store, item, at),
        item: privateCatalogItem(store, item),
      })),
      acceptedFormats: formats ? { formatCodes: formats.formatCodes, services: formats.services } : null,
    },
    mutated: true,
  };
}

/** `PUT /ops/shops/:supplierId/accepted-formats`: the shop's own write, by staff, live at once. */
async function staffAcceptedFormats(args, supplierId) {
  const { req, store, user } = args;
  if (req.method !== "PUT") return null;
  if (!user) fail("unauthorized", "Sign in first.", 401);
  if (!["ops_admin", "super_admin"].some((role) => identityHasMembership(user, role)))
    fail("forbidden", "This role cannot manage a shop's files.", 403);
  assertAddProductsEnabled(store);
  const raw = await args.readBody(req);
  if (!isObject(raw)) invalid("invalid_template_request", "Send a JSON object.");
  const staffEdit = staffReason(raw);
  const result = applyAcceptedFormats(store, supplierId, staffEdit.body, { ...args, staffEdit });
  staffEditNotice(store, args, {
    supplierId,
    title: "GRIDGO changed the files you accept",
    staffTitle: "GRIDGO changed the files a shop accepts",
    body: `Reason: ${staffEdit.reason}`,
  });
  return {
    status: 200,
    body: { acceptedFormats: result.formatCodes, services: result.services,
      items: result.itemIds.map((id) => privateCatalogItem(store, store.catalogItems.find((i) => i.id === id), { staff: true })) },
    mutated: true,
  };
}
