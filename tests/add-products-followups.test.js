// Follow-ups from the final review of the Express-from-table release (S3):
// every Express read sees an Add products table through the switch predicate.
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, audit, AT } from "./fixtures/reschedule.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { routeSupplierCatalog } from "../src/catalog-routes.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { catalogItemBlockers } from "../src/supplier-catalog.js";
import { appendUnavailableExpressShops } from "../src/express-unavailable-shops.js";
import { projectListingGroup } from "../src/order-match.js";
import { listingExpress } from "../src/express.js";
import { riderExpressOwners } from "../src/postgres-store.js";

const LINES = { document_publication: "service_documents", specialized_prototyping: "service_plans" };

function setup() {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.productSetupRequests = [];
  s.settings.addProducts = { enabled: true, autoApprove: false };
  const base = s.supplierServices.find((x) => x.id === "service_supplier");
  for (const [categoryCode, serviceId] of Object.entries(LINES)) {
    s.supplierServices.push({ ...structuredClone(base), id: serviceId, categoryCode });
    s.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: "pdf" });
  }
  return s;
}
let n = 0;
const call = (s, actor, method, path, body = {}) =>
  routeSupplierCatalog({ store: s, user: actors[actor] || actor, req: { method, headers: {} }, url: new URL(path, "http://api.test"),
    readBody: async () => structuredClone(body), id: (prefix) => `${prefix}_f${++n}`, now: () => AT, audit });

async function approvedDocumentsTable(s) {
  const saved = await call(s, "supplier", "POST", "/me/template-products",
    { addProductsServiceId: "ap_document_printing", readyTime: 15, prices: [{ optionKey: "bw.a4", priceMinor: 300 }] });
  assert.equal(saved.status, 201);
  const item = s.catalogItems.find((i) => i.id === saved.body.item.id);
  assert.equal((await call(s, "ops", "POST", `/ops/catalog-reviews/${item.id}/decision`, { expectedVersion: item.version, status: "approved" })).status, 200);
  return item;
}

test("a home printer's switched-off table is held like an earlier table: no home listing, no pin", async () => {
  const s = setup();
  const item = await approvedDocumentsTable(s);
  // Only the table: the shop's other listings are not document printing.
  s.catalogItems = s.catalogItems.filter((i) => i.supplierId !== "supplier" || i.id === item.id);
  const profile = s.supplierProfiles.find((p) => p.userId === "supplier");
  profile.homePrinter = { barangay: "Test barangay", pinConsent: { at: AT, accepted: true }, privacyAgreement: { at: AT, accepted: true },
    startedAt: AT, starterApprovedAt: AT, online: true, location: { ...profile.shop, at: AT }, consecutiveMisses: 0 };
  profile.supplierType = "home";
  const home = () => catalogItemBlockers(s, item, { publicOnly: true, at: AT, express: true }).includes("home_documents_only");
  assert.equal(home(), false, "switch on: a home printer sells its Documents table on Express");
  s.settings.addProducts.enabled = false;
  assert.equal(home(), true, "switch off: the table has no Express flag, exactly as an earlier table");
  const pins = appendUnavailableExpressShops(s, actors.client, { productType: "documents", fulfillmentMode: "pickup", location: profile.shop }, AT,
    { shops: [] }, [], []);
  assert.equal(pins.shops.some((shop) => shop.supplierId === "supplier"), false, "no express_off pin for the switched-off table");
});

test("a group of Express table lines is projected as an Express listing (settings passed, not the array index)", async () => {
  const s = setup();
  const item = await approvedDocumentsTable(s);
  const lines = [{ id: "line_1", catalogItemId: item.id, quantity: 1, expressPrint: { paper: "a4" } }];
  const projected = () => projectListingGroup(s, lines, { now: AT }).projection.scheduling.expressListing;
  assert.equal(projected(), true, "switch on: the approved table is an Express listing");
  assert.equal(projected(), listingExpress(item, s.settings));
});

test("the rider map loads a night queue for a table listing only while the switch is on", async () => {
  // Raw supplier_catalog_items rows, as the rider-map page reads them.
  const rows = [
    { supplier_id: "older", express: true, template_data: null },
    { supplier_id: "table", express: true, template_data: { addProductsServiceId: "ap_document_printing", addProductsExpress: "documents" } },
    { supplier_id: "regular", express: false, template_data: { addProductsServiceId: "ap_flyers", addProductsExpress: null } },
  ];
  assert.deepEqual([...riderExpressOwners(rows, { addProducts: { enabled: true } })].sort(), ["older", "table"]);
  assert.deepEqual([...riderExpressOwners(rows, { addProducts: { enabled: false } })], ["older"]);
  assert.deepEqual([...riderExpressOwners(rows, {})], ["older"], "absent switch is off");
});
