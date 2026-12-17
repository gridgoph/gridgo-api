// The client view's filter of saved Add products boxes the current table can
// no longer show (src/add-products-orphans.js), without a database.
import test from "node:test";
import assert from "node:assert/strict";
import { approvedCatalogView, withSettledCatalogView } from "../src/catalog-review-state.js";
import { clientBaseShiftMinor, orphanedBoxes } from "../src/add-products-orphans.js";
import { readOnlyStores } from "../src/read-only-stores.js";
import { defaultAddProductsServices } from "../src/add-products.js";

function store({ plans = true } = {}) {
  const services = defaultAddProductsServices();
  const service = services.find((s) => s.id === (plans ? "ap_plans" : "ap_flyers"));
  const keys = plans ? ["whiteprint_bw.a1_24x36", "blue_paper.a0"] : ["a6.one_side", "a4.one_side"];
  const item = {
    id: "table", supplierId: "shop", basePriceMinor: 3000, templateData: {
      addProductsServiceId: service.id, ...(plans ? { addProductsExpress: "plans" } : {}),
      optionKeys: Object.fromEntries(keys.map((k) => [`o_${k}`, k])),
      ...(plans ? { expressBoxes: {
        "whiteprint_bw.a1_24x36": { planType: "whiteprint", sizes: ["a1", "24x36"], tiers: ["bw"] },
        "blue_paper.a0": { planType: "blue_paper", sizes: ["a0", "36x42"], tiers: ["blue"] },
      } } : {}),
    },
    ...(plans ? { express: true, expressPricing: { plans: { whiteprint: { a1: { bw: 3000 }, "24x36": { bw: 3000 } }, blue_paper: { a0: { blue: 6000 }, "36x42": { blue: 6000 } } } } } : {}),
  };
  return {
    addProductsServices: services,
    catalogItems: [item, { id: "other", supplierId: "shop", basePriceMinor: 100 }],
    catalogOptionGroups: [{ id: "g", catalogItemId: "table", kind: "spec", required: true }, { id: "g_other", catalogItemId: "other" }],
    catalogOptions: [
      ...keys.map((k, i) => ({ id: `o_${k}`, optionGroupId: "g", priceModifierMinor: i * 3000, specBinding: { fieldCode: "add_products_box", value: k } })),
      { id: "extra", optionGroupId: "g", priceModifierMinor: 0, specBinding: null },
      { id: "o_other", optionGroupId: "g_other", priceModifierMinor: 0 },
    ],
  };
}

test("a store with every saved box still on its table is returned as it is", () => {
  const s = store();
  assert.equal(orphanedBoxes(s).size, 0);
  assert.equal(approvedCatalogView(s), s);
});

test("a removed Plans column drops its options and only the Express rows it wrote; the store is untouched", () => {
  const s = store();
  const plans = s.addProductsServices.find((x) => x.id === "ap_plans");
  plans.table = { ...plans.table, columns: plans.table.columns.filter((c) => c.key !== "a0") };
  const before = structuredClone(s);
  const view = approvedCatalogView(s);
  assert.deepEqual(view.catalogOptions.map((o) => o.id), ["o_whiteprint_bw.a1_24x36", "extra", "o_other"], "Extras and other listings stay");
  const item = view.catalogItems.find((i) => i.id === "table");
  assert.deepEqual(item.expressPricing, { plans: { whiteprint: { a1: { bw: 3000 }, "24x36": { bw: 3000 } } } });
  assert.deepEqual(Object.keys(item.templateData.expressBoxes), ["whiteprint_bw.a1_24x36"]);
  assert.deepEqual(s, before, "the shop's store is never changed");
  assert.equal(approvedCatalogView(view), view);
});

test("a hidden or SOON service, or one with no table, shows none of its boxes", () => {
  for (const change of [(x) => (x.active = false), (x) => (x.status = "soon"), (x) => (x.table = null)]) {
    const s = store({ plans: false });
    change(s.addProductsServices.find((x) => x.id === "ap_flyers"));
    assert.deepEqual([...orphanedBoxes(s).get("table")].sort(), ["a4.one_side", "a6.one_side"]);
    assert.deepEqual(approvedCatalogView(s).catalogOptions.map((o) => o.id), ["extra", "o_other"]);
  }
});

test("a listing under review is filtered on its approved version", () => {
  const s = store({ plans: false });
  const live = s.catalogItems[0];
  live.approvedSnapshot = { item: structuredClone(live), catalogOptionGroups: structuredClone(s.catalogOptionGroups.slice(0, 1)), catalogOptions: structuredClone(s.catalogOptions.slice(0, 3)) };
  live.reviewStatus = "pending";
  const flyers = s.addProductsServices.find((x) => x.id === "ap_flyers");
  flyers.table = { ...flyers.table, rows: flyers.table.rows.filter((r) => r.key !== "a6") };
  const view = approvedCatalogView(s);
  assert.deepEqual(view.catalogOptions.filter((o) => o.optionGroupId === "g").map((o) => o.id), ["o_a4.one_side", "extra"]);
  assert.equal(view.catalogItems[0].reviewStatus, "approved");
});

const dropA6 = (s) => {
  const flyers = s.addProductsServices.find((x) => x.id === "ap_flyers");
  s.addProductsServices = s.addProductsServices.map((x) => x === flyers ? { ...flyers, table: { ...flyers.table, rows: flyers.table.rows.filter((r) => r.key !== "a6") } } : x);
};

test("the client copy of a listing that lost its cheapest box shows the kept box as base, and the table without the gone row", () => {
  const s = store({ plans: false });
  s.catalogItems[0].templateData.table = structuredClone(s.addProductsServices.find((x) => x.id === "ap_flyers").table);
  dropA6(s);
  const item = approvedCatalogView(s).catalogItems.find((i) => i.id === "table");
  assert.equal(item.basePriceMinor, 3000, "money stays as saved: base plus modifier is the box price");
  assert.equal(clientBaseShiftMinor(item), 3000, "shown base moves to the A4 box (3000 + 3000)");
  assert.ok(!item.templateData.table.rows.some((r) => r.key === "a6"));
  assert.ok(item.templateData.table.rows.some((r) => r.key === "a4"));
  assert.ok(s.catalogItems[0].templateData.table.rows.some((r) => r.key === "a6"), "the shop's own table is untouched");
  assert.equal(clientBaseShiftMinor(s.catalogItems[0]), 0);
});

test("a read-only store is judged once; a writable store is judged on every call", () => {
  const frozen = store({ plans: false });
  readOnlyStores.add(frozen);
  assert.equal(approvedCatalogView(frozen), frozen, "nothing orphaned");
  dropA6(frozen); // cannot happen to a real read-only store: proves the answer is remembered
  assert.equal(approvedCatalogView(frozen), frozen, "the remembered answer is reused");

  const live = store({ plans: false });
  assert.equal(approvedCatalogView(live), live);
  dropA6(live);
  assert.notEqual(approvedCatalogView(live), live, "a writable store's change is seen at once");
});

test("a settled view is taken once for one projection and released after it", () => {
  const s = store({ plans: false });
  dropA6(s);
  const seen = withSettledCatalogView(s, (view) => {
    assert.equal(approvedCatalogView(s), view, "nested calls on the store reuse the view");
    assert.equal(withSettledCatalogView(s, (inner) => inner), view, "a nested settle reuses it too");
    return view;
  });
  assert.notEqual(approvedCatalogView(s), seen, "released: the next call judges the store again");
  const flyers = s.addProductsServices.find((x) => x.id === "ap_flyers");
  flyers.table = defaultAddProductsServices().find((x) => x.id === "ap_flyers").table;
  assert.equal(approvedCatalogView(s), s, "a change after release is seen");
});
