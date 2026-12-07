/**
 * The v1 template-product calls whose answers must not change with Add
 * products. `tests/fixtures/add-products-v1-baseline.json` is these answers as
 * produced by dev before Add products saves existed (gridgo-api cb7e310), by
 * running `node tests/fixtures/add-products-v1-capture.mjs <dev checkout>`.
 * The test replays the same calls on the current code with the switch off and
 * on and compares the serialized bytes.
 *
 * Takes its modules as arguments so the capture can run them from a dev copy.
 *
 * The routes take `now`, but public reads project shop hours at the wall
 * clock (`isOpenNow`, `nextOpeningAt`), so the calls run with `Date` frozen at
 * WALL_CLOCK: the Sunday afternoon in Manila when the baseline was captured,
 * when the fixture shop is closed until Monday 08:00.
 */
import { mock } from "node:test";

export const WALL_CLOCK = "2026-12-06T10:53:46.000Z";

export async function v1Answers(modules, options) {
  mock.timers.enable({ apis: ["Date"], now: Date.parse(WALL_CLOCK) });
  try {
    return await answers(modules, options);
  } finally {
    mock.timers.reset();
  }
}

async function answers({ fixture, actors, audit, AT, routeSupplierCatalog, publicCatalogItem, defaultTaxonomy, defaultAcceptedFileFormats,
  defaultProductTemplates, defaultAddProductsServices }, { addProducts } = {}) {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.productSetupRequests = [];
  if (addProducts) s.settings.addProducts = addProducts;
  let n = 0;
  const id = (prefix) => `${prefix}_${++n}`;
  const call = async (actor, method, path, body = {}) => {
    try {
      const res = await routeSupplierCatalog({ store: s, user: actors[actor], req: { method, headers: {} }, url: new URL(path, "http://api.test"),
        readBody: async () => structuredClone(body), id, now: () => AT, audit });
      return { status: res?.status ?? null, body: res?.body ?? null };
    } catch (error) {
      return { status: error.status ?? 500, error: error.code ?? String(error) };
    }
  };
  const body = { templateId: "tpl_flyers", supplierServiceId: "service_supplier", readyTime: "next_day",
    prices: [{ optionKey: "standard", priceMinor: 1250 }], minimumOrderQuantity: 3, clientTips: "Send a PDF." };
  const answers = [];
  const record = async (...args) => answers.push([args.slice(0, 3).join(" "), await call(...args)]);
  await record("supplier", "GET", "/me/product-templates?group=marketing");
  await record("supplier", "POST", "/me/template-products/preview", body);
  await record("supplier", "POST", "/me/template-products", body);
  const itemId = answers.at(-1)[1].body?.item?.id;
  await record("supplier", "GET", `/me/template-products/${itemId}`);
  await record("supplier", "PUT", `/me/template-products/${itemId}`, { ...body, expectedVersion: 1, prices: [{ optionKey: "standard", priceMinor: 1475 }] });
  await record("supplier", "POST", "/me/template-products/preview", { ...body, itemId });
  await record("supplier", "POST", `/me/template-products/${itemId}/ready-preview`, { readyTime: "2_3_days" });
  await record("supplier", "POST", "/me/template-products", { ...body, prices: [{ optionKey: "standard", priceMinor: 0 }] });
  await record("supplier", "POST", "/me/template-products", body);
  await record("ops", "POST", `/ops/catalog-reviews/${itemId}/decision`, { expectedVersion: 2, status: "approved" });
  await record("supplier", "PATCH", `/me/catalog-items/${itemId}`, { expectedVersion: 3, basePriceMinor: 1500 });
  await record("supplier", "PATCH", "/me/catalog-items/item_supplier", { expectedVersion: 1, name: "Flyer", basePriceMinor: 1100 });
  await record("supplier", "GET", "/me/catalog-items/item_supplier");
  await record("client", "GET", "/catalog/items/item_supplier");
  answers.push(["publicCatalogItem item_supplier", publicCatalogItem(s, s.catalogItems.find((i) => i.id === "item_supplier"))]);
  answers.push(["catalogItems", s.catalogItems]);
  return JSON.stringify(answers, null, 1);
}
