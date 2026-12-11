// Every code the readiness diagnostics can emit must carry a shop-facing step,
// and an unknown code must never take the whole route down (QA 11-12 Dec 2026, API-1).
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, audit, AT } from "./fixtures/reschedule.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { routeSupplierCatalog } from "../src/catalog-routes.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { catalogItemBlockers, supplierCatalogReadiness } from "../src/supplier-catalog.js";
import { supplierMatchBlockersFor } from "../src/supplier-eligibility.js";
import { homePrinterStatus } from "../src/home-printers.js";
import { READINESS_STEPS, readinessStep } from "../src/supplier-readiness.js";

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
  s.supplierServices.push({ ...structuredClone(base), id: "service_documents", categoryCode: "document_publication" });
  s.supplierServiceFileFormats.push({ supplierServiceId: "service_documents", formatCode: "pdf" });
  return s;
}
let n = 0;
const call = (s, actor, method, path, body = {}) =>
  routeSupplierCatalog({ store: s, user: actors[actor] || actor, req: { method, headers: {} }, url: new URL(path, "http://api.test"),
    readBody: async () => structuredClone(body), id: (prefix) => `${prefix}_r${++n}`, now: () => AT, audit });

async function documentsTableShop() {
  const s = setup();
  const saved = await call(s, "supplier", "POST", "/me/template-products",
    { addProductsServiceId: "ap_document_printing", readyTime: 15, prices: [{ optionKey: "bw.a4", priceMinor: 300 }] });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const item = s.catalogItems.find((i) => i.id === saved.body.item.id);
  assert.equal((await call(s, "ops", "POST", `/ops/catalog-reviews/${item.id}/decision`, { expectedVersion: item.version, status: "approved" })).status, 200);
  return { s, item };
}

// No readiness read in this file may fall back to the generic step.
function noUnknownSteps(t) {
  const warn = t.mock.method(console, "warn", () => {});
  t.after(() => {
    const unknown = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("readiness_step_unknown"));
    assert.deepEqual(unknown, []);
  });
}

test("a shop with an Express Document printing table gets its readiness", async (t) => {
  noUnknownSteps(t);
  const { s, item } = await documentsTableShop();
  const res = await call(s, "supplier", "GET", "/me/supplier-readiness");
  assert.equal(res.status, 200);
  const listing = res.body.operational.listings.find((row) => row.catalogItemId === item.id);
  assert.ok(listing, "the table is listed");
  // It sells on Express, so it is judged as Express and never reads "Express only".
  assert.equal(listing.missing.some((step) => step.code === "express_only"), false, JSON.stringify(listing.missing));
  assert.equal(listing.ready, true, JSON.stringify(listing.missing));
  assert.equal(res.body.operational.ready, true);
});

test("an Express-only table that is not on Express explains itself instead of failing", async (t) => {
  noUnknownSteps(t);
  const { s, item } = await documentsTableShop();
  s.settings.addProducts.enabled = false; // the table loses its Express flag, like a table saved before the release
  const res = await call(s, "supplier", "GET", "/me/supplier-readiness");
  assert.equal(res.status, 200);
  const listing = res.body.operational.listings.find((row) => row.catalogItemId === item.id);
  assert.equal(listing.ready, false);
  const step = listing.missing.find((row) => row.code === "express_only");
  assert.deepEqual(step, { code: "express_only", message: READINESS_STEPS.express_only[0], action: "edit_listing" });
});

test("an unknown blocker code becomes a generic Operations step, logged once, never a 500", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const first = readinessStep("some_future_gate");
  readinessStep("some_future_gate");
  assert.equal(first.code, "some_future_gate");
  assert.equal(first.action, "contact_operations");
  assert.ok(first.message.length > 10);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /readiness_step_unknown/);
  assert.deepEqual(readinessStep("option_group:grp_1"), {
    code: "option_group", message: READINESS_STEPS.option_group[0], action: READINESS_STEPS.option_group[1], optionGroupId: "grp_1",
  });
  assert.equal(readinessStep("toString").action, "contact_operations", "prototype names are not steps");
});

// Read every code literal the readiness sources can push, so a new gate without a step fails here, not in production.
function emittedCodes(fn, pattern) {
  return [...fn.toString().matchAll(pattern)].map((match) => match[1]);
}

// Codes reach the blocker lists only as push() literals, the early `return ["owning_service"]`, or these known
// non-literal pushes whose codes are scanned at their own source. A new non-literal push fails here until it is
// listed with the source of its codes, so the literal scan below cannot silently miss a code.
const DYNAMIC_PUSHES = {
  catalogItemBlockers: ["...supplierMatchBlockersFor("], // scanned below
  supplierMatchBlockersFor: ["status.reason"], // homePrinterStatus reasons, scanned below
  supplierCatalogReadiness: [],
};

test("blocker sources add codes only in ways the step scan can read", () => {
  for (const fn of [catalogItemBlockers, supplierMatchBlockersFor, supplierCatalogReadiness]) {
    const source = fn.toString();
    const dynamic = [...source.matchAll(/\.push\(\s*([^)]*)\)/g)].map((match) => match[1].trim())
      .filter((arg) => !/^["'`][a-z_]+(:\$\{[^}]+\})?["'`]$/.test(arg));
    assert.equal(dynamic.length, DYNAMIC_PUSHES[fn.name].length, `${fn.name}: ${JSON.stringify(dynamic)}`);
    dynamic.forEach((arg, index) => assert.ok(arg.startsWith(DYNAMIC_PUSHES[fn.name][index]), `${fn.name}: ${arg}`));
    assert.doesNotMatch(source, /\.(concat|unshift|splice)\(|(blockers|missing)\s*=\s*\[[^\]]/, fn.name);
  }
});

test("every blocker code the readiness logic can emit has a step", () => {
  const pushed = /push\(\s*["'`]([a-z_]+)[:"'`]/g;
  const codes = new Set([
    ...emittedCodes(catalogItemBlockers, pushed),
    ...emittedCodes(catalogItemBlockers, /return \[\s*["']([a-z_]+)["']\s*\]/g),
    ...emittedCodes(supplierMatchBlockersFor, pushed),
    ...emittedCodes(supplierCatalogReadiness, pushed),
    ...emittedCodes(homePrinterStatus, /["'](home_[a-z_]+)["']/g),
    // Readiness itself: the shop aggregate, profile and service setup, request checks.
    "no_matchable_listing", "shop_name", "contact_name", "shop_location", "shop_hours",
    "service_not_submitted", "pricing_basis", "turnaround", "service_default_formats",
    "printer_capacity_exceeded", "deadline_not_met", "shop_never_open",
  ]);
  // Guard the scan itself: these are known to come from each source.
  for (const known of ["owning_service", "express_only", "option_group", "shop_missed_jobs", "complete_catalog_item", "home_offline"]) {
    assert.ok(codes.has(known), `scan found ${known}`);
  }
  const missing = [...codes].filter((code) => !Object.hasOwn(READINESS_STEPS, code));
  assert.deepEqual(missing, []);
  for (const [code, [message, action]] of Object.entries(READINESS_STEPS)) {
    assert.ok(typeof message === "string" && message.endsWith("."), code);
    assert.match(action, /^[a-z_]+$/, code);
  }
});
