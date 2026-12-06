// Express prices written from a shop's Add products table (S3), proven over
// HTTP on PostgreSQL through the real Express quote (POST /express/shops,
// POST /express/drafts) and checkout (/me/carts/:id/checkout) routes.
import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, AT } from "./fixtures/reschedule.js";
import { apiForTest, domainClockEnv } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { expressPrintRequest } from "../src/express-print.js";
import { analysisKey } from "../src/colour-analysis.js";

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;
const location = { lat: 7.06, lng: 125.6 };
const LINES = { document_publication: "service_documents", specialized_prototyping: "service_plans" };
const DOC_PAPERS = ["a4", "short", "long", "a3"];
const TIER_BPS = { bw: 0, light: 1000, full: 6000 };

// One prepared single-page file per paper and tier, and one three-page mix.
const docInput = (fileId, paper) => ({ fileId, copies: 1, paper, colourMode: "auto", orientation: "auto", sides: "one", layout: "fit_to_paper", acceptedWarnings: [] });
const planInput = (fileId, paper, planType, colour) => ({ fileId, copies: 1, paper, planType, colour, printVersion: 2, orientation: "auto", sides: "one", layout: "fit_to_paper", acceptedWarnings: [] });
const PLAN_ROWS = [["whiteprint", "bw", "whiteprint_bw"], ["whiteprint", "colour", "whiteprint_colour"], ["blue_ink", "blue", "blue_ink"], ["blue_paper", "blue", "blue_paper"]];
const PLAN_COLUMNS = [["a2_20x30", ["a2", "20x30"]], ["a1_24x36", ["a1", "24x36"]], ["30x40", ["30x40"]], ["a0", ["a0", "36x42"]]];

function prepared(store, fileId, pages, inputs, productType) {
  const file = { fileId, ownerId: "client", purpose: "artwork", state: "ready", objectKey: `private/${fileId}.pdf`,
    declaredContentType: "application/pdf", detectedContentType: "application/pdf", originalFilename: `${fileId}.pdf`, size: 100,
    createdAt: AT, detected: { pageCount: pages.length }, artworkCheck: { status: "passed" }, references: [], colourAnalyses: [] };
  for (const input of inputs) {
    const request = expressPrintRequest(store.settings, input, productType);
    const key = analysisKey(request);
    const outputFileId = `out_${fileId}_${file.colourAnalyses.length}`;
    file.colourAnalyses.push({ key, request, status: "ready", outputFileId, requestedAt: AT, completedAt: AT,
      pages: pages.map((tier, i) => ({ page: i + 1, strongColourBps: TIER_BPS[tier] ?? 5000, printColour: productType === "plans" ? input.colour : tier === "bw" ? "bw" : "colour" })) });
    store.files.push({ fileId: outputFileId, ownerId: "client", purpose: "artwork", state: "ready", objectKey: `artwork/express/${outputFileId}.pdf`,
      declaredContentType: "application/pdf", detectedContentType: "application/pdf", originalFilename: "prepared.pdf", size: 100, createdAt: AT,
      detected: { pageCount: pages.length }, expressRendering: { key }, references: [] });
  }
  store.files.push(file);
}

async function setup(t, { enabled = true, mutate } = {}) {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE");
  const s = fixture();
  Object.assign(s, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [] });
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.settings.addProducts = { enabled, autoApprove: false };
  for (const supplierId of ["supplier", "replacement"]) {
    const base = s.supplierServices.find((x) => x.supplierId === supplierId);
    for (const [categoryCode, serviceId] of Object.entries(LINES)) {
      const id = supplierId === "supplier" ? serviceId : `${serviceId}_replacement`;
      s.supplierServices.push({ ...structuredClone(base), id, categoryCode });
      s.supplierServiceFileFormats.push({ supplierServiceId: id, formatCode: "pdf" });
    }
  }
  for (const tier of ["bw", "light", "full"]) prepared(s, `doc_${tier}`, [tier], DOC_PAPERS.map((p) => docInput(`doc_${tier}`, p)), "documents");
  prepared(s, "doc_mix", ["bw", "light", "full"], DOC_PAPERS.map((p) => docInput("doc_mix", p)), "documents");
  for (const [planType, colour] of PLAN_ROWS) {
    const fileId = `plan_${planType}_${colour}`;
    prepared(s, fileId, ["plan"], PLAN_COLUMNS.flatMap(([, sizes]) => sizes).map((size) => planInput(fileId, size, planType, colour)), "plans");
  }
  mutate?.(s);
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t, domainClockEnv(AT));
  const check = (response, status) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
  };
  // The shop's card on the file-aware Express map: its quote is the draft builder's.
  const card = async (input, productType = "documents", supplierId = "supplier") => {
    const body = check(await api("client", "POST", "/express/shops", { files: [input], location, fulfillmentMode: "pickup", productType }), 200);
    return body.shops.find((shop) => shop.supplierId === supplierId && shop.quote?.status === "priced") ?? null;
  };
  // What the shop is paid per page or sheet for one single-page file, through
  // a real draft and the accept-first send (checkout), or null when not offered.
  const charged = async (input, productType = "documents", supplierId = "supplier") => {
    const draft = await api("client", "POST", "/express/drafts", { acceptFirst: true, supplierId, location, fulfillmentMode: "pickup", productType, files: [input] });
    if (draft.status !== 201) return { status: draft.status, error: draft.body.error };
    const sent = check(await api("client", "POST", `/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation }), 201);
    const order = (await db.transaction(() => loadStore(db))).orders.find((o) => o.id === sent.order.id);
    const line = (await db.transaction(() => loadStore(db))).orderLineItems.find((l) => l.orderId === order.id);
    return { status: 201, supplierSubtotalMinor: order.supplierSubtotalMinor, catalogItemId: line?.sourceCatalogItemId, order };
  };
  const save = async (body, method = "POST", itemId) => {
    const path = itemId ? `/me/template-products/${itemId}` : "/me/template-products";
    return check(await api("supplier", method, path, body), method === "POST" ? 201 : 200).item;
  };
  const approve = async (itemId) => {
    const current = check(await api("supplier", "GET", `/me/template-products/${itemId}`), 200).item;
    return check(await api("ops", "POST", `/ops/catalog-reviews/${itemId}/decision`, { expectedVersion: current.version, status: "approved" }), 200);
  };
  return { db, api, check, card, charged, save, approve };
}

const documents = (prices, extra = {}) => ({ addProductsServiceId: "ap_document_printing", readyTime: 15,
  prices: Object.entries(prices).map(([optionKey, pesos]) => ({ optionKey, priceMinor: pesos * 100 })), ...extra });
const plans = (prices, extra = {}) => ({ addProductsServiceId: "ap_plans", readyTime: 60,
  prices: Object.entries(prices).map(([optionKey, pesos]) => ({ optionKey, priceMinor: pesos * 100 })), ...extra });


// The box prices a Documents table is saved with, in pesos (no A3).
const DOCS = { "bw.a4": 3, "light.a4": 8, "full.a4": 15, "bw.short": 2, "full.short": 12, "bw.long": 4 };

test("Documents: every paper and tier quotes and checks out at exactly the box the shop filled; an empty box is not offered", { skip }, async (t) => {
  const { db, card, charged, save, approve } = await setup(t);
  const item = await save(documents(DOCS));
  assert.equal(item.reviewStatus, "pending");
  assert.equal(await card(docInput("doc_bw", "a4")), null, "not on Express before the price check");
  await approve(item.id);
  const stored = (await db.transaction(() => loadStore(db))).catalogItems.find((i) => i.id === item.id);
  assert.deepEqual(stored.expressPricing, { a4: { bw: 300, light: 800, full: 1500 }, short: { bw: 200, full: 1200 }, long: { bw: 400 } });
  assert.equal(stored.express, true);
  for (const paper of DOC_PAPERS) for (const tier of ["bw", "light", "full"]) {
    const box = DOCS[`${tier}.${paper}`];
    const input = docInput(`doc_${tier}`, paper);
    const shown = await card(input);
    const paid = await charged(input);
    if (box == null) {
      assert.equal(shown, null, `${paper} ${tier}: an empty box is not offered`);
      assert.equal(paid.status, 409, `${paper} ${tier}: no draft for an empty box`);
      continue;
    }
    assert.equal(shown.price.perPageMinor, box * 100, `${paper} ${tier}: the card shows the box`);
    assert.equal(paid.supplierSubtotalMinor, box * 100, `${paper} ${tier}: checkout charges the box`);
    assert.equal(paid.catalogItemId, item.id);
  }
  // Three pages, one per tier, priced page by page from the A4 boxes.
  const mixed = await charged(docInput("doc_mix", "a4"));
  assert.equal(mixed.supplierSubtotalMinor, 300 + 800 + 1500);
  assert.deepEqual(mixed.order.expressOrder.printSettings[0].pagePricing.pages.map((p) => [p.tier, p.priceMinor]), [["bw", 300], ["light", 800], ["full", 1500]]);
  // A3 is offered only once its boxes are filled (and approved).
  const current = await save({ ...documents({ ...DOCS, "bw.a3": 10, "full.a3": 30 }), expectedVersion: (await db.transaction(() => loadStore(db))).catalogItems.find((i) => i.id === item.id).version }, "PUT", item.id);
  assert.equal(await card(docInput("doc_bw", "a3")), null, "A3 waits for the price check");
  await approve(current.id);
  assert.equal((await card(docInput("doc_bw", "a3"))).price.perPageMinor, 1000);
  assert.equal((await charged(docInput("doc_full", "a3"))).supplierSubtotalMinor, 3000);
});

test("Plans: both sizes of each pair, 36x42 with A0, quote and check out at the box", { skip }, async (t) => {
  const { db, card, charged, save, approve } = await setup(t);
  const prices = {};
  PLAN_ROWS.forEach(([, , row], r) => [["a2_20x30", 20], ["a1_24x36", 30], ["a0", 60]].forEach(([column, pesos]) => (prices[`${row}.${column}`] = pesos + r * 5)));
  const item = await save(plans(prices));
  await approve(item.id);
  const stored = (await db.transaction(() => loadStore(db))).catalogItems.find((i) => i.id === item.id);
  assert.deepEqual(stored.expressPricing.plans.whiteprint["36x42"], { bw: 6000, colour: 6500 });
  assert.deepEqual(stored.expressPricing.plans.blue_paper.a0, { blue: 7500 });
  for (const [planType, colour, row] of PLAN_ROWS) for (const [column, sizes] of PLAN_COLUMNS) for (const size of sizes) {
    const box = prices[`${row}.${column}`];
    const input = planInput(`plan_${planType}_${colour}`, size, planType, colour);
    const shown = await card(input, "plans");
    if (box == null) {
      assert.equal(shown, null, `${row} ${size}: 30x40 was left empty`);
      continue;
    }
    assert.equal(shown.price.perPageMinor, box * 100, `${row} ${size}`);
    if (size === "36x42" || size === "a1") assert.equal((await charged(input, "plans")).supplierSubtotalMinor, box * 100, `${row} ${size} checkout`);
  }
});

test("the Express ready time is the table's, and Express goes live with approval while a held line never sells", { skip }, async (t) => {
  const { db, api, check, card, charged, save, approve } = await setup(t);
  const item = await save(documents({ "bw.a4": 3 }, { readyTime: 60 }));
  await approve(item.id);
  const directory = async () => check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}`), 200)
    .shops.find((shop) => shop.supplierId === "supplier");
  const slow = Date.parse((await directory()).readyAt);
  const version = () => db.transaction(() => loadStore(db)).then((st) => st.catalogItems.find((i) => i.id === item.id).version);
  // A price change waits for the price check; the ready time is live at once, as for every listing.
  await save({ ...documents({ "bw.a4": 5 }), expectedVersion: await version() }, "PUT", item.id);
  assert.equal(Date.parse((await directory()).readyAt), slow - 45 * 60000, "15 minutes instead of 60");
  assert.equal((await card(docInput("doc_bw", "a4"))).readyAt, (await directory()).readyAt);
  assert.equal((await card(docInput("doc_bw", "a4"))).price.perPageMinor, 300, "the approved box keeps selling");
  await approve(item.id);
  assert.equal((await charged(docInput("doc_bw", "a4"))).supplierSubtotalMinor, 500);
  // A suspended service line or a hidden listing is not on Express.
  await db.transaction(async () => {
    const st = await loadStore(db);
    st.supplierServices.find((x) => x.id === "service_documents").state = "suspended";
    await saveStore(db, st);
  });
  assert.equal(await card(docInput("doc_bw", "a4")), null);
  assert.equal((await directory()), undefined);
  await db.transaction(async () => {
    const st = await loadStore(db);
    st.supplierServices.find((x) => x.id === "service_documents").state = "live";
    st.catalogItems.find((i) => i.id === item.id).active = false;
    await saveStore(db, st);
  });
  assert.equal(await card(docInput("doc_bw", "a4")), null);
});

// An older, hand-entered Express Documents listing: first in store order.
const OLD = { a4: { bw: 500, light: 900, full: 1200 }, short: { bw: 500, light: 900, full: 1200 }, long: { bw: 600, light: 1000, full: 1300 } };
function oldListing(s, supplierId = "supplier", serviceId = "service_documents") {
  s.catalogItems.unshift({ ...structuredClone(s.catalogItems.find((i) => i.supplierId === supplierId)), id: `old_docs_${supplierId}`, supplierServiceId: serviceId,
    subcategoryCode: "document_printing", pricingUnit: "per_page", basePriceMinor: 500, express: true, printLayouts: ["fit_to_paper"], sortOrder: 0,
    turnaroundMode: "override", turnaroundMinutes: 120, turnaroundHours: 2, minimumTurnaroundMinutes: 120, minimumTurnaroundHours: 2, expressPricing: structuredClone(OLD) });
  const photo = s.files.find((f) => f.fileId === s.catalogItemPhotos[0].fileId);
  s.files.push({ ...structuredClone(photo), fileId: `photo_old_${supplierId}`, objectKey: `${photo.objectKey}_old_${supplierId}`, references: [] });
  s.catalogItemPhotos.push({ catalogItemId: `old_docs_${supplierId}`, fileId: `photo_old_${supplierId}`, sortOrder: 0, createdAt: AT });
  s.catalogOptionGroups.push({ id: `old_size_${supplierId}`, catalogItemId: `old_docs_${supplierId}`, name: "Paper size", kind: "spec", required: true, selectionMode: "single", sortOrder: 0, createdAt: AT, updatedAt: AT });
  s.catalogOptions.push(...["A4", "Short", "Long"].map((label, i) => ({ id: `old_${label}_${supplierId}`, optionGroupId: `old_size_${supplierId}`, label, priceModifierMinor: 0,
    specBinding: { fieldCode: "size", value: label }, active: true, sortOrder: i, createdAt: AT, updatedAt: AT })));
}

test("table first: a shop with an older Express listing is priced from the table wherever a box is filled", { skip }, async (t) => {
  const { db, api, check, card, charged, save, approve } = await setup(t, { mutate: (s) => { oldListing(s); oldListing(s, "replacement", "service_documents_replacement"); } });
  const others = async () => JSON.stringify((await card(docInput("doc_full", "long"), "documents", "replacement")));
  const replacementBefore = await others();
  const oldRow = async () => JSON.stringify((await db.query("SELECT * FROM supplier_catalog_items WHERE id = 'old_docs_supplier'")).rows) +
    JSON.stringify((await db.query("SELECT * FROM supplier_catalog_express_prices WHERE catalog_item_id = 'old_docs_supplier' ORDER BY 1,2,3,4")).rows);
  const before = await oldRow();
  assert.equal((await charged(docInput("doc_bw", "a4"))).supplierSubtotalMinor, 500, "control: the old listing prices A4 today");

  const item = await save(documents({ "bw.a4": 3, "full.a4": 15 }));
  await approve(item.id);
  const directory = async () => check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}`), 200)
    .shops.find((shop) => shop.supplierId === "supplier");
  assert.deepEqual((await directory()).catalogItemIds, [item.id, "old_docs_supplier"], "the table is first");
  const cases = [["doc_bw", "a4", 300, item.id], ["doc_full", "a4", 1500, item.id],
    ["doc_light", "a4", 900, "old_docs_supplier"], ["doc_bw", "long", 600, "old_docs_supplier"], ["doc_full", "short", 1200, "old_docs_supplier"]];
  // Before any order queues work: the directory shows the table's ready time,
  // and each card's ready time is that of the listing that prices it.
  const tableReady = Date.parse((await directory()).readyAt);
  const shown = [];
  for (const [fileId, paper, minor, itemId] of cases) {
    const shop = await card(docInput(fileId, paper));
    assert.equal(shop.price.perPageMinor, minor, `${paper} ${fileId} card`);
    if (itemId === item.id) assert.equal(Date.parse(shop.readyAt), tableReady, `${paper} ${fileId} ready time`);
    else assert.ok(Date.parse(shop.readyAt) > tableReady, `${paper} ${fileId}: the old listing's two hours`);
    shown.push(shop);
  }
  for (const [fileId, paper, minor, itemId] of cases) {
    const paid = await charged(docInput(fileId, paper));
    assert.equal(paid.supplierSubtotalMinor, minor, `${paper} ${fileId} checkout`);
    assert.equal(paid.catalogItemId, itemId, `${paper} ${fileId} listing`);
  }
  // Removing a box falls back to the old listing, which prices that paper.
  const version = (await db.transaction(() => loadStore(db))).catalogItems.find((i) => i.id === item.id).version;
  await save({ ...documents({ "full.a4": 15 }), expectedVersion: version }, "PUT", item.id);
  await approve(item.id);
  assert.equal((await charged(docInput("doc_bw", "a4"))).supplierSubtotalMinor, 500);
  assert.equal((await charged(docInput("doc_full", "a4"))).supplierSubtotalMinor, 1500);
  assert.equal(await oldRow(), before, "the old listing is not changed in any way");
  assert.equal(await others(), replacementBefore, "a shop with only an old listing answers exactly as before");
});

test("Ask price treats a shop with a table as established, even for a paper it left empty", { skip }, async (t) => {
  const { api, check, save, approve } = await setup(t, { mutate: (s) => { s.settings.expressAskPriceVisible = true; } });
  const ask = () => api("client", "POST", "/express/ask-price", { location, files: [docInput("doc_bw", "long")], fulfillmentMode: "pickup", acceptFirst: true, looksRight: true, productType: "documents", supplierId: "supplier" });
  const askable = async () => check(await api("client", "POST", "/express/shops", { files: [docInput("doc_bw", "long")], location, fulfillmentMode: "pickup", acceptFirst: true }), 200)
    .shops.some((shop) => shop.supplierId === "supplier" && shop.askPrice === true);
  assert.equal(await askable(), true, "control: a shop with no Documents prices is askable");
  const item = await save(documents({ "bw.a4": 3 }));
  assert.equal(await askable(), true, "a table never approved does not establish");
  await approve(item.id);
  assert.equal(await askable(), false);
  assert.equal((await ask()).body.error, "express_ask_price_unavailable");
});

test("with the switch off nothing is written and Express answers exactly as with no table", { skip }, async (t) => {
  const { db, api, check, card, charged } = await setup(t, { enabled: false, mutate: (s) => oldListing(s) });
  const read = async () => JSON.stringify([await card(docInput("doc_mix", "a4")),
    check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}`), 200).shops]);
  const off = await read();
  const refused = await api("supplier", "POST", "/me/template-products", documents({ "bw.a4": 3 }));
  assert.deepEqual([refused.status, refused.body.error], [409, "add_products_disabled"]);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM supplier_catalog_express_prices WHERE catalog_item_id <> 'old_docs_supplier'")).rows[0].n, 0);
  assert.equal(await read(), off);
  assert.equal((await charged(docInput("doc_mix", "a4"))).supplierSubtotalMinor, 500 + 900 + 1200);
});

test("migration: 36x42 joins the plan sizes and nothing else changes", { skip }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  const defs = (await db.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'supplier_catalog_express_prices'::regclass AND contype = 'c'`)).rows.map((r) => r.def);
  assert.equal(defs.length, 2, defs.join("\n"));
  const check = defs.find((d) => d.includes("plan_type"));
  assert.match(check, /'36x42'/);
  assert.doesNotMatch(check.replace(/'36x42'::text,?\s*/g, ""), /36x42/);
});
