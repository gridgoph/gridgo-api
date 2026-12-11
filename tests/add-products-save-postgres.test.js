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
import { defaultAddProductsServices, defaultCategoryAddProducts, derivedOptions } from "../src/add-products.js";
import { clientMoneyMinor } from "../src/supplier-catalog.js";
import { releasedEditorPatch } from "./helpers/released-editor-patch.js";

const DATABASE_URL = process.env.DATABASE_URL;
const LINES = {
  marketing_collateral: "service_supplier",
  document_publication: "service_documents",
  specialized_prototyping: "service_plans",
  corporate_event_merch: "service_merch",
};

async function seeded(t, { enabled = true, mutate } = {}) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.settings.addProducts = { enabled, autoApprove: false };
  const base = s.supplierServices.find((x) => x.id === "service_supplier");
  for (const [categoryCode, serviceId] of Object.entries(LINES)) {
    if (serviceId === base.id) continue;
    s.supplierServices.push({ ...structuredClone(base), id: serviceId, categoryCode });
    s.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: "pdf" });
  }
  // A shop Manager: may use the ordinary listing editor, not the table save.
  s.shopMemberships.push({ shopId: "supplier", userId: "shopmanager", role: "staff", status: "active", createdAt: AT, updatedAt: AT });
  (s.shopTeamMemberSettings ||= []).push({ shopId: "supplier", userId: "shopmanager", manager: true, jobAlerts: true });
  s.users.push({ id: "shopmanager", role: "client", email: "shopmanager@example.invalid", name: "shopmanager", clerkUserId: "clerk_shopmanager", createdAt: AT, accountType: "individual" });
  s.userRoleMemberships.push({ userId: "shopmanager", role: "client", createdAt: AT });
  s.clientProfiles.push({ userId: "shopmanager", clientKind: "personal", updatedAt: AT });
  mutate?.(s);
  await db.transaction(() => saveStore(db, s));
  return { db, api: await apiForTest(t) };
}
const flyers = {
  addProductsServiceId: "ap_flyers",
  readyTime: "2_3_days",
  unit: { code: "pack", packQty: 100 },
  minimumOrder: { pieces: 150 },
  prices: [
    { optionKey: "a6.one_side", priceMinor: 30000 },
    { optionKey: "a5.two_sides", priceMinor: 65000 },
    { optionKey: "a4.one_side", priceMinor: 90000 },
  ],
};

test("migration adds only a nullable unit_name column", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  const column = (await db.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_name = 'supplier_catalog_items' AND column_name = 'unit_name'`)).rows;
  assert.deepEqual(column, [{ data_type: "text", is_nullable: "YES", column_default: null }]);
});

test("HTTP: a saved table persists, prices exactly through /me/catalog-quotes and projects its unit, minimum and table", { skip: !DATABASE_URL }, async (t) => {
  const { db, api } = await seeded(t);
  const created = await api("supplier", "POST", "/me/template-products", flyers);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.item.id;
  const row = (await db.query("SELECT unit_name, pricing_unit, package_qty, minimum_order_quantity, base_price_minor, review_status FROM supplier_catalog_items WHERE id = $1", [id])).rows[0];
  assert.deepEqual({ ...row, base_price_minor: Number(row.base_price_minor) },
    { unit_name: "pack", pricing_unit: "per_package", package_qty: 100, minimum_order_quantity: 2, base_price_minor: 30000, review_status: "pending" },
    "150 pieces rounds up to two packs of 100");

  const read = await api("supplier", "GET", `/me/template-products/${id}`);
  assert.deepEqual(read.body.prices, flyers.prices);
  assert.equal(read.body.item.minimumOrderPieces, 200);
  const list = await api("supplier", "GET", "/me/catalog-items");
  const listed = list.body.items.find((i) => i.id === id);
  assert.deepEqual([listed.unitName, listed.minimumOrderPieces], ["pack", 200]);
  assert.equal(Object.hasOwn(list.body.items.find((i) => i.id === "item_supplier"), "unitName"), false, "other listings answer as before");

  assert.equal((await api("client", "GET", `/catalog/items/${id}`)).status, 404, "pending until the price check");
  const approved = await api("ops", "POST", `/ops/catalog-reviews/${id}/decision`, { expectedVersion: created.body.item.version, status: "approved" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const pub = (await api("client", "GET", `/catalog/items/${id}`)).body.item;
  assert.deepEqual([pub.unitName, pub.minimumOrderPieces, pub.minimumOrderQuantity, pub.pricingUnit, pub.packageQty], ["pack", 200, 2, "per_package", 100]);
  assert.deepEqual(pub.table.rows.map((r) => r.key), ["a6", "a5", "a4", "short"]);
  assert.deepEqual(pub.table.columns.map((c) => c.label), ["One side", "Two sides"]);
  const staff = (await api("ops", "GET", `/ops/catalog/items/${id}`)).body.item;
  assert.deepEqual([staff.unitName, staff.minimumOrderPieces, staff.table.rowHeader], ["pack", 200, "Size"]);

  const store = await db.transaction(() => loadStore(db));
  assert.equal(store.catalogItems.find((i) => i.id === id).unitName, "pack");
  const options = pub.optionGroups[0].options;
  assert.deepEqual(options.map((o) => o.specBinding.value), flyers.prices.map((p) => p.optionKey));
  for (const { optionKey, priceMinor } of flyers.prices) {
    const option = options.find((o) => o.specBinding.value === optionKey);
    const quote = await api("client", "POST", "/me/catalog-quotes", { catalogItemId: id, quantity: 3, optionIds: [option.id] });
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.equal(quote.body.quote.clientUnitRateMinor, clientMoneyMinor(store, priceMinor), optionKey);
    assert.equal(quote.body.quote.clientLineSubtotalMinor, clientMoneyMinor(store, priceMinor * 3), optionKey);
  }
  const below = await api("client", "POST", "/me/catalog-quotes", { catalogItemId: id, quantity: 1, optionIds: [options[0].id] });
  assert.deepEqual([below.status, below.body.error], [409, "below_minimum_quantity"]);
  // The empty A5 one-side box was never created; no option ID names it.
  for (const optionIds of [[], ["sco_a5_one_side"]])
    assert.notEqual((await api("client", "POST", "/me/catalog-quotes", { catalogItemId: id, quantity: 2, optionIds })).status, 200, JSON.stringify(optionIds));

  // A unit change reopens the price check; clients keep the approved pack.
  const version = (await api("supplier", "GET", `/me/template-products/${id}`)).body.item.version;
  const changed = await api("supplier", "PUT", `/me/template-products/${id}`, { ...flyers, unit: { code: "pc" }, minimumOrder: { pieces: 150 }, expectedVersion: version });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual([changed.body.item.reviewStatus, changed.body.item.unitName, changed.body.item.minimumOrderPieces], ["pending", "pc", 150]);
  const still = (await api("client", "GET", `/catalog/items/${id}`)).body.item;
  assert.deepEqual([still.unitName, still.minimumOrderPieces], ["pack", 200]);
});

test("HTTP: every seeded open service's table saves and reads back from PostgreSQL", { skip: !DATABASE_URL }, async (t) => {
  const { api } = await seeded(t);
  const catalogue = (await api("supplier", "GET", "/me/add-products")).body;
  for (const service of catalogue.services.filter((x) => x.status === "open")) {
    const body = {
      addProductsServiceId: service.id,
      readyTime: service.readyChips?.default ?? service.expressReadyMinutes.default,
      prices: derivedOptions(service.table).map((o, i) => ({ optionKey: o.key, priceMinor: (i + 1) * 100 })),
      ...(service.minimumOrder ? { minimumOrder: { pieces: service.minimumOrder.default } } : {}),
    };
    const saved = await api("supplier", "POST", "/me/template-products", body);
    assert.equal(saved.status, 201, `${service.id} ${JSON.stringify(saved.body)}`);
    const read = await api("supplier", "GET", `/me/template-products/${saved.body.item.id}`);
    assert.deepEqual(read.body.prices, body.prices, service.id);
    assert.equal(read.body.item.unitName, service.units.default, service.id);
    assert.deepEqual(read.body.item.optionGroups[0].options.map((o) => o.specBinding.axes), service.options.map((o) => o.axes), service.id);
  }
  const after = (await api("supplier", "GET", "/me/add-products")).body;
  for (const service of after.services.filter((x) => x.status === "open")) assert.equal(service.addedItemIds.length, 1, service.id);
});

test("HTTP: with the switch off a v2 body is refused and a v1 body still saves", { skip: !DATABASE_URL }, async (t) => {
  const { db, api } = await seeded(t, { enabled: false });
  const refused = await api("supplier", "POST", "/me/template-products", flyers);
  assert.deepEqual([refused.status, refused.body.error], [409, "add_products_disabled"]);
  const preview = await api("supplier", "POST", "/me/template-products/preview", flyers);
  assert.deepEqual([preview.status, preview.body.error], [409, "add_products_disabled"]);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM supplier_catalog_items WHERE unit_name IS NOT NULL")).rows[0].n, 0);
  const v1 = await api("supplier", "POST", "/me/template-products", {
    templateId: "tpl_flyers", supplierServiceId: "service_supplier", readyTime: "next_day", prices: [{ optionKey: "standard", priceMinor: 1250 }],
  });
  assert.equal(v1.status, 201, JSON.stringify(v1.body));
  assert.equal(Object.hasOwn(v1.body.item, "unitName"), false);
});

const asShop = { headers: { "X-GRIDGO-Role": "supplier", "X-GRIDGO-Shop-Id": "supplier" } };
const fullBody = (service) => ({
  addProductsServiceId: service.id,
  readyTime: service.readyChips?.default ?? service.expressReadyMinutes.default,
  prices: derivedOptions(service.table).map((o, i) => ({ optionKey: o.key, priceMinor: (i + 1) * 100 })),
});

test("HTTP: approved Documents and Plans tables are not sold as regular orders (CEO Q7)", { skip: !DATABASE_URL }, async (t) => {
  const { api } = await seeded(t);
  const services = (await api("supplier", "GET", "/me/add-products")).body.services;
  for (const serviceId of ["ap_document_printing", "ap_plans"]) {
    const saved = await api("supplier", "POST", "/me/template-products", fullBody(services.find((x) => x.id === serviceId)));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const id = saved.body.item.id;
    const approved = await api("ops", "POST", `/ops/catalog-reviews/${id}/decision`, { expectedVersion: saved.body.item.version, status: "approved" });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal((await api("client", "GET", `/catalog/items/${id}`)).status, 404, serviceId);
    const quote = await api("client", "POST", "/me/catalog-quotes", { catalogItemId: id, quantity: 1, optionIds: [saved.body.item.optionGroups[0].options[0].id], measurement: { pages: 1 } });
    assert.deepEqual([quote.status, quote.body.error], [404, "catalog_item_not_found"], serviceId);
    const shop = await api("client", "GET", "/catalog/shops/supplier");
    assert.equal(JSON.stringify(shop.body).includes(id), false, `${serviceId} not on the shop page`);
  }
});

test("HTTP: Owner and Manager cannot change a table's grid in the ordinary editor, switch on or off", { skip: !DATABASE_URL }, async (t) => {
  const { db, api } = await seeded(t);
  const created = await api("supplier", "POST", "/me/template-products", flyers);
  assert.equal(created.status, 201);
  const id = created.body.item.id;
  const row = async () => (await db.query("SELECT base_price_minor, package_qty, minimum_order_quantity, unit_name, name, version FROM supplier_catalog_items WHERE id = $1", [id])).rows[0];
  const options = async () => (await db.query("SELECT o.id, o.label, o.price_modifier_minor FROM supplier_catalog_options o JOIN supplier_catalog_option_groups g ON g.id = o.option_group_id WHERE g.catalog_item_id = $1 ORDER BY o.id", [id])).rows;
  for (const enabled of [true, false]) {
    await db.transaction(async () => { const s = await loadStore(db); s.settings.addProducts = { enabled, autoApprove: false }; await saveStore(db, s); });
    const before = [await row(), await options()];
    for (const [actor, opts] of [["supplier", {}], ["shopmanager", asShop]]) {
      for (const body of [{ basePriceMinor: 40000, packageQty: 50 }, { minimumOrderQuantity: 9 }, { priceTiers: [{ minQuantity: 5, unitPriceMinor: 20000 }] }]) {
        const refused = await api(actor, "PATCH", `/me/catalog-items/${id}`, { expectedVersion: before[0].version, ...body }, opts);
        assert.deepEqual([refused.status, refused.body.error], [409, "add_products_table_owned"], `${enabled} ${actor} ${JSON.stringify(body)}`);
      }
      const groupId = created.body.item.optionGroups[0].id;
      const option = await api(actor, "POST", `/me/catalog-option-groups/${groupId}/options`, { expectedVersion: before[0].version, label: "A3 / Two sides", priceModifierMinor: 100 }, opts);
      assert.deepEqual([option.status, option.body.error], [409, "add_products_table_owned"], `${enabled} ${actor} option`);
    }
    assert.deepEqual([await row(), await options()], before, "nothing changed");
  }
  const renamed = await api("shopmanager", "PATCH", `/me/catalog-items/${id}`, { expectedVersion: (await row()).version, name: "Team flyers" }, asShop);
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal((await row()).name, "Team flyers");
});

test("HTTP: box names that cannot be stored are refused, never a 500", { skip: !DATABASE_URL }, async (t) => {
  const long = "L".repeat(40);
  const { db, api } = await seeded(t, {
    mutate: (s) => {
      // Rows an older validator could have stored: one too long, one duplicate.
      const flyers = s.addProductsServices.find((x) => x.id === "ap_flyers");
      flyers.table.extraAxis = { key: "paper", label: "Paper", values: [{ key: "x", label: `${long.slice(1)}1`, hint: null }, { key: "y", label: `${long.slice(1)}2`, hint: null }] };
      flyers.table.rows[0].label = long;
      flyers.table.columns[0].label = long;
      s.addProductsServices.find((x) => x.id === "ap_brochures").table.columns[1].label = "MATTE 150GSM";
    },
  });
  for (const [serviceId, optionKey, reason] of [["ap_flyers", "a6.one_side.x", "too_long"], ["ap_brochures", "bi_fold.matte_150gsm", "duplicate"]]) {
    const body = { addProductsServiceId: serviceId, readyTime: "2_3_days", prices: [{ optionKey, priceMinor: 100 }] };
    for (const path of ["/me/template-products/preview", "/me/template-products"]) {
      const refused = await api("supplier", "POST", path, body);
      assert.deepEqual([refused.status, refused.body.error, refused.body.reason], [400, "template_option_label_invalid", reason], `${serviceId} ${path} ${JSON.stringify(refused.body)}`);
    }
  }
  assert.equal((await db.query("SELECT count(*)::int AS n FROM supplier_catalog_items WHERE unit_name IS NOT NULL")).rows[0].n, 0);
  // Operations cannot define such a service in the first place.
  const staff = (await api("ops", "GET", "/ops/add-products/services")).body.services.find((x) => x.id === "ap_brochures");
  const { id: _id, version, categoryCode: _c, options: _o, ...definition } = staff;
  const refused = await api("ops", "PUT", "/ops/add-products/services/ap_brochures", { expectedVersion: version, service: definition });
  assert.deepEqual([refused.status, refused.body.error, refused.body.field], [400, "invalid_template_table", "table"]);
});

test("HTTP: the largest minimum a pack unit returns is accepted back unchanged", { skip: !DATABASE_URL }, async (t) => {
  const { api } = await seeded(t);
  const unit = { code: "pack", packQty: 9999 };
  const tooBig = await api("supplier", "POST", "/me/template-products", { ...flyers, unit, minimumOrder: { pieces: 100000 } });
  assert.deepEqual([tooBig.status, tooBig.body.error, tooBig.body.field], [400, "invalid_template_request", "minimumOrder.pieces"]);
  const saved = await api("supplier", "POST", "/me/template-products", { ...flyers, unit, minimumOrder: { pieces: 99990 } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.item.minimumOrderQuantity, saved.body.item.minimumOrderPieces], [10, 99990]);
  const again = await api("supplier", "PUT", `/me/template-products/${saved.body.item.id}`,
    { ...flyers, unit, minimumOrder: { pieces: saved.body.item.minimumOrderPieces }, expectedVersion: saved.body.item.version });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual([again.body.item.minimumOrderQuantity, again.body.item.minimumOrderPieces], [10, 99990]);
});

test("HTTP: the released full editor's rename saves for Owner and Manager, switch on and off; a changed grid field is refused", { skip: !DATABASE_URL }, async (t) => {
  const { db, api } = await seeded(t);
  const created = await api("supplier", "POST", "/me/template-products", flyers);
  const id = created.body.item.id;
  const grid = async () => (await db.query(`SELECT i.base_price_minor, i.pricing_unit, i.package_qty, i.minimum_order_quantity, i.unit_name,
    (SELECT json_agg(json_build_object('id', o.id, 'label', o.label, 'p', o.price_modifier_minor) ORDER BY o.id) FROM supplier_catalog_options o
      JOIN supplier_catalog_option_groups g ON g.id = o.option_group_id WHERE g.catalog_item_id = i.id) AS options
    FROM supplier_catalog_items i WHERE i.id = $1`, [id])).rows[0];
  const before = await grid();
  let n = 0;
  for (const enabled of [true, false]) {
    await db.transaction(async () => { const s = await loadStore(db); s.settings.addProducts = { enabled, autoApprove: false }; await saveStore(db, s); });
    for (const [actor, opts] of [["supplier", {}], ["shopmanager", asShop]]) {
      const shown = (await api(actor, "GET", `/me/catalog-items/${id}`, undefined, opts)).body.item;
      const name = `Flyers ${++n}`;
      const renamed = await api(actor, "PATCH", `/me/catalog-items/${id}`, { expectedVersion: shown.version, ...releasedEditorPatch(shown, { name }, { onTheBoard: true }) }, opts);
      assert.equal(renamed.status, 200, `${enabled} ${actor} ${JSON.stringify(renamed.body)}`);
      assert.equal(renamed.body.item.name, name);
      for (const edit of [{ basePriceMinor: shown.basePriceMinor + 100 }, { packageQty: 50 }, { minimumOrderQuantity: 9 }]) {
        const refused = await api(actor, "PATCH", `/me/catalog-items/${id}`, { expectedVersion: renamed.body.item.version, ...releasedEditorPatch(shown, { name: "x", ...edit }) }, opts);
        assert.deepEqual([refused.status, refused.body.error], [409, "add_products_table_owned"], `${enabled} ${actor} ${JSON.stringify(edit)}`);
      }
    }
  }
  assert.deepEqual(await grid(), before, "the grid never moved");
});

test("HTTP: labels the database folds alike are a clean 400, and the database's own refusal maps to the same 400", { skip: !DATABASE_URL }, async (t) => {
  const { db, api } = await seeded(t, {
    mutate: (s) => {
      const brochures = s.addProductsServices.find((x) => x.id === "ap_brochures");
      brochures.table.columns[0].label = "İpek";
      brochures.table.columns[1].label = "ipek";
    },
  });
  const keys = (await api("supplier", "GET", "/me/add-products")).body.services.find((x) => x.id === "ap_brochures").options.map((o) => o.key);
  const body = { addProductsServiceId: "ap_brochures", readyTime: "2_3_days", prices: keys.slice(0, 2).map((optionKey) => ({ optionKey, priceMinor: 10000 })) };
  for (const path of ["/me/template-products/preview", "/me/template-products"]) {
    const refused = await api("supplier", "POST", path, body);
    assert.deepEqual([refused.status, refused.body.error, refused.body.reason], [400, "template_option_label_invalid", "duplicate"], `${path} ${JSON.stringify(refused.body)}`);
  }
  // Any pair the validator might still miss is the same 400, never a 500.
  assert.equal((await api("supplier", "POST", "/me/template-products", flyers)).status, 201);
  const s = await loadStore(db);
  const option = s.catalogOptions[0];
  s.catalogOptions.push({ ...structuredClone(option), id: "opt_dupe", label: option.label.toUpperCase(), sortOrder: 19 });
  await assert.rejects(db.transaction(() => saveStore(db, s)), (error) => error.status === 400 && error.code === "template_option_label_invalid" && error.details.reason === "duplicate");
  const t2 = await loadStore(db);
  t2.catalogOptions[0].label = "L".repeat(101);
  await assert.rejects(db.transaction(() => saveStore(db, t2)), (error) => error.status === 400 && error.code === "template_option_label_invalid");
});

test("HTTP: Operations swaps two labels and the shop's save keeps option IDs and the cart line", { skip: !DATABASE_URL }, async (t) => {
  const { db, api } = await seeded(t);
  const body = { addProductsServiceId: "ap_flyers", readyTime: "2_3_days", prices: [{ optionKey: "a6.one_side", priceMinor: 30000 }, { optionKey: "a6.two_sides", priceMinor: 40000 }] };
  const created = await api("supplier", "POST", "/me/template-products", body);
  assert.equal(created.status, 201);
  const id = created.body.item.id;
  await api("ops", "POST", `/ops/catalog-reviews/${id}/decision`, { expectedVersion: created.body.item.version, status: "approved" });
  const ids = created.body.item.optionGroups[0].options.map((o) => [o.id, o.label]);
  const cart = await api("client", "POST", "/me/carts", { fulfillmentMode: "delivery", defaultDropoff: { lat: 7.07, lng: 125.61, label: "Home" } });
  const line = await api("client", "POST", `/me/carts/${cart.body.cart.id}/lines`, { catalogItemId: id, quantity: 1, optionIds: [ids[0][0]] });
  assert.equal(line.status, 201, JSON.stringify(line.body));
  const staff = (await api("ops", "GET", "/ops/add-products/services")).body.services.find((x) => x.id === "ap_flyers");
  const { id: _id, version, categoryCode: _c, options: _o, ...definition } = staff;
  const [one, two] = [definition.table.columns[0].label, definition.table.columns[1].label];
  definition.table.columns[0].label = two;
  definition.table.columns[1].label = one;
  assert.equal((await api("ops", "PUT", "/ops/add-products/services/ap_flyers", { expectedVersion: version, service: definition })).status, 200);
  const current = (await api("supplier", "GET", `/me/template-products/${id}`)).body.item;
  const saved = await api("supplier", "PUT", `/me/template-products/${id}`, { ...body, expectedVersion: current.version });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const after = saved.body.item.optionGroups[0].options.map((o) => [o.id, o.label]);
  assert.deepEqual(after.map(([optionId]) => optionId).sort(), ids.map(([optionId]) => optionId).sort(), "option IDs kept");
  assert.deepEqual(after.find(([optionId]) => optionId === ids[0][0])[1], ids[1][1], "labels swapped");
  const rows = (await db.query("SELECT id, label FROM supplier_catalog_options WHERE id = ANY($1) ORDER BY id", [ids.map(([optionId]) => optionId)])).rows;
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.label])), Object.fromEntries(after));
  const cartRead = await api("client", "GET", `/me/carts/${cart.body.cart.id}`);
  assert.deepEqual(cartRead.body.cart.lines[0].optionIds, [ids[0][0]]);
});

test("HTTP: a regular table stays sellable on every route after Operations makes its service Express", { skip: !DATABASE_URL }, async (t) => {
  const { db, api } = await seeded(t);
  const services = (await api("supplier", "GET", "/me/add-products")).body.services;
  const saved = await api("supplier", "POST", "/me/template-products", fullBody(services.find((x) => x.id === "ap_flyers")));
  const id = saved.body.item.id;
  await api("ops", "POST", `/ops/catalog-reviews/${id}/decision`, { expectedVersion: saved.body.item.version, status: "approved" });
  const optionIds = [saved.body.item.optionGroups[0].options[0].id];
  const check = async (label) => {
    assert.equal((await api("client", "GET", `/catalog/items/${id}`)).status, 200, label);
    const quote = await api("client", "POST", "/me/catalog-quotes", { catalogItemId: id, quantity: 1, optionIds });
    assert.equal(quote.status, 200, `${label} quote ${JSON.stringify(quote.body)}`);
    assert.ok(JSON.stringify((await api("client", "GET", "/catalog/shops/supplier")).body).includes(id), `${label} shop board`);
    const cart = await api("client", "POST", "/me/carts", { fulfillmentMode: "delivery", defaultDropoff: { lat: 7.07, lng: 125.61, label: "Home" } });
    assert.equal((await api("client", "POST", `/me/carts/${cart.body.cart.id}/lines`, { catalogItemId: id, quantity: 1, optionIds })).status, 201, `${label} cart`);
  };
  await check("before");
  // Operations later classifies the service as Express (stored as such edits leave it).
  await db.transaction(async () => {
    const s = await loadStore(db);
    s.addProductsServices.find((x) => x.id === "ap_flyers").express = "documents";
    await saveStore(db, s);
  });
  assert.equal((await db.query("SELECT data->>'express' AS e FROM add_products_services WHERE id = 'ap_flyers'")).rows[0].e, "documents");
  await check("after the service became Express");
});

test("HTTP: the /me/catalog-items list carries an Add products table, so it asks for no photo; a listing without photos still does", { skip: !DATABASE_URL }, async (t) => {
  const { api } = await seeded(t, { mutate: (s) => { s.catalogItemPhotos = s.catalogItemPhotos.filter((p) => p.catalogItemId !== "item_supplier"); } });
  const created = await api("supplier", "POST", "/me/template-products", flyers);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.item.id;
  const check = async (stage) => {
    const list = await api("supplier", "GET", "/me/catalog-items");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listed = list.body.items.find((i) => i.id === id);
    const single = (await api("supplier", "GET", `/me/catalog-items/${id}`)).body.item;
    assert.equal(listed.blockers.includes("photo"), false, `${stage}: ${JSON.stringify(listed.blockers)}`);
    assert.deepEqual([listed.blockers, listed.complete], [single.blockers, single.complete], `${stage}: list and single read agree`);
    assert.equal(listed.template?.addProductsServiceId, "ap_flyers", stage);
    assert.deepEqual(listed.template, single.template, stage);
    assert.deepEqual(listed.table, single.table, stage);
    assert.notEqual(listed.table, null, stage);
    const plain = list.body.items.find((i) => i.id === "item_supplier");
    assert.equal(plain.blockers.includes("photo"), true, `${stage}: an ordinary listing without photos still needs one`);
    assert.equal(Object.hasOwn(plain, "template"), false, stage);
    assert.deepEqual(plain.blockers, (await api("supplier", "GET", "/me/catalog-items/item_supplier")).body.item.blockers, stage);
  };
  await check("pending");
  const approved = await api("ops", "POST", `/ops/catalog-reviews/${id}/decision`, { expectedVersion: created.body.item.version, status: "approved" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await check("live");
});
