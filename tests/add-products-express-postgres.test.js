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
    let request;
    // 36x42 is a Plans paper only while addProducts.enabled is on.
    try { request = expressPrintRequest(store.settings, input, productType); } catch { continue; }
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

async function setup(t, { enabled = true, mutate, clock = AT } = {}) {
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
  const api = await apiForTest(t, domainClockEnv(clock));
  const check = (response, status) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
  };
  // The shop's card on the file-aware Express map: its quote is the draft builder's.
  const card = async (input, productType = "documents", supplierId = "supplier", extra = {}) => {
    const body = check(await api("client", "POST", "/express/shops", { files: [input], location, fulfillmentMode: "pickup", productType, ...extra }), 200);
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
function oldListing(s, supplierId = "supplier", serviceId = "service_documents", minutes = 120) {
  s.catalogItems.unshift({ ...structuredClone(s.catalogItems.find((i) => i.supplierId === supplierId)), id: `old_docs_${supplierId}`, supplierServiceId: serviceId,
    subcategoryCode: "document_printing", pricingUnit: "per_page", basePriceMinor: 500, express: true, printLayouts: ["fit_to_paper"], sortOrder: 0,
    turnaroundMode: "override", turnaroundMinutes: minutes, turnaroundHours: minutes / 60, minimumTurnaroundMinutes: minutes, minimumTurnaroundHours: minutes / 60, expressPricing: structuredClone(OLD) });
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

// Review of https://github.com/gridgoph/gridgo-api/pull/581 (B1 to B5). The rule:
// one file is priced by ONE listing; the table when it can price the whole file.

test("B1: naming the older listing for a file the table prices still quotes, shows and checks out the table", { skip }, async (t) => {
  const { card, charged, save, approve } = await setup(t, { mutate: (s) => oldListing(s) });
  const item = await save(documents({ "bw.a4": 3 }));
  await approve(item.id);
  const named = { ...docInput("doc_bw", "a4"), catalogItemId: "old_docs_supplier" };
  const plain = await card(docInput("doc_bw", "a4"));
  const shown = await card(named);
  assert.equal(shown.price.perPageMinor, 300);
  assert.deepEqual([shown.price, shown.readyAt, shown.quote.totalMinor], [plain.price, plain.readyAt, plain.quote.totalMinor]);
  const paid = await charged(named);
  assert.deepEqual([paid.supplierSubtotalMinor, paid.catalogItemId], [300, item.id]);
  // A file the table cannot price is still priced by the listing named.
  const old = await charged({ ...docInput("doc_bw", "long"), catalogItemId: "old_docs_supplier" });
  assert.deepEqual([old.supplierSubtotalMinor, old.catalogItemId], [600, "old_docs_supplier"]);
});

test("B2: a prepared document needs only the tiers its pages print in; Light colour alone takes a light-only file", { skip }, async (t) => {
  const { db, api, check, card, charged, save, approve } = await setup(t);
  const item = await save(documents({ "light.short": 8, "bw.long": 4, "light.long": 7, "full.long": 12 }));
  await approve(item.id);
  assert.equal((await card(docInput("doc_light", "short"))).price.perPageMinor, 800);
  assert.deepEqual([(await charged(docInput("doc_light", "short"))).supplierSubtotalMinor], [800]);
  assert.equal(await card(docInput("doc_full", "short")), null, "full colour pages need the Full colour box");
  assert.equal(await card(docInput("doc_bw", "short")), null, "black-and-white pages need the B&W box");
  const located = async (paper) => check(await api("client", "GET", `/express/shops/locations?productType=documents&paper=${paper}`), 200)
    .shops.some((shop) => shop.supplierId === "supplier" && shop.availability === "open");
  assert.equal(await located("short"), true, "the directory offers a paper with only Light colour filled");
  assert.equal(await located("a4"), false);
  // Clearing Full colour leaves the Light colour box selling.
  const version = (await db.transaction(() => loadStore(db))).catalogItems.find((i) => i.id === item.id).version;
  await save({ ...documents({ "light.short": 8, "bw.long": 4, "light.long": 7 }), expectedVersion: version }, "PUT", item.id);
  await approve(item.id);
  assert.equal((await card(docInput("doc_light", "long"))).price.perPageMinor, 700);
  assert.equal(await card(docInput("doc_full", "long")), null);
  // A mix of B&W and Light on Long: both boxes, page by page.
  assert.equal(await card(docInput("doc_mix", "long")), null, "the mix has a full page, and Full colour is empty");
});

test("B3: a mixed file with a tier the table leaves empty is priced whole by the older listing, and only by it", { skip }, async (t) => {
  const { card, charged, save, approve } = await setup(t, { mutate: (s) => oldListing(s) });
  const item = await save(documents({ "bw.a4": 3, "full.a4": 15 }));
  await approve(item.id);
  const shown = await card(docInput("doc_mix", "a4"), "documents", "supplier", { acceptFirst: true });
  const paid = await charged(docInput("doc_mix", "a4"));
  assert.equal(paid.catalogItemId, "old_docs_supplier");
  assert.deepEqual(paid.order.expressOrder.printSettings[0].pagePricing.pages.map((p) => p.priceMinor), [500, 900, 1200]);
  assert.equal(paid.supplierSubtotalMinor, 2600);
  assert.deepEqual([shown.quote.totalMinor, shown.price.perPageMinor], [paid.order.totalMinor, Math.ceil(2600 / 3)]);
  // The pages the table can price alone stay with the table.
  assert.equal((await charged(docInput("doc_full", "a4"))).catalogItemId, item.id);
});

test("B3: with no listing able to price the whole file, the shop is not offered for it", { skip }, async (t) => {
  const { card, charged, save, approve } = await setup(t);
  const item = await save(documents({ "bw.a4": 3, "full.a4": 15 }));
  await approve(item.id);
  assert.equal(await card(docInput("doc_mix", "a4")), null);
  assert.equal((await charged(docInput("doc_mix", "a4"))).status, 409);
});

// A table saved under the previous piece (S2): approved, express false, no rows.
async function s2Table(db, save, approve) {
  const item = await save(documents({ "bw.a4": 3 }));
  await approve(item.id);
  await db.transaction(async () => {
    const st = await loadStore(db);
    const row = st.catalogItems.find((i) => i.id === item.id);
    row.express = false;
    row.printLayouts = [];
    delete row.expressPricing;
    delete row.templateData.expressBoxes;
    st.settings.addProducts.enabled = false;
    await saveStore(db, st);
  });
  return item;
}

test("B4: with the switch off a table saved under S2 is not established, and Ask price answers as on dev", { skip }, async (t) => {
  const { db, api, check, save, approve } = await setup(t, { mutate: (s) => { s.settings.expressAskPriceVisible = true; } });
  await s2Table(db, save, approve);
  const request = { files: [docInput("doc_bw", "long")], location, fulfillmentMode: "pickup", acceptFirst: true, productType: "documents" };
  const pins = async () => check(await api("client", "POST", "/express/shops", request), 200).shops.filter((shop) => shop.askPrice === true).map((shop) => shop.supplierId);
  const fileless = async () => check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}&acceptFirst=true`), 200)
    .shops.filter((shop) => shop.askPrice === true).map((shop) => shop.supplierId);
  // Dev's answers for this replay (reviewer's capture): the shop keeps its Ask price pin and the ask is sent.
  assert.ok((await pins()).includes("supplier"));
  assert.ok((await fileless()).includes("supplier"));
  const asked = await api("client", "POST", "/express/ask-price", { ...request, looksRight: true, supplierId: "supplier" });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
});

test("B4: with the switch off 36x42 is refused as on dev: preview, map, draft and Ask price", { skip }, async (t) => {
  const { api } = await setup(t, { enabled: false, mutate: (s) => {
    s.settings.expressAskPriceVisible = true;
    // A shop that sells Express Plans today, so the map quotes the request.
    oldListing(s);
    Object.assign(s.catalogItems.find((i) => i.id === "old_docs_supplier"), { supplierServiceId: "service_plans", subcategoryCode: "blueprint_cad_plotting",
      pricingUnit: "per_unit", expressPricing: { plans: { whiteprint: { a0: { bw: 6000 } } } } });
    s.catalogOptionGroups.find((g) => g.id === "old_size_supplier").name = "Size";
    s.catalogOptions.push({ id: "old_A0_supplier", optionGroupId: "old_size_supplier", label: "A0", priceModifierMinor: 0, specBinding: { fieldCode: "size", value: "A0" }, active: true, sortOrder: 3, createdAt: AT, updatedAt: AT });
  } });
  const input = planInput("plan_whiteprint_bw", "36x42", "whiteprint", "bw");
  const body = { files: [input], location, fulfillmentMode: "pickup", productType: "plans", acceptFirst: true };
  for (const [path, extra] of [["/express/preview", {}], ["/express/shops", {}], ["/express/drafts", { supplierId: "supplier" }], ["/express/ask-price", { supplierId: "supplier", looksRight: true }]]) {
    const answer = await api("client", "POST", path, { ...body, ...extra });
    assert.deepEqual([answer.status, answer.body.error], [400, "invalid_express_plan"], path);
  }
  // The six existing sizes answer as before.
  assert.notEqual((await api("client", "POST", "/express/preview", { ...body, files: [planInput("plan_whiteprint_bw", "a0", "whiteprint", "bw")] })).status, 400);
});

test("B5: at night a file-aware quote uses the listing that does the work for the file's window", { skip }, async (t) => {
  // 20:30 in Manila, night jobs until 21:00; the older listing takes 15 minutes, the table two hours.
  const night = "2026-10-05T12:30:00.000Z";
  const { card, charged, save, approve } = await setup(t, { clock: night, mutate: (s) => {
    oldListing(s, "supplier", "service_documents", 15);
    s.supplierProfiles.find((p) => p.userId === "supplier").availability = { nightJobs: "until_21" };
  } });
  const item = await save(documents({ "bw.a4": 3 }, { readyTime: 120 }));
  await approve(item.id);
  const shown = await card(docInput("doc_bw", "long"));
  assert.ok(shown, "the older 15-minute Long offer still fits the window");
  assert.equal(shown.price.perPageMinor, 600);
  assert.ok(Date.parse(shown.readyAt) <= Date.parse("2026-10-05T13:00:00.000Z"), shown.readyAt);
  assert.deepEqual([(await charged(docInput("doc_bw", "long"))).catalogItemId], ["old_docs_supplier"]);
  assert.equal(await card(docInput("doc_bw", "a4")), null, "the table's two hours do not fit the window");
});

// Confirmation of https://github.com/gridgoph/gridgo-api/pull/581 at 337e750:
// each file is priced by exactly one listing; a named listing is only a hint;
// no borrowing across a table; the switch is a true off switch.

test("B1: naming the table for a file it cannot fully price resolves to the older listing that can", { skip }, async (t) => {
  const { card, charged, save, approve } = await setup(t, { mutate: (s) => oldListing(s) });
  const item = await save(documents({ "bw.a4": 3, "full.a4": 15 }));
  await approve(item.id);
  const named = { ...docInput("doc_mix", "a4"), catalogItemId: item.id };
  const plain = await card(docInput("doc_mix", "a4"), "documents", "supplier", { acceptFirst: true });
  const shown = await card(named, "documents", "supplier", { acceptFirst: true });
  assert.ok(shown, "the named table does not hide the shop");
  assert.deepEqual([shown.price, shown.readyAt, shown.quote.totalMinor], [plain.price, plain.readyAt, plain.quote.totalMinor]);
  const paid = await charged(named);
  assert.deepEqual([paid.catalogItemId, paid.supplierSubtotalMinor, paid.order.totalMinor], ["old_docs_supplier", 2600, plain.quote.totalMinor]);
});

// An older listing priced by its options: Colour only, no B&W, no Express rows.
function colourOnlyListing(s) {
  oldListing(s);
  const old = s.catalogItems.find((i) => i.id === "old_docs_supplier");
  delete old.expressPricing;
  old.basePriceMinor = 1200;
  s.catalogOptionGroups.push({ id: "old_colour_supplier", catalogItemId: old.id, name: "Colour", kind: "spec", required: true, selectionMode: "single", sortOrder: 1, createdAt: AT, updatedAt: AT });
  s.catalogOptions.push({ id: "old_colour_full_supplier", optionGroupId: "old_colour_supplier", label: "Full colour", priceModifierMinor: 0, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT });
}

test("B3: a table's rows are never lent to an older listing's quote: a mixed file neither can price whole is not offered", { skip }, async (t) => {
  const { card, charged, save, approve } = await setup(t, { mutate: colourOnlyListing });
  const before = [await card(docInput("doc_mix", "a4")), (await charged(docInput("doc_mix", "a4"))).status];
  assert.deepEqual(before, [null, 409], "control: before the table the mixed file is not offered");
  assert.equal((await charged(docInput("doc_full", "a4"))).supplierSubtotalMinor, 1200, "control: the older listing prints colour");
  const item = await save(documents({ "bw.a4": 3 }));
  await approve(item.id);
  assert.equal(await card(docInput("doc_mix", "a4")), null);
  assert.equal((await charged(docInput("doc_mix", "a4"))).status, 409);
  // Each listing still prices the files it can price whole.
  assert.deepEqual([(await charged(docInput("doc_bw", "a4"))).catalogItemId, (await charged(docInput("doc_full", "a4"))).catalogItemId], [item.id, "old_docs_supplier"]);
});

async function setSwitch(db, enabled) {
  await db.transaction(async () => {
    const st = await loadStore(db);
    st.settings.addProducts.enabled = enabled;
    await saveStore(db, st);
  });
}

test("B4: switched off after a table was approved, Express answers from the older listing as on dev; switched on, the table returns untouched", { skip }, async (t) => {
  const { db, api, check, card, charged, save, approve } = await setup(t, { enabled: false, mutate: (s) => { s.settings.expressAskPriceVisible = true; oldListing(s); } });
  const directory = async () => check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}`), 200)
    .shops.find((shop) => shop.supplierId === "supplier");
  const a3Pin = async () => check(await api("client", "POST", "/express/shops", { files: [docInput("doc_bw", "a3")], location, fulfillmentMode: "pickup", productType: "documents", acceptFirst: true }), 200)
    .shops.some((shop) => shop.supplierId === "supplier" && shop.askPrice === true);
  const read = async () => {
    const shop = await card(docInput("doc_bw", "a4"));
    return { price: shop.price, readyAt: shop.readyAt, ids: (await directory()).catalogItemIds, directoryReady: (await directory()).readyAt, a3Pin: await a3Pin() };
  };
  const off = await read();
  assert.deepEqual([off.price.perPageMinor, off.ids, off.a3Pin], [500, ["old_docs_supplier"], true]);

  await setSwitch(db, true);
  const item = await save(documents({ "bw.a4": 3 }, { readyTime: 15 }));
  await approve(item.id);
  const on = await read();
  assert.deepEqual([on.price.perPageMinor, on.ids, on.a3Pin], [300, [item.id, "old_docs_supplier"], false]);
  const row = async () => JSON.stringify((await db.query("SELECT * FROM supplier_catalog_items WHERE id = $1", [item.id])).rows)
    + JSON.stringify((await db.query("SELECT * FROM supplier_catalog_express_prices WHERE catalog_item_id = $1 ORDER BY 1,2,3,4", [item.id])).rows);
  const saved = await row();

  await setSwitch(db, false);
  assert.deepEqual(await read(), off, "switched off: price, ready time, listing order and Ask price as before the table");
  const paid = await charged(docInput("doc_bw", "a4"));
  assert.deepEqual([paid.catalogItemId, paid.supplierSubtotalMinor], ["old_docs_supplier", 500]);
  const named = await api("client", "POST", "/express/drafts", { files: [{ ...docInput("doc_bw", "a4"), catalogItemId: item.id }], location, fulfillmentMode: "pickup", productType: "documents", acceptFirst: true, supplierId: "supplier" });
  assert.equal(named.status, 409, "the table cannot be named while the switch is off");
  assert.equal(await row(), saved, "nothing is rewritten while off");

  await setSwitch(db, true);
  assert.equal((await card(docInput("doc_bw", "a4"))).price.perPageMinor, 300, "switched on again, the table returns");
  assert.equal(await row(), saved);
});

test("B4: a shop with only a table listing is off Express while the switch is off", { skip }, async (t) => {
  const { db, api, check, card, save, approve } = await setup(t);
  const item = await save(documents({ "bw.a4": 3 }));
  await approve(item.id);
  assert.equal((await card(docInput("doc_bw", "a4"))).price.perPageMinor, 300);
  await setSwitch(db, false);
  assert.equal(await card(docInput("doc_bw", "a4")), null);
  const shops = check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}`), 200).shops;
  assert.ok(!shops.some((shop) => shop.supplierId === "supplier" && (shop.catalogItemIds || []).includes(item.id)));
});

// Second confirmation (5a88226): every Express read learns that a table takes
// part only through tableListingTakesPartInExpress.
test("B4 replay: switched off after on, a table-only shop reads exactly as its earlier (S2) form: location row, map pin and Ask price prefill", { skip }, async (t) => {
  const { db, api, check, save, approve } = await setup(t);
  const item = await save(documents({ "bw.a4": 7 }));
  await approve(item.id);
  await setSwitch(db, false);
  const request = { files: [docInput("doc_bw", "a4")], location, fulfillmentMode: "pickup", productType: "documents", acceptFirst: true };
  const shopReads = async () => ({
    row: check(await api("client", "GET", "/express/shops/locations?productType=documents&paper=a4"), 200).shops.find((s) => s.supplierId === "supplier") ?? null,
    pin: check(await api("client", "POST", "/express/shops", { ...request, includeUnavailable: true }), 200).shops.find((s) => s.supplierId === "supplier") ?? null,
  });
  const edit = (change) => db.transaction(async () => {
    const st = await loadStore(db);
    const row = st.catalogItems.find((i) => i.id === item.id);
    const before = structuredClone(row);
    change(row);
    await saveStore(db, st);
    return before;
  });
  const off = await shopReads();
  // The same listing as the earlier piece saved it: no Express flag, rows or boxes.
  const saved = await edit((row) => { row.express = false; delete row.expressPricing; delete row.templateData.expressBoxes; });
  const dev = await shopReads();
  assert.deepEqual(off, dev, "the switched-off table reads as its earlier form");
  assert.equal(off.row?.availability, "express_off");
  await edit((row) => Object.assign(row, saved));

  // Ask price (visible) prefills the owner's form as dev does: not from the table.
  await db.transaction(async () => { const st = await loadStore(db); st.settings.expressAskPriceVisible = true; await saveStore(db, st); });
  const asked = check(await api("client", "POST", "/express/ask-price", { ...request, looksRight: true, supplierId: "supplier" }), 201).order;
  const form = check(await api("supplier", "GET", `/orders/${asked.id}/express/ask-price`), 200);
  assert.deepEqual(form.priceGroups.map((g) => g.valuesMinor), [{ bwMinor: null, colourMinor: null }]);
});

// Decided 8 December 2026 (gridgo-supplier#347): a box the current table can no
// longer show is not offered, quoted or charged on Express until the shop saves
// again. The shop's own read keeps it.
test("a box whose column or row left the table is off Express; the rest of the table keeps selling", { skip }, async (t) => {
  const { db, api, check, card, charged, save, approve } = await setup(t);
  const item = await save(documents({ "bw.a4": 3, "full.a4": 15, "bw.short": 2 }));
  await approve(item.id);
  assert.equal((await card(docInput("doc_bw", "short"))).price.perPageMinor, 200, "control: Short is offered");
  const editService = (change) => db.transaction(async () => {
    const st = await loadStore(db);
    change(st.addProductsServices.find((x) => x.id === "ap_document_printing").table);
    await saveStore(db, st);
  });
  const directory = async () => check(await api("client", "GET", `/express/shops?lat=${location.lat}&lng=${location.lng}`), 200)
    .shops.find((shop) => shop.supplierId === "supplier");

  await editService((table) => { table.columns = table.columns.filter((c) => c.key !== "short"); });
  assert.equal(await card(docInput("doc_bw", "short")), null, "Short is no longer on the table");
  assert.equal((await charged(docInput("doc_bw", "short"))).status, 409);
  assert.equal((await card(docInput("doc_bw", "a4"))).price.perPageMinor, 300);
  assert.equal((await charged(docInput("doc_full", "a4"))).supplierSubtotalMinor, 1500);
  assert.deepEqual((await directory()).catalogItemIds, [item.id], "still on the map");

  await editService((table) => { table.rows = table.rows.filter((r) => r.key !== "bw"); });
  assert.equal(await card(docInput("doc_bw", "a4")), null, "B&W is no longer on the table");
  assert.equal((await charged(docInput("doc_full", "a4"))).supplierSubtotalMinor, 1500, "Full colour A4 still sells");

  await editService((table) => { table.rows = table.rows.filter((r) => r.key !== "full"); });
  assert.equal(await card(docInput("doc_full", "a4")), null);
  assert.equal(await directory(), undefined, "no box left: the shop's only Express listing is off the map");
  // The shop still reads every saved box, to show "No longer on the table".
  const own = check(await api("supplier", "GET", `/me/template-products/${item.id}`), 200);
  assert.deepEqual(own.prices.map((p) => p.optionKey).sort(), ["bw.a4", "bw.short", "full.a4"]);
  const stored = (await db.transaction(() => loadStore(db))).catalogItems.find((i) => i.id === item.id);
  assert.deepEqual(stored.expressPricing, { a4: { bw: 300, full: 1500 }, short: { bw: 200 } }, "nothing is rewritten");
});

// Review of gridgo-api#608: an Express draft made before the box left the
// table must not keep its snapshot price in the basket.
test("an Express draft on a box that left the table reads unpriced and unavailable, and its checkout is refused", { skip }, async (t) => {
  const { db, api, check, save, approve } = await setup(t);
  const item = await save(documents({ "bw.a4": 3, "bw.short": 2 }));
  await approve(item.id);
  const draft = check(await api("client", "POST", "/express/drafts", { acceptFirst: true, supplierId: "supplier", location, fulfillmentMode: "pickup",
    productType: "documents", files: [docInput("doc_bw", "short")] }), 201);
  const read = async () => check(await api("client", "GET", `/me/carts/${draft.cartId}`), 200).cart;
  const before = await read();
  assert.equal(before.lines[0].unavailable, null);
  assert.equal(before.lines[0].lineSubtotalMinor, 200, "control: priced while Short is on the table");
  assert.notEqual(before.clientQuote.totalMinor, null);

  await db.transaction(async () => {
    const st = await loadStore(db);
    const table = st.addProductsServices.find((x) => x.id === "ap_document_printing").table;
    table.columns = table.columns.filter((c) => c.key !== "short");
    await saveStore(db, st);
  });
  const after = await read();
  const [line] = after.lines;
  assert.equal(line.unavailable?.code, "option_not_available");
  assert.equal(line.lineSubtotalMinor, null, "the snapshot price is not shown");
  assert.equal(line.clientLineSubtotalMinor, null);
  assert.equal(after.clientQuote.totalMinor, null, "the basket has no payable total");
  assert.ok(after.clientQuote.reasons.some((r) => r.lineId === line.id && r.code === "catalog_item_stale"));
  assert.ok(after.groups.every((g) => g.totalMinor == null), "group totals agree");
  const checkout = await api("client", "POST", `/me/carts/${draft.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.confirmation });
  assert.equal(checkout.status, 400, JSON.stringify(checkout.body));
  assert.equal(checkout.body.error, "invalid_catalog_options");
});
