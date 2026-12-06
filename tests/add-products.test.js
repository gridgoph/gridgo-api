import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, id, audit, AT } from "./fixtures/reschedule.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { routeSupplierCatalog } from "../src/catalog-routes.js";
import {
  defaultAddProductsServices,
  defaultCategoryAddProducts,
  categoryAddProductsFields,
  derivedOptions,
} from "../src/add-products.js";
import { validateOperationalSettings, defaultOperationalSettings } from "../src/operational-model.js";

function setup({ services = true } = {}) {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = services ? defaultAddProductsServices() : [];
  s.productSetupRequests = [];
  return s;
}
const call = (s, actor, method, path, body = {}) =>
  routeSupplierCatalog({
    store: s,
    user: actors[actor] || actor,
    req: { method, headers: {} },
    url: new URL(path, "http://api.test"),
    readBody: async () => structuredClone(body),
    id,
    now: () => AT,
    audit,
  });
const refusal = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return { status: error.status, code: error.code, field: error.details?.field };
  }
  assert.fail("expected a refusal");
};
const service = (s, serviceId) => {
  const { id: _id, version: _version, ...rest } = structuredClone(s.addProductsServices.find((x) => x.id === serviceId));
  return rest;
};
const put = (s, serviceId, body, expectedVersion = s.addProductsServices.find((x) => x.id === serviceId)?.version) =>
  call(s, "admin", "PUT", `/ops/add-products/services/${serviceId}`, { expectedVersion, service: body });

test("every seeded Add products service passes validation unchanged", async () => {
  const s = setup();
  const seeded = defaultAddProductsServices();
  assert.equal(seeded.filter((x) => x.status === "open").length, 8);
  for (const seed of seeded) {
    const saved = await put(s, seed.id, service(s, seed.id));
    assert.equal(saved.status, 200, seed.id);
    assert.equal(saved.body.service.version, 2);
    assert.deepEqual(s.addProductsServices.find((x) => x.id === seed.id), { ...seed, version: 2 }, seed.id);
  }
});

test("validation refuses malformed values and shapes with invalid_template_table and the field", async () => {
  const s = setup();
  const cases = [
    ["ap_flyers", (t) => { t.table.rows = []; }, "table.rows"],
    ["ap_flyers", (t) => { t.table.rows[0] = null; }, "table.rows[0]"],
    ["ap_flyers", (t) => { t.table.columns[1] = "Two sides"; }, "table.columns[1]"],
    ["ap_flyers", (t) => { t.table = []; }, "table"],
    ["ap_flyers", (t) => { t.units = "pack"; }, "units"],
    ["ap_flyers", (t) => { t.units.choices[0] = null; }, "units.choices[0]"],
    ["ap_flyers", (t) => { t.minimumOrder = 100; }, "minimumOrder"],
    ["ap_flyers", (t) => { t.readyChips = ["next_day"]; }, "readyChips"],
    ["ap_flyers", (t) => { t.table.rows[1].key = t.table.rows[0].key; }, "table.rows[1].key"],
    ["ap_flyers", (t) => { t.table.columns[0].key = "One side"; }, "table.columns[0].key"],
    ["ap_flyers", (t) => { t.table.rows[0].colour = "red"; }, "table.rows[0].colour"],
    ["ap_flyers", (t) => { t.table.rows = Array.from({ length: 20 }, (_, i) => ({ key: `r${i}`, label: `R${i}`, hint: null })); t.table.columns = Array.from({ length: 8 }, (_, i) => ({ key: `c${i}`, label: `C${i}`, hint: null })); t.table.extraAxis = { key: "x", label: "X", values: [{ key: "a", label: "A" }, { key: "b", label: "B" }] }; }, "table"],
    ["ap_flyers", (t) => { t.table.rows[0].express = { tiers: ["bw"] }; }, "table.rows[0].express"],
    ["ap_flyers", (t) => { t.units.default = "box"; }, "units.default"],
    ["ap_flyers", (t) => { t.units.choices[1].packQty = 1; }, "units.choices[1].packQty"],
    ["ap_flyers", (t) => { t.units.choices[0] = { code: "litre" }; }, "units.choices[0].code"],
    ["ap_flyers", (t) => { t.units.fixed = "page"; }, "units"],
    ["ap_shirts", (t) => { t.units.choices[1].packQty = 10; }, "units.choices[1]"],
    ["ap_flyers", (t) => { t.readyChips = { choices: ["tomorrow"], default: "tomorrow" }; }, "readyChips.choices"],
    ["ap_flyers", (t) => { t.readyChips = null; }, "readyChips"],
    ["ap_flyers", (t) => { t.expressReadyMinutes = { choices: [15], sameDay: false, default: 15 }; }, "expressReadyMinutes"],
    ["ap_flyers", (t) => { t.minimumOrder.default = 0; }, "minimumOrder.default"],
    ["ap_flyers", (t) => { delete t.minimumOrder; }, "minimumOrder"],
    ["ap_flyers", (t) => { t.status = "maybe"; }, "service.status"],
    ["ap_flyers", (t) => { t.table = null; }, "table"],
    ["ap_flyers", (t) => { t.express = "documents"; }, "service.express"],
    ["ap_flyers", (t) => { t.express = "toString"; }, "service.express"],
    ["ap_plans", (t) => { t.express = ["plans"]; }, "service.express"],
    ["ap_document_printing", (t) => { t.express = { documents: true }; }, "service.express"],
    ["ap_flyers", (t) => { t.categoryCode = "marketing_collateral"; }, "service.categoryCode"],
    ["ap_flyers", (t) => { t.subcategoryCode = "no_such_job"; }, "service.subcategoryCode"],
    ["ap_document_printing", (t) => { t.table.columns[0].express = { papers: ["a5"] }; }, "table.columns[0].express.papers"],
    ["ap_document_printing", (t) => { t.table.columns[0].express = null; }, "table.columns[0].express"],
    ["ap_document_printing", (t) => { t.table.rows[1].express = { tiers: ["bw"] }; }, "table.rows[1].express"],
    ["ap_document_printing", (t) => { t.expressReadyMinutes = null; }, "expressReadyMinutes"],
    ["ap_plans", (t) => { t.table.rows[2].express = { planType: "blue_ink", tiers: ["bw"] }; }, "table.rows[2].express.tiers"],
    ["ap_plans", (t) => { t.table.rows[2].express = { planType: "constructor", tiers: ["bw"] }; }, "table.rows[2].express.planType"],
    ["ap_plans", (t) => { t.table.rows[0].express = { planType: ["whiteprint"], tiers: ["bw"] }; }, "table.rows[0].express.planType"],
    ["ap_plans", (t) => { t.table.rows[0].express = { planType: { whiteprint: 1 }, tiers: ["bw"] }; }, "table.rows[0].express.planType"],
    ["ap_plans", (t) => { t.table.columns[3].express = { sizes: ["a00"] }; }, "table.columns[3].express.sizes"],
    ["ap_plans", (t) => { t.table.columns[2].express = { sizes: ["30x40", "36x42"] }; }, "table.rows[0].express"],
    ["ap_plans", (t) => { t.table.priceNote.title = ""; }, "table.priceNote.title"],
    ["ap_plans", (t) => { t.expressReadyMinutes.default = "same_day"; t.expressReadyMinutes.sameDay = false; }, "expressReadyMinutes.default"],
    ["ap_stickers", (t) => { t.tabs[1].status = "open"; }, "tabs"],
    ["ap_stickers", (t) => { t.tabs[1] = null; }, "tabs[1]"],
    ["ap_stickers", (t) => { t.tabs[1].choices[0].values[0] = 7; }, "tabs[1].choices[0].values[0]"],
  ];
  for (const [serviceId, mutate, field] of cases) {
    const body = service(s, serviceId);
    mutate(body);
    const result = await refusal(put(s, serviceId, body));
    assert.deepEqual(result, { status: 400, code: "invalid_template_table", field }, `${serviceId} ${field}`);
  }
  assert.equal((await refusal(put(s, "ap_flyers", null))).field, "service");
  assert.equal((await refusal(call(s, "admin", "PUT", "/ops/add-products/services/ap_flyers", [1]))).field, "body");
  assert.equal((await refusal(put(s, "ap_flyers", service(s, "ap_flyers"), 99))).code, "add_products_service_stale");
  assert.equal((await refusal(put(s, "Bad-Id", service(s, "ap_flyers")))).field, "id");
  assert.equal((await refusal(call(s, "supplier", "PUT", "/ops/add-products/services/ap_flyers", {}))).status, 403);
});

test("options are derived from the table with stable row.column[.extra] keys", () => {
  const s = setup();
  const flyers = derivedOptions(service(s, "ap_flyers").table);
  assert.deepEqual(flyers.map((o) => o.key), ["a6.one_side", "a6.two_sides", "a5.one_side", "a5.two_sides", "a4.one_side", "a4.two_sides", "short.one_side", "short.two_sides"]);
  assert.deepEqual(flyers[1].axes, { row: "a6", column: "two_sides" });
  const stickers = derivedOptions(service(s, "ap_stickers").table);
  assert.equal(stickers.length, 24);
  assert.equal(stickers[23].key, "clear.die_cut.a3");
  const plans = derivedOptions(service(s, "ap_plans").table);
  assert.equal(plans[0].label, "Whiteprint (B&W lines) / A2");
  assert.equal(plans[4].label, "Whiteprint (colour lines) / A2");
});

test("GET /me/add-products returns categories with open counts and services with status", async () => {
  const s = setup();
  s.catalogItems.push(
    { ...structuredClone(s.catalogItems[0]), id: "mine_flyers", templateData: { addProductsServiceId: "ap_flyers" } },
    { ...structuredClone(s.catalogItems[0]), id: "mine_merged", templateData: { addProductsServiceId: "ap_flyers", mergedInto: "mine_flyers" } },
    { ...structuredClone(s.catalogItems[0]), id: "other_flyers", supplierId: "replacement", templateData: { addProductsServiceId: "ap_flyers" } },
    { ...structuredClone(s.catalogItems[0]), id: "mine_v1", templateData: { templateId: "tpl_flyers" } },
  );
  assert.equal((await refusal(call(s, null, "GET", "/me/add-products"))).status, 401);
  assert.equal((await refusal(call(s, "client", "GET", "/me/add-products"))).status, 403);
  const { status, body } = await call(s, "supplier", "GET", "/me/add-products");
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body), ["categories", "services", "readyTimes"]);
  assert.deepEqual(
    body.categories.map((c) => [c.code, c.shortName, c.subtitle, c.openCount, c.status]),
    [
      ["document_publication", "Documents & Publications", "Document printing, ID photos", 2, "open"],
      ["marketing_collateral", "Marketing & Promotional", "Flyers, Brochures, Stickers, Business cards", 4, "open"],
      ["specialized_prototyping", "Specialized & Prototyping", "Plans (Whiteprint, Blueprint)", 1, "open"],
      ["corporate_event_merch", "Corporate & Event Merchandise", "Shirts", 1, "open"],
      ["recognition_awards_signage", "Recognition, Awards & Signage", "Certificates, trophies, signage", 0, "soon"],
    ],
  );
  assert.deepEqual(
    body.services.filter((x) => x.categoryCode === "marketing_collateral").map((x) => [x.name, x.status]),
    [["Flyers", "open"], ["Brochures", "open"], ["Stickers & labels", "open"], ["Business cards", "open"], ["Posters & standees", "soon"], ["Tarpaulins & banners", "soon"]],
  );
  const flyers = body.services.find((x) => x.id === "ap_flyers");
  assert.deepEqual(flyers.addedItemIds, ["mine_flyers"]);
  assert.equal(flyers.units.default, "pack");
  assert.equal(flyers.options.length, 8);
  assert.equal("active" in flyers, false);
  assert.equal(body.services.find((x) => x.id === "ap_document_printing").express, "documents");
  assert.equal(body.services.find((x) => x.id === "ap_booklets").options.length, 0);
  assert.deepEqual(body.services.find((x) => x.id === "ap_stickers").tabs.map((t) => t.status), ["open", "soon"]);
  // A service the team switches off, or one under an inactive category, is gone.
  s.addProductsServices.find((x) => x.id === "ap_shirts").active = false;
  s.taxonomy.categories.find((c) => c.code === "specialized_prototyping").active = false;
  const after = (await call(s, "supplier", "GET", "/me/add-products")).body;
  assert.equal(after.categories.find((c) => c.code === "corporate_event_merch").status, "soon");
  assert.equal(after.categories.some((c) => c.code === "specialized_prototyping"), false);
  assert.equal(after.services.some((x) => x.id === "ap_shirts" || x.id === "ap_plans"), false);
});

test("a service follows its subcategory when Super Admin moves it to another category", async () => {
  const s = setup();
  s.taxonomy.subcategories.find((x) => x.code === "brochures").categoryCode = "specialized_prototyping";
  const body = (await call(s, "supplier", "GET", "/me/add-products")).body;
  assert.equal(body.services.find((x) => x.id === "ap_brochures").categoryCode, "specialized_prototyping");
  assert.equal(body.categories.find((c) => c.code === "marketing_collateral").openCount, 3);
  assert.equal(body.categories.find((c) => c.code === "specialized_prototyping").openCount, 2);
  const saved = await put(s, "ap_brochures", service(s, "ap_brochures"));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.service.categoryCode, "specialized_prototyping");
  assert.equal("categoryCode" in s.addProductsServices.find((x) => x.id === "ap_brochures"), false);
});

test("v1 template routes are untouched by Add products services and keep legacy templates v1", async () => {
  const withServices = setup();
  const without = setup({ services: false });
  for (const [actor, path] of [["supplier", "/me/product-templates"], ["admin", "/ops/product-templates"], ["supplier", "/me/product-templates?group=marketing&q=fly"]]) {
    assert.deepEqual((await call(withServices, actor, "GET", path)).body, (await call(without, actor, "GET", path)).body, path);
  }
  // A legacy template saved through the old editor with an extra addProducts
  // field, and one whose ID happens to start with ap_, both stay v1 templates.
  const s = setup();
  const flyers = s.productTemplates.find((t) => t.id === "tpl_flyers");
  flyers.addProducts = null;
  s.productTemplates.push({ ...structuredClone(flyers), id: "ap_shirts", name: "AP shirts", addProducts: { status: "open" } });
  const list = (await call(s, "supplier", "GET", "/me/product-templates")).body.templates.map((t) => t.id);
  assert.ok(list.includes("tpl_flyers") && list.includes("ap_shirts"));
  const preview = await call(s, "supplier", "POST", "/me/template-products/preview", {
    templateId: "tpl_flyers", supplierServiceId: "service_supplier", readyTime: "next_day",
    prices: [{ optionKey: flyers.options[0].key, priceMinor: 1200 }],
  });
  assert.equal(preview.status, 200);
  const edited = await call(s, "admin", "PUT", "/ops/product-templates/tpl_flyers", { expectedVersion: flyers.version, template: { ...structuredClone(flyers), name: "Flyer printing" } });
  assert.equal(edited.status, 200);
  const catalogue = (await call(s, "supplier", "GET", "/me/add-products")).body;
  assert.equal(catalogue.services.find((x) => x.id === "ap_shirts").name, "Shirts");
  assert.equal(catalogue.services.length, defaultAddProductsServices().length);
});

test("category Add products fields and the addProducts setting validate strictly", () => {
  assert.deepEqual(categoryAddProductsFields({ name: "x" }), {});
  assert.deepEqual(categoryAddProductsFields({ shortName: " Docs ", addProducts: null }), { shortName: "Docs", addProducts: null });
  for (const body of [{ shortName: "" }, { shortName: "x".repeat(41) }, { addProducts: { subtitle: "x", symbol: "Bad", sortOrder: 1 } }, { addProducts: { subtitle: "x", symbol: "doc", sortOrder: 1, colour: "red" } }]) {
    assert.throws(() => categoryAddProductsFields(body), (e) => e.code === "invalid_category" && e.status === 400);
  }
  assert.deepEqual(defaultOperationalSettings().addProducts, { enabled: false, autoApprove: false });
  for (const addProducts of [null, [], { enabled: "yes" }, { enabled: true, other: false }]) {
    assert.throws(() => validateOperationalSettings({ ...defaultOperationalSettings(), addProducts }), (e) => e.code === "invalid_add_products_settings");
  }
});

test("a service stored without goLive reads as review everywhere; a PUT that omits goLive keeps the current policy", async () => {
  const s = setup();
  delete s.addProductsServices.find((x) => x.id === "ap_brochures").goLive;
  const shop = (await call(s, "supplier", "GET", "/me/add-products")).body.services;
  const staff = (await call(s, "admin", "GET", "/ops/add-products/services")).body.services;
  for (const list of [shop, staff]) {
    assert.equal(list.find((x) => x.id === "ap_brochures").goLive, "review");
    assert.equal(list.find((x) => x.id === "ap_document_printing").goLive, "auto");
    assert.ok(list.every((x) => !("seededVersion" in x)), "the seed marker is never served");
  }
  assert.equal("goLive" in s.addProductsServices.find((x) => x.id === "ap_brochures"), false, "stored row untouched");

  // Omitted: an auto service stays auto, a legacy row stays without the field
  // (still read as review), and a new service is review.
  const { goLive: _g, ...docsBody } = service(s, "ap_document_printing");
  assert.equal((await put(s, "ap_document_printing", { ...docsBody, subtitle: "A4 and A3" })).body.service.goLive, "auto");
  assert.equal(s.addProductsServices.find((x) => x.id === "ap_document_printing").goLive, "auto");
  const brochures = await put(s, "ap_brochures", { ...service(s, "ap_brochures"), subtitle: "Bi-fold" });
  assert.equal(brochures.status, 200);
  assert.equal(brochures.body.service.goLive, "review");
  assert.equal("goLive" in s.addProductsServices.find((x) => x.id === "ap_brochures"), false);
  const { goLive: _f, ...fresh } = service(s, "ap_booklets");
  const created = await call(s, "admin", "PUT", "/ops/add-products/services/ops_new", { service: { ...fresh, name: "New" } });
  assert.equal(created.status, 200);
  assert.equal(s.addProductsServices.find((x) => x.id === "ops_new").goLive, "review");
  // An explicit invalid value is still refused.
  for (const goLive of [null, "live"]) {
    const refused = await refusal(put(s, "ap_flyers", { ...service(s, "ap_flyers"), goLive }));
    assert.deepEqual(refused, { status: 400, code: "invalid_template_table", field: "goLive" });
  }
});
