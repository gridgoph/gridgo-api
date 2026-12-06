import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, audit, AT } from "./fixtures/reschedule.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { routeSupplierCatalog } from "../src/catalog-routes.js";
import { defaultAddProductsServices, defaultCategoryAddProducts, derivedOptions } from "../src/add-products.js";
import { createOrderLineSnapshot, priceCatalogSelection, publicCatalogItem } from "../src/supplier-catalog.js";
import { listingSnapshot, sensitiveSnapshot } from "../src/catalog-review-state.js";

const LINES = {
  marketing_collateral: "service_supplier",
  document_publication: "service_documents",
  specialized_prototyping: "service_plans",
  corporate_event_merch: "service_merch",
};

function setup({ enabled = true } = {}) {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.productSetupRequests = [];
  s.settings.addProducts = { enabled, autoApprove: false };
  const base = s.supplierServices.find((x) => x.id === "service_supplier");
  for (const [categoryCode, serviceId] of Object.entries(LINES)) {
    if (serviceId === base.id) continue;
    s.supplierServices.push({ ...structuredClone(base), id: serviceId, categoryCode });
    s.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: "pdf" });
  }
  return s;
}
// Deterministic IDs so two stores given the same calls can be compared whole.
function ids() {
  let n = 0;
  return (prefix) => `${prefix}_${++n}`;
}
const storeIds = new WeakMap();
const call = (s, actor, method, path, body = {}, id) =>
  routeSupplierCatalog({
    store: s,
    user: actors[actor] || actor,
    req: { method, headers: {} },
    url: new URL(path, "http://api.test"),
    readBody: async () => structuredClone(body),
    id: id || storeIds.get(s) || storeIds.set(s, ids()).get(s),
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
const svc = (s, id) => s.addProductsServices.find((x) => x.id === id);
const readyFor = (service) => service.readyChips?.default ?? service.expressReadyMinutes.default;
// Every box filled, each a distinct whole-peso price: ₱(i+1).
function fullBody(s, serviceId, extra = {}) {
  const service = svc(s, serviceId);
  return {
    addProductsServiceId: serviceId,
    readyTime: readyFor(service),
    prices: derivedOptions(service.table).map((o, i) => ({ optionKey: o.key, priceMinor: (i + 1) * 100 })),
    ...(service.minimumOrder ? { minimumOrder: { pieces: service.minimumOrder.default } } : {}),
    ...extra,
  };
}
const flyers = (extra = {}) => ({
  addProductsServiceId: "ap_flyers",
  readyTime: "2_3_days",
  prices: [
    { optionKey: "a5.two_sides", priceMinor: 65000 },
    { optionKey: "a6.one_side", priceMinor: 30000 },
    { optionKey: "a4.one_side", priceMinor: 90000 },
  ],
  ...extra,
});
const approve = (s, item) =>
  call(s, "ops", "POST", `/ops/catalog-reviews/${item.id}/decision`, { expectedVersion: item.version, status: "approved" });
const optionsOf = (s, item) =>
  s.catalogOptions.filter((o) => s.catalogOptionGroups.some((g) => g.id === o.optionGroupId && g.catalogItemId === item.id));
const item = (s, res) => s.catalogItems.find((i) => i.id === res.body.item.id);

test("switch off: every v2 call is refused and nothing is written", async () => {
  const s = setup({ enabled: false });
  const before = structuredClone(s.catalogItems);
  for (const [method, path] of [["POST", "/me/template-products"], ["POST", "/me/template-products/preview"]])
    assert.deepEqual(await refusal(call(s, "supplier", method, path, flyers())), { status: 409, code: "add_products_disabled", field: undefined }, path);
  delete s.settings.addProducts;
  assert.equal((await refusal(call(s, "supplier", "POST", "/me/template-products", flyers()))).code, "add_products_disabled", "absent means off");
  assert.deepEqual(s.catalogItems, before);

  // A listing saved while the switch was on cannot be edited once it is off.
  const on = setup();
  const saved = await call(on, "supplier", "POST", "/me/template-products", flyers());
  on.settings.addProducts.enabled = false;
  const path = `/me/template-products/${saved.body.item.id}`;
  assert.equal((await refusal(call(on, "supplier", "PUT", path, { ...flyers(), expectedVersion: 1 }))).code, "add_products_disabled");
  assert.equal((await refusal(call(on, "supplier", "PUT", path, { templateId: "tpl_flyers", readyTime: "next_day", expectedVersion: 1, prices: [] }))).code, "add_products_disabled");
  assert.equal((await call(on, "supplier", "GET", path)).status, 200, "reads keep working");
});

test("a v1 body answers exactly the same with the switch on or off", async () => {
  const body = {
    templateId: "tpl_flyers",
    supplierServiceId: "service_supplier",
    readyTime: "next_day",
    prices: [{ optionKey: "standard", priceMinor: 1250 }],
    minimumOrderQuantity: 3,
  };
  const results = [];
  for (const enabled of [false, true]) {
    const s = setup({ enabled });
    const id = ids();
    const created = await call(s, "supplier", "POST", "/me/template-products", body, id);
    const updated = await call(s, "supplier", "PUT", `/me/template-products/${created.body.item.id}`, { ...body, expectedVersion: 1 }, id);
    const preview = await call(s, "supplier", "POST", "/me/template-products/preview", { ...body, itemId: created.body.item.id }, id);
    delete s.settings.addProducts;
    results.push({ created: created.body, updated: updated.body, preview: preview.body, items: s.catalogItems, options: s.catalogOptions });
  }
  assert.deepEqual(results[1], results[0]);
  const v1 = results[0].created.item;
  for (const key of ["unitName", "minimumOrderPieces", "table"]) assert.equal(Object.hasOwn(v1, key), false, key);
  assert.equal(v1.minimumOrderQuantity, 3);
  // Centavos stay allowed on v1.
  assert.equal(results[0].items.at(-1).basePriceMinor, 1250);
});

test("every seeded open service's full table saves and reads back", async () => {
  const s = setup();
  const open = s.addProductsServices.filter((x) => x.status === "open");
  assert.equal(open.length, 8);
  for (const service of open) {
    const body = fullBody(s, service.id);
    const saved = await call(s, "supplier", "POST", "/me/template-products", body);
    assert.equal(saved.status, 201, `${service.id} ${JSON.stringify(saved.body)}`);
    const read = await call(s, "supplier", "GET", `/me/template-products/${saved.body.item.id}`);
    assert.deepEqual(read.body.prices, body.prices, service.id);
    const listing = read.body.item;
    assert.equal(listing.subcategoryCode, service.subcategoryCode);
    assert.equal(listing.supplierServiceId, LINES[s.taxonomy.subcategories.find((x) => x.code === service.subcategoryCode).categoryCode]);
    assert.equal(listing.unitName, service.units.default, service.id);
    assert.equal(listing.reviewStatus, "pending");
    assert.equal(listing.template.addProductsServiceId, service.id);
    assert.deepEqual(listing.table.rows.map((r) => r.key), service.table.rows.map((r) => r.key));
    assert.deepEqual(listing.table.columns.map((c) => c.key), service.table.columns.map((c) => c.key));
    assert.deepEqual(listing.table.extraAxis?.values.map((v) => v.key) ?? null, service.table.extraAxis?.values.map((v) => v.key) ?? null);
    const options = listing.optionGroups[0].options;
    assert.deepEqual(options.map((o) => o.specBinding.value), body.prices.map((p) => p.optionKey));
    assert.deepEqual(options.map((o) => o.specBinding.axes), derivedOptions(service.table).map((o) => o.axes));
    assert.equal(listing.basePriceMinor, 100);
    await approve(s, item(s, saved));
    assert.ok(publicCatalogItem(s, item(s, saved)), `${service.id} is orderable once approved`);
  }
  // Document printing carries both colour rows (CEO Q3); the Plans A0 column is one box (Q6).
  const docs = s.catalogItems.find((i) => i.templateData?.addProductsServiceId === "ap_document_printing");
  assert.deepEqual(optionsOf(s, docs).filter((o) => o.specBinding.axes.column === "a4").map((o) => o.label), ["B&W / A4", "Light colour / A4", "Full colour / A4"]);
  const plans = s.catalogItems.find((i) => i.templateData?.addProductsServiceId === "ap_plans");
  assert.deepEqual(optionsOf(s, plans).filter((o) => o.specBinding.axes.column === "a0").map((o) => o.specBinding.value),
    ["whiteprint_bw.a0", "whiteprint_colour.a0", "blue_ink.a0", "blue_paper.a0"]);
  const catalogue = await call(s, "supplier", "GET", "/me/add-products");
  for (const service of catalogue.body.services.filter((x) => x.status === "open")) assert.equal(service.addedItemIds.length, 1, service.id);
});

test("exact box prices round-trip through pricing, and an empty box is not orderable", async () => {
  const s = setup();
  const saved = await call(s, "supplier", "POST", "/me/template-products", flyers());
  const listing = item(s, saved);
  assert.equal(listing.basePriceMinor, 30000);
  assert.equal(optionsOf(s, listing).length, 3, "only filled boxes exist");
  await approve(s, listing);
  const pub = publicCatalogItem(s, listing);
  assert.deepEqual(pub.optionGroups[0].options.map((o) => o.label), ["A6 / One side", "A5 / Two sides", "A4 / One side"]);
  assert.equal(pub.fromPriceMinor, 30000);
  for (const { optionKey, priceMinor } of flyers().prices) {
    const option = optionsOf(s, listing).find((o) => o.specBinding.value === optionKey);
    const priced = priceCatalogSelection(s, listing, { selectedOptions: [option], quantity: 3 });
    assert.equal(priced.unitRateMinor, priceMinor, optionKey);
    assert.equal(priced.lineSubtotalMinor, priceMinor * 3, optionKey);
  }
  // The empty A5 one-side box has no option, so an order cannot name it.
  assert.equal(optionsOf(s, listing).some((o) => o.specBinding.value === "a5.one_side"), false);
  assert.throws(() => createOrderLineSnapshot(s, { orderId: "order", catalogItemId: listing.id, optionIds: [], expectedVersion: listing.version,
    expectedServiceVersion: 1, quantity: 1, createdAt: AT }, ids()));
  assert.throws(() => createOrderLineSnapshot(s, { orderId: "order", catalogItemId: listing.id, optionIds: ["sco_a5_one_side"], expectedVersion: listing.version,
    expectedServiceVersion: 1, quantity: 1, createdAt: AT }, ids()));

  // Clearing a box later removes its option; the boxes still filled keep their IDs.
  const kept = optionsOf(s, listing).filter((o) => o.specBinding.value !== "a4.one_side").map((o) => o.id).sort();
  const edited = await call(s, "supplier", "PUT", `/me/template-products/${listing.id}`, { ...flyers(), expectedVersion: listing.version, prices: flyers().prices.slice(0, 2) });
  assert.equal(edited.status, 200);
  assert.deepEqual(optionsOf(s, listing).map((o) => o.id).sort(), kept);
});

test("a pack minimum is entered in pieces, stored in packs and shown back in pieces", async () => {
  const cases = [
    [{ code: "pack", packQty: 100 }, 150, "per_package", 2, 200],
    [{ code: "pack", packQty: 100 }, 100, "per_package", 1, 100],
    [{ code: "pack", packQty: 50 }, 100, "per_package", 2, 100],
    [{ code: "pc" }, 150, "per_unit", 150, 150],
  ];
  for (const [unit, pieces, pricingUnit, stored, shown] of cases) {
    const s = setup();
    const saved = await call(s, "supplier", "POST", "/me/template-products", flyers({ unit, minimumOrder: { pieces } }));
    const listing = item(s, saved);
    assert.deepEqual([listing.pricingUnit, listing.minimumOrderQuantity, saved.body.item.minimumOrderPieces], [pricingUnit, stored, shown], JSON.stringify(unit));
    await approve(s, listing);
    assert.equal(publicCatalogItem(s, listing).minimumOrderPieces, shown);
    const option = optionsOf(s, listing)[0];
    assert.throws(() => priceCatalogSelection(s, listing, { selectedOptions: [option], quantity: stored - 1 || 0 }));
    assert.equal(priceCatalogSelection(s, listing, { selectedOptions: [option], quantity: stored }).quantity, stored);
  }
  // Shirts (CEO Q12): a dozen is 12, so 30 shirts is a minimum of 3 dozen.
  const s = setup();
  const shirts = await call(s, "supplier", "POST", "/me/template-products", { ...fullBody(s, "ap_shirts"), unit: { code: "dozen" }, minimumOrder: { pieces: 30 } });
  assert.deepEqual([shirts.body.item.unitName, shirts.body.item.packageQty, shirts.body.item.minimumOrderQuantity, shirts.body.item.minimumOrderPieces], ["dozen", 12, 3, 36]);
  // No minimum where the service shows none.
  assert.equal((await refusal(call(s, "supplier", "POST", "/me/template-products", { ...fullBody(s, "ap_id_photos"), minimumOrder: { pieces: 2 } }))).field, "minimumOrder");
  const none = await call(s, "supplier", "POST", "/me/template-products", flyers({ minimumOrder: null }));
  assert.equal(none.body.item.minimumOrderPieces, null);
  for (const minimumOrder of [{ pieces: 0 }, { pieces: 1.5 }, { pieces: 100001 }, { quantity: 1 }, 5])
    assert.equal((await refusal(call(setup(), "supplier", "POST", "/me/template-products", flyers({ minimumOrder })))).code, "invalid_template_request", JSON.stringify(minimumOrder));
});

test("units: choices, pack sizes and the shop's own unit", async () => {
  const ok = async (serviceId, unit) => {
    const s = setup();
    const res = await call(s, "supplier", "POST", "/me/template-products", { ...fullBody(s, serviceId), unit });
    assert.equal(res.status, 201, JSON.stringify(unit));
    const { unitName, pricingUnit, packageQty } = res.body.item;
    return { unitName, pricingUnit, packageQty, choice: res.body.item.template.addProductsUnit };
  };
  assert.deepEqual(await ok("ap_flyers", undefined), { unitName: "pack", pricingUnit: "per_package", packageQty: 100, choice: { code: "pack", packQty: 100 } });
  assert.deepEqual(await ok("ap_flyers", { code: "pack", packQty: 250 }), { unitName: "pack", pricingUnit: "per_package", packageQty: 250, choice: { code: "pack", packQty: 250 } });
  assert.deepEqual(await ok("ap_business_cards", { code: "box" }), { unitName: "box", pricingUnit: "per_package", packageQty: 100, choice: { code: "box", packQty: 100 } });
  assert.deepEqual(await ok("ap_id_photos", { code: "set" }), { unitName: "set", pricingUnit: "per_unit", packageQty: null, choice: { code: "set" } });
  assert.deepEqual(await ok("ap_document_printing", undefined), { unitName: "page", pricingUnit: "per_page", packageQty: null, choice: { code: "page" } });
  assert.deepEqual(await ok("ap_plans", { code: "sheet" }), { unitName: "sheet", pricingUnit: "per_unit", packageQty: null, choice: { code: "sheet" } });
  assert.deepEqual(await ok("ap_flyers", { code: "other", customName: " ream ", packQty: 500 }),
    { unitName: "ream", pricingUnit: "per_package", packageQty: 500, choice: { code: "other", packQty: 500, customName: "ream" } });
  assert.deepEqual(await ok("ap_shirts", { code: "other", customName: "roll" }), { unitName: "roll", pricingUnit: "per_unit", packageQty: null, choice: { code: "other", customName: "roll" } });

  const no = async (serviceId, unit, field) =>
    assert.deepEqual(await refusal(call(setup(), "supplier", "POST", "/me/template-products", { ...fullBody(setup(), serviceId), unit })), { status: 400, code: "invalid_template_unit", field }, JSON.stringify(unit));
  await no("ap_flyers", { code: "box" }, "unit.code");
  await no("ap_flyers", { code: "pack", packQty: 1 }, "unit.packQty");
  await no("ap_flyers", { code: "pack", packQty: 10001 }, "unit.packQty");
  await no("ap_flyers", { code: "pc", packQty: 5 }, "unit.packQty");
  await no("ap_shirts", { code: "dozen", packQty: 10 }, "unit.packQty");
  await no("ap_document_printing", { code: "other", customName: "ream" }, "unit.code");
  await no("ap_plans", { code: "pc" }, "unit.code");
  await no("ap_flyers", { code: "other", customName: "" }, "unit.customName");
  await no("ap_flyers", { code: "other", customName: "x".repeat(21) }, "unit.customName");
  await no("ap_flyers", { code: "pc", customName: "piece" }, "unit.customName");
  await no("ap_flyers", { code: "pc", extra: 1 }, "unit");
});

test("a unit change on an approved listing reopens review while the approved unit keeps selling", async () => {
  const s = setup();
  const body = { ...fullBody(s, "ap_id_photos"), unit: { code: "set" } };
  const saved = await call(s, "supplier", "POST", "/me/template-products", body);
  const listing = item(s, saved);
  await approve(s, listing);
  assert.equal(listing.reviewStatus, "approved");
  const approvedSensitive = sensitiveSnapshot(listingSnapshot(s, listing));
  assert.notEqual(sensitiveSnapshot({ ...listingSnapshot(s, listing), item: { ...listing, unitName: "pc" } }), approvedSensitive, "the unit noun alone is review-sensitive");

  const changed = await call(s, "supplier", "PUT", `/me/template-products/${listing.id}`, { ...body, unit: { code: "pc" }, expectedVersion: listing.version });
  assert.equal(changed.status, 200);
  assert.equal(listing.reviewStatus, "pending");
  assert.equal(listing.unitName, "pc");
  assert.equal(listing.approvedSnapshot.item.unitName, "set");
  assert.equal(publicCatalogItem(s, listing).unitName, "set", "clients see the approved unit until staff decide");
  assert.ok(s.notifications.some((n) => n.userId === "supplier" && n.type === "template_product_price_check"));
  await approve(s, listing);
  assert.equal(publicCatalogItem(s, listing).unitName, "pc");
});

test("the 200-box cap, whole pesos and the other price refusals", async () => {
  const s = setup();
  const prices = Array.from({ length: 201 }, (_, i) => ({ optionKey: `k${i}`, priceMinor: 100 }));
  assert.deepEqual(await refusal(call(s, "supplier", "POST", "/me/template-products", flyers({ prices }))), { status: 400, code: "template_price_limit", field: "prices" });
  const refused = async (prices) => refusal(call(setup(), "supplier", "POST", "/me/template-products", flyers({ prices })));
  assert.deepEqual(await refused([{ optionKey: "a6.one_side", priceMinor: 1250 }]), { status: 400, code: "template_price_whole_pesos", field: "prices[0].priceMinor" });
  for (const priceMinor of [0, -100, 1.5, "100", null, Number.MAX_SAFE_INTEGER + 1])
    assert.equal((await refused([{ optionKey: "a6.one_side", priceMinor }])).code, "template_price_required", String(priceMinor));
  assert.equal((await refused([])).code, "template_price_required");
  assert.deepEqual(await refused([{ optionKey: "a6.three_sides", priceMinor: 100 }]), { status: 400, code: "invalid_template_options", field: "prices[0].optionKey" });
  assert.deepEqual(await refused([{ optionKey: "standard", priceMinor: 100 }]), { status: 400, code: "invalid_template_options", field: "prices[0].optionKey" }, "v1 keys are not v2 keys");
  assert.equal((await refused([{ optionKey: "a6.one_side", priceMinor: 100 }, { optionKey: "a6.one_side", priceMinor: 200 }])).code, "invalid_template_options");
  assert.equal((await refused([{ optionKey: "a6.one_side", priceMinor: 100, label: "x" }])).code, "invalid_template_request");

  // The largest seeded table (Stickers, 24 boxes) fits; a table at the cap saves whole.
  const big = setup();
  const stickers = svc(big, "ap_stickers");
  stickers.table.rows = Array.from({ length: 20 }, (_, i) => ({ key: `r${i}`, label: `Row ${i}`, hint: null }));
  stickers.table.columns = Array.from({ length: 5 }, (_, i) => ({ key: `c${i}`, label: `Column ${i}`, hint: null }));
  const res = await call(big, "supplier", "POST", "/me/template-products", fullBody(big, "ap_stickers"));
  assert.equal(res.status, 201);
  assert.equal(res.body.item.optionGroups[0].options.length, 200);
});

test("a renamed row shows in the client label; only renamable rows take a name", async () => {
  const s = setup();
  const body = {
    addProductsServiceId: "ap_plans",
    readyTime: 60,
    rowNames: { blue_paper: " Blueprint ", whiteprint_bw: "Xerox", blue_ink: "" },
    prices: [
      { optionKey: "blue_paper.a1_24x36", priceMinor: 6000 },
      { optionKey: "whiteprint_bw.a1_24x36", priceMinor: 3000 },
      { optionKey: "whiteprint_colour.a1_24x36", priceMinor: 4000 },
    ],
  };
  const saved = await call(s, "supplier", "POST", "/me/template-products", body);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const listing = item(s, saved);
  assert.deepEqual(listing.templateData.rowNames, { blue_paper: "Blueprint", whiteprint_bw: "Xerox" });
  await approve(s, listing);
  const pub = publicCatalogItem(s, listing);
  assert.deepEqual(pub.optionGroups[0].options.map((o) => o.label),
    ["Xerox (Whiteprint, B&W lines) / A1", "Whiteprint (colour lines) / A1", "Blueprint (Blue paper) / A1"]);
  assert.deepEqual(pub.table.rows.map((r) => [r.key, r.shopName]), [["whiteprint_bw", "Xerox"], ["whiteprint_colour", null], ["blue_ink", null], ["blue_paper", "Blueprint"]]);
  assert.equal(pub.unitName, "sheet");
  assert.equal(pub.express.enabled ?? pub.express, false, "Express price rows come with the Express release");
  assert.equal(listing.turnaroundMinutes, 60);

  for (const rowNames of [{ a6: "Small" }, { nope: "x" }, { blue_paper: "x".repeat(31) }, { blue_paper: 5 }, ["Blueprint"]]) {
    const refused = await refusal(call(setup(), "supplier", "POST", "/me/template-products", { ...body, rowNames }));
    assert.equal(refused.code, "invalid_template_request", JSON.stringify(rowNames));
  }
  assert.equal((await refusal(call(setup(), "supplier", "POST", "/me/template-products", flyers({ rowNames: { a6: "Small" } })))).field, "rowNames.a6");
});

test("ready times follow the service: chips for regular work, minutes for Express", async () => {
  const s = setup();
  const docs = await call(s, "supplier", "POST", "/me/template-products", { ...fullBody(s, "ap_document_printing"), readyTime: 15 });
  assert.equal(docs.status, 201);
  assert.deepEqual([docs.body.item.template.readyTime, item(s, docs).turnaroundMinutes], [15, 15]);
  const plans = await call(s, "supplier", "POST", "/me/template-products", { ...fullBody(s, "ap_plans"), readyTime: "same_day" });
  assert.equal(plans.status, 201);
  for (const [serviceId, readyTime] of [["ap_document_printing", "same_day"], ["ap_document_printing", 45], ["ap_plans", 15], ["ap_flyers", "same_day"], ["ap_flyers", 60], ["ap_flyers", undefined]])
    assert.deepEqual(await refusal(call(setup(), "supplier", "POST", "/me/template-products", { ...fullBody(setup(), serviceId), readyTime })),
      { status: 400, code: "invalid_ready_time", field: "readyTime" }, `${serviceId} ${readyTime}`);
  const preview = await call(s, "supplier", "POST", "/me/template-products/preview", { ...fullBody(s, "ap_id_photos"), readyTime: "next_day" });
  assert.equal(preview.status, 200);
  assert.ok(preview.body.scheduling);
  assert.equal(s.catalogItems.some((i) => i.templateData?.addProductsServiceId === "ap_id_photos"), false, "a preview saves nothing");
});

test("services, service lines and listings that cannot take a v2 save", async () => {
  const s = setup();
  const post = (body) => refusal(call(s, "supplier", "POST", "/me/template-products", body));
  assert.deepEqual(await post(flyers({ addProductsServiceId: "ap_booklets" })), { status: 409, code: "add_products_service_not_open", field: "addProductsServiceId" });
  assert.equal((await post(flyers({ addProductsServiceId: "ap_nope" }))).code, "add_products_service_not_found");
  assert.equal((await post(flyers({ addProductsServiceId: null }))).code, "add_products_service_not_found");
  assert.equal((await post(flyers({ templateId: "tpl_flyers" }))).field, "templateId");
  assert.equal((await post(flyers({ supplierServiceId: "service_documents" }))).code, "template_service_required");
  assert.equal((await post(flyers({ supplierServiceId: "service_replacement" }))).code, "template_service_required", "another shop's line");
  svc(s, "ap_flyers").active = false;
  assert.equal((await post(flyers())).code, "add_products_service_not_found");
  svc(s, "ap_flyers").active = true;

  const saved = await call(s, "supplier", "POST", "/me/template-products", flyers());
  assert.deepEqual(await post(flyers()), { status: 409, code: "add_products_service_already_added", field: undefined });
  const path = `/me/template-products/${saved.body.item.id}`;
  assert.equal((await refusal(call(s, "supplier", "PUT", path, { ...flyers({ addProductsServiceId: "ap_brochures" }), expectedVersion: 1 }))).code, "template_change_not_allowed");
  assert.equal((await refusal(call(s, "supplier", "PUT", path, { templateId: "tpl_flyers", readyTime: "next_day", expectedVersion: 1, prices: [{ optionKey: "standard", priceMinor: 100 }] }))).code, "add_products_body_required");
  assert.equal((await refusal(call(s, "supplier", "PUT", path, { ...flyers(), expectedVersion: 99 }))).code, "catalog_item_stale");
  // Staff preparation and edits of these listings are a later release.
  assert.equal((await refusal(call(s, "ops", "POST", "/ops/shops/supplier/template-products", flyers()))).code, "add_products_staff_edit_unavailable");
  assert.equal((await refusal(call(s, "ops", "PUT", `/ops/shops/supplier/template-products/${saved.body.item.id}`, { ...flyers(), expectedVersion: 1 }))).code, "add_products_staff_edit_unavailable");
  // A v1 listing cannot be turned into a v2 one.
  const v1 = await call(s, "supplier", "POST", "/me/template-products", { templateId: "tpl_brochures", supplierServiceId: "service_supplier", readyTime: "next_day", prices: [{ optionKey: "standard", priceMinor: 100 }] });
  assert.equal(v1.status, 201, JSON.stringify(v1.body));
  assert.equal((await refusal(call(s, "supplier", "PUT", `/me/template-products/${v1.body.item.id}`, { ...flyers({ addProductsServiceId: "ap_brochures" }), expectedVersion: 1 }))).code, "template_change_not_allowed");
  assert.equal((await refusal(call(s, "client", "POST", "/me/template-products", flyers()))).status, 403);

  // Nothing else moved: the fixture's own listing is byte-identical.
  assert.deepEqual(s.catalogItems.find((i) => i.id === "item_supplier"), setup().catalogItems.find((i) => i.id === "item_supplier"));
});
