// A saved Add products price the current table can no longer show (its row,
// column or the whole service is gone) is hidden from clients until the shop
// saves the table again (gridgo-supplier#347, decided 8 December 2026). The
// shop's own reads keep it. Proven over HTTP on PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, AT } from "./fixtures/reschedule.js";
import { apiForTest } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { clientMoneyMinor } from "../src/supplier-catalog.js";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
const DROPOFF = { lat: 7.07, lng: 125.61, label: "Home" };

async function seeded(t) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.settings.addProducts = { enabled: true, autoApprove: false };
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t);
  const ok = async (status, ...call) => {
    const response = await api(...call);
    assert.equal(response.status, status, `${call.slice(0, 3).join(" ")}: ${JSON.stringify(response.body)}`);
    return response.body;
  };
  // Operations edits the service definition (the only way a box leaves a table).
  const editService = async (serviceId, change) => {
    const staff = (await ok(200, "ops", "GET", "/ops/add-products/services")).services.find((x) => x.id === serviceId);
    const { id: _id, version, categoryCode: _c, options: _o, ...service } = staff;
    change(service);
    return ok(200, "ops", "PUT", `/ops/add-products/services/${serviceId}`, { expectedVersion: version, service });
  };
  const saveApproved = async (body) => {
    const item = (await ok(201, "supplier", "POST", "/me/template-products", body)).item;
    await ok(200, "ops", "POST", `/ops/catalog-reviews/${item.id}/decision`, { expectedVersion: item.version, status: "approved" });
    return item;
  };
  return { db, api, ok, editService, saveApproved };
}

const box = (item, key) => item.optionGroups[0].options.find((o) => o.specBinding.value === key).id;
const flyers = (prices) => ({ addProductsServiceId: "ap_flyers", readyTime: "2_3_days",
  prices: Object.entries(prices).map(([optionKey, pesos]) => ({ optionKey, priceMinor: pesos * 100 })) });

test("a removed row hides its boxes from every client read and price, while the shop keeps them", { skip }, async (t) => {
  const { db, api, ok, editService, saveApproved } = await seeded(t);
  const item = await saveApproved(flyers({ "a6.one_side": 300, "a6.two_sides": 400, "a4.one_side": 900 }));
  const [a6, a4] = [box(item, "a6.one_side"), box(item, "a4.one_side")];
  const cart = (await ok(201, "client", "POST", "/me/carts", { fulfillmentMode: "delivery", defaultDropoff: DROPOFF })).cart;
  await ok(201, "client", "POST", `/me/carts/${cart.id}/lines`, { catalogItemId: item.id, quantity: 1, optionIds: [a6] });
  const before = (await ok(200, "client", "GET", `/catalog/items/${item.id}`)).item;
  assert.equal(before.fromPriceMinor, 30000);

  await editService("ap_flyers", (service) => { service.table.rows = service.table.rows.filter((r) => r.key !== "a6"); });
  const store = await db.transaction(() => loadStore(db));

  // Clients: the A6 boxes are gone from the listing, its "from" price and the shop board.
  const pub = (await ok(200, "client", "GET", `/catalog/items/${item.id}`)).item;
  assert.deepEqual(pub.optionGroups[0].options.map((o) => o.specBinding.value), ["a4.one_side"]);
  assert.equal(pub.fromPriceMinor, 90000, "the next box the table still shows");
  assert.equal(pub.clientFromPriceMinor, clientMoneyMinor(store, 90000));
  const board = JSON.stringify(await ok(200, "client", "GET", "/catalog/shops/supplier"));
  assert.ok(board.includes(a4) && !board.includes(a6), "shop board lists only the A4 box");
  // Quotes, cart and checkout refuse the orphaned box; the remaining one prices as before.
  assert.equal((await api("client", "POST", "/me/catalog-quotes", { catalogItemId: item.id, quantity: 1, optionIds: [a6] })).status, 400);
  const quote = await ok(200, "client", "POST", "/me/catalog-quotes", { catalogItemId: item.id, quantity: 1, optionIds: [a4] });
  assert.equal(quote.quote.clientUnitRateMinor, clientMoneyMinor(store, 90000));
  assert.equal((await api("client", "POST", `/me/carts/${cart.id}/lines`, { catalogItemId: item.id, quantity: 1, optionIds: [a6] })).status, 400);
  const checkout = await api("client", "POST", `/me/carts/${cart.id}/checkout`, { looksRight: true });
  assert.notEqual(checkout.status, 201, "a cart line on an orphaned box never checks out");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM orders")).rows[0].n, store.orders.length);

  // The shop: every saved price, as the app needs to say "No longer on the table".
  const own = await ok(200, "supplier", "GET", `/me/template-products/${item.id}`);
  assert.deepEqual(own.prices.map((p) => p.optionKey).sort(), ["a4.one_side", "a6.one_side", "a6.two_sides"]);
  const listed = (await ok(200, "supplier", "GET", "/me/catalog-items")).items.find((i) => i.id === item.id);
  assert.equal(listed.optionGroups[0].options.length, 3, "the shop's own list is unfiltered");
  // Nothing was rewritten.
  assert.equal((await db.query("SELECT count(*)::int AS n FROM supplier_catalog_options o JOIN supplier_catalog_option_groups g ON g.id = o.option_group_id WHERE g.catalog_item_id = $1", [item.id])).rows[0].n, 3);

  // Once the shop saves the table again the A6 prices are simply gone, and
  // putting the row back would show them again until then.
  await editService("ap_flyers", (service) => { service.table.rows = defaultAddProductsServices().find((x) => x.id === "ap_flyers").table.rows; });
  assert.equal((await ok(200, "client", "GET", `/catalog/items/${item.id}`)).item.optionGroups[0].options.length, 3);
});

test("a listing whose only price is orphaned reads as unavailable to clients, and a hidden service hides all its boxes", { skip }, async (t) => {
  const { db, api, ok, editService, saveApproved } = await seeded(t);
  // The shop's only flyer listing is the table, so the match can only offer it.
  await db.query("UPDATE supplier_catalog_items SET active = false WHERE id = 'item_supplier'");
  const only = await saveApproved(flyers({ "a6.one_side": 300 }));
  const match = async () => JSON.stringify((await ok(200, "client", "POST", "/me/matches", { subcategoryCode: "flyers",
    ranking: ["quality", "speed", "cost", "distance"], fulfillmentMode: "delivery", dropoff: DROPOFF })));
  assert.ok((await match()).includes(only.id), "matched while priced");
  await editService("ap_flyers", (service) => { service.table.rows = service.table.rows.filter((r) => r.key !== "a6"); });
  assert.equal((await api("client", "GET", `/catalog/items/${only.id}`)).status, 404);
  assert.equal((await api("client", "GET", "/catalog/shops/supplier")).status, 404, "the shop has nothing else to show");
  assert.ok(!(await match()).includes(only.id), "not matched on an orphaned price");
  assert.equal((await ok(200, "supplier", "GET", `/me/template-products/${only.id}`)).prices.length, 1);

  await editService("ap_flyers", (service) => { service.table.rows = defaultAddProductsServices().find((x) => x.id === "ap_flyers").table.rows; });
  assert.equal((await api("client", "GET", `/catalog/items/${only.id}`)).status, 200);
  await editService("ap_flyers", (service) => { service.active = false; });
  assert.equal((await api("client", "GET", `/catalog/items/${only.id}`)).status, 404, "a hidden service shows no box");
});
