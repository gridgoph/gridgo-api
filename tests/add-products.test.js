import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, id, audit, AT } from "./fixtures/reschedule.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { routeProductTemplates } from "../src/product-templates.js";
import {
  defaultAddProductsTemplates,
  defaultCategoryAddProducts,
  categoryAddProductsFields,
  derivedOptions,
} from "../src/add-products.js";
import { validateOperationalSettings, defaultOperationalSettings } from "../src/operational-model.js";

function setup({ v2 = true } = {}) {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = [...defaultProductTemplates(), ...(v2 ? defaultAddProductsTemplates() : [])];
  s.productSetupRequests = [];
  return s;
}
const call = (s, actor, method, path, body = {}) =>
  routeProductTemplates({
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
const v2 = (s, templateId) => structuredClone(s.productTemplates.find((t) => t.id === templateId));
const put = (s, template, expectedVersion = template.version) =>
  call(s, "admin", "PUT", `/ops/product-templates/${template.id}`, { expectedVersion, template });

test("every seeded Add products service passes template v2 validation unchanged", async () => {
  const s = setup();
  const seeded = defaultAddProductsTemplates();
  assert.equal(seeded.filter((t) => t.addProducts.status === "open").length, 8);
  for (const template of seeded) {
    const saved = await put(s, structuredClone(template));
    assert.equal(saved.status, 200, template.id);
    const { version, ...rest } = saved.body.template;
    assert.equal(version, 2);
    assert.deepEqual(rest, (({ version: _, ...t }) => t)(template), template.id);
  }
});

test("template v2 validation refuses malformed tables, units, chips and Express maps", async () => {
  const s = setup();
  const cases = [
    ["ap_flyers", (t) => { t.table.rows = []; }, "table.rows"],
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
    ["ap_flyers", (t) => { t.addProducts.status = "maybe"; }, "addProducts.status"],
    ["ap_flyers", (t) => { t.table = null; }, "table"],
    ["ap_flyers", (t) => { t.addProducts.express = "documents"; }, "addProducts.express"],
    ["ap_document_printing", (t) => { t.table.columns[0].express = { papers: ["a5"] }; }, "table.columns[0].express.papers"],
    ["ap_document_printing", (t) => { t.table.rows[1].express = { tiers: ["bw"] }; }, "table.rows[1].express"],
    ["ap_document_printing", (t) => { t.expressReadyMinutes = null; }, "expressReadyMinutes"],
    ["ap_document_printing", (t) => { t.express = false; }, "express"],
    ["ap_plans", (t) => { t.table.rows[2].express = { planType: "blue_ink", tiers: ["bw"] }; }, "table.rows[2].express.tiers"],
    ["ap_plans", (t) => { t.table.columns[3].express = { sizes: ["36x42"] }; }, "table.columns[3].express.sizes"],
    ["ap_plans", (t) => { t.expressReadyMinutes.default = "same_day"; t.expressReadyMinutes.sameDay = false; }, "expressReadyMinutes.default"],
    ["ap_stickers", (t) => { t.addProducts.tabs[1].status = "open"; }, "addProducts.tabs"],
  ];
  for (const [templateId, mutate, field] of cases) {
    const template = v2(s, templateId);
    mutate(template);
    const result = await refusal(put(s, template));
    assert.deepEqual(result, { status: 400, code: "invalid_template_table", field }, `${templateId} ${field}`);
  }
});

test("options are derived from the table with stable row.column[.extra] keys", async () => {
  const s = setup();
  const template = v2(s, "ap_flyers");
  template.options = [{ key: "standard", label: "Anything" }];
  const saved = (await put(s, template)).body.template;
  assert.deepEqual(saved.options.map((o) => o.key), ["a6.one_side", "a6.two_sides", "a5.one_side", "a5.two_sides", "a4.one_side", "a4.two_sides", "short.one_side", "short.two_sides"]);
  assert.deepEqual(saved.options[1].axes, { row: "a6", column: "two_sides" });
  const stickers = derivedOptions(v2(s, "ap_stickers").table).options;
  assert.equal(stickers.length, 24);
  assert.equal(stickers[23].key, "clear.die_cut.a3");
  const plans = derivedOptions(v2(s, "ap_plans").table).options;
  assert.equal(plans[0].label, "Whiteprint (B&W lines) / A2");
  assert.equal(plans[4].label, "Whiteprint (colour lines) / A2");
});

test("a template cannot switch between v1 and Add products", async () => {
  const s = setup();
  const flyers = s.productTemplates.find((t) => t.id === "tpl_flyers");
  const promoted = { ...structuredClone(flyers), ...(({ id: _, version: __, ...rest }) => rest)(v2(s, "ap_flyers")) };
  assert.equal((await refusal(put(s, promoted, flyers.version))).code, "template_kind_immutable");
  const demoted = v2(s, "ap_flyers");
  delete demoted.addProducts;
  assert.equal((await refusal(put(s, demoted))).code, "template_kind_immutable");
});

test("GET /me/add-products returns categories with open counts and services with status", async () => {
  const s = setup();
  s.catalogItems.push(
    { ...structuredClone(s.catalogItems[0]), id: "mine_flyers", templateData: { templateId: "ap_flyers" } },
    { ...structuredClone(s.catalogItems[0]), id: "mine_merged", templateData: { templateId: "ap_flyers", mergedInto: "mine_flyers" } },
    { ...structuredClone(s.catalogItems[0]), id: "other_flyers", supplierId: "replacement", templateData: { templateId: "ap_flyers" } },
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
  const marketing = body.services.filter((x) => x.categoryCode === "marketing_collateral");
  assert.deepEqual(
    marketing.map((x) => [x.name, x.status]),
    [["Flyers", "open"], ["Brochures", "open"], ["Stickers & labels", "open"], ["Business cards", "open"], ["Posters & standees", "soon"], ["Tarpaulins & banners", "soon"]],
  );
  const flyers = body.services.find((x) => x.templateId === "ap_flyers");
  assert.deepEqual(flyers.addedItemIds, ["mine_flyers"]);
  assert.equal(flyers.units.default, "pack");
  assert.equal(flyers.options.length, 8);
  assert.equal(body.services.find((x) => x.templateId === "ap_document_printing").express, "documents");
  assert.equal(body.services.find((x) => x.templateId === "ap_booklets").options.length, 0);
  assert.deepEqual(body.services.find((x) => x.templateId === "ap_stickers").tabs.map((t) => t.status), ["open", "soon"]);
  // A template the team switches off, or one under an inactive category, is gone.
  s.productTemplates.find((t) => t.id === "ap_shirts").active = false;
  const after = (await call(s, "supplier", "GET", "/me/add-products")).body;
  assert.equal(after.categories.find((c) => c.code === "corporate_event_merch").status, "soon");
  assert.equal(after.services.some((x) => x.templateId === "ap_shirts"), false);
});

test("v1 template routes never see Add products services and cannot save them", async () => {
  const withV2 = setup();
  const without = setup({ v2: false });
  for (const [actor, path] of [["supplier", "/me/product-templates"], ["admin", "/ops/product-templates"], ["supplier", "/me/product-templates?group=marketing&q=fly"]]) {
    assert.deepEqual((await call(withV2, actor, "GET", path)).body, (await call(without, actor, "GET", path)).body, path);
  }
  const staffList = (await call(withV2, "admin", "GET", "/ops/product-templates?kind=add_products")).body.templates;
  assert.equal(staffList.length, defaultAddProductsTemplates().length);
  assert.ok(staffList.every((t) => t.addProducts));
  const body = { supplierServiceId: "service_supplier", readyTime: "next_day", prices: [{ optionKey: "a6.one_side", priceMinor: 50000 }] };
  assert.deepEqual(await refusal(call(withV2, "supplier", "POST", "/me/template-products", { ...body, templateId: "ap_booklets" })), { status: 409, code: "add_products_service_soon", field: undefined });
  assert.deepEqual(await refusal(call(withV2, "supplier", "POST", "/me/template-products", { ...body, templateId: "ap_flyers" })), { status: 409, code: "add_products_save_not_open", field: undefined });
  assert.equal((await refusal(call(withV2, "supplier", "POST", "/me/template-products/preview", { ...body, templateId: "ap_flyers" }))).code, "add_products_save_not_open");
  assert.equal(withV2.catalogItems.length, without.catalogItems.length);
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
