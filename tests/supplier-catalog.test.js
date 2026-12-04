import { resetDatabase } from './fixtures/reset-database.js';
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { replacePriceTiers, replaceSpeedTiers } from "../src/catalog-routes.js";
import { seedReferenceData } from "../src/seed.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import {
  appendOrderLineSnapshot,
  catalogItemBlockers,
  createOrderLineSnapshot,
  effectiveAcceptedFormats,
  listingStartersFor,
  privateCatalogItem,
  publicCatalogItem,
  publicSupplierShop, publicSupplierShops,
  selectedCatalogPrice,
} from "../src/supplier-catalog.js";
import { matchShop, MATCH_FACTORS } from "../src/order-match.js";
import { gridgoAmountMinor } from "../src/pricing.js";
import { routeSupplierCatalog } from "../src/catalog-routes.js";
import { UNOPENED_FILE_MESSAGE } from "../src/file-formats.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";

const DATABASE_URL = process.env.DATABASE_URL;
const AT = "2026-08-16T00:00:00.000Z";
const ISSUER = "https://casual-crab-9.clerk.accounts.dev";
const AUTHORIZED_PARTY = "http://localhost:19006";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" });

function fixture({ approvalStatus = "approved", fileFormatMode = "inherit", subcategoryCode = "tarpaulins_outdoor_banners" } = {}) {
  return {
    taxonomy: defaultTaxonomy(),
    users: [{ id: "supplier", role: "supplier", email: "shop@gridgo.test", phone: "+639171234567" }],
    userRoleMemberships: [{ userId: "supplier", role: "supplier" }],
    supplierProfiles: [{
      userId: "supplier", shopName: "Print Shop", contactName: "Supplier",
      shop: { lat: 7.1, lng: 125.6, label: "Davao" }, pickupAvailable: false, version: 1,
    }],
    supplierPaymentTerms: [{
      supplierId: "supplier", deliveryDownpaymentRateBps: 0,
      pickupFullOnlineEnabled: true, pickupDownpaymentStoreEnabled: false, version: 1,
    }],
    approvalCases: [{ id: "case_supplier", userId: "supplier", kind: "supplier", status: approvalStatus }],
    acceptedFileFormats: [
      { code: "pdf", displayName: "PDF", inputKind: "file", active: true },
      { code: "png", displayName: "PNG", inputKind: "file", active: true },
      { code: "retired", displayName: "Retired", inputKind: "file", active: false },
    ],
    supplierServices: [{
      id: "service", supplierId: "supplier", categoryCode: "marketing_collateral",
      state: "live", pricingBasis: "per_unit", standardTurnaroundHours: 24,
      turnaroundHours: 24, referenceRateMinor: 100000, rushEnabled: false, version: 1,
    }],
    supplierServiceFileFormats: [
      { supplierServiceId: "service", formatCode: "pdf" },
      { supplierServiceId: "service", formatCode: "retired" },
    ],
    catalogItems: [{
      id: "item", supplierId: "supplier", supplierServiceId: "service",
      name: "Tarpaulin", description: "Outdoor banner", basePriceMinor: 100,
      subcategoryCode, pricingUnit: "per_unit", packageQty: null,
      printerMaxWidthFeet: subcategoryCode === "tarpaulins_outdoor_banners" ? 5 : null,
      turnaroundMode: "inherit", turnaroundHours: null,
      fileFormatMode, active: true, sortOrder: 0, version: 3, createdAt: AT, updatedAt: AT,
    }],
    catalogItemFileFormats: fileFormatMode === "override"
      ? [{ catalogItemId: "item", formatCode: "png" }]
      : [],
    files: [{
      fileId: "photo", ownerId: "supplier", purpose: "catalog_item_photo",
      detectedContentType: "image/jpeg", size: 10, state: "ready",
      objectKey: "catalog/photo.jpg", createdAt: AT,
    }, {
      fileId: "logo", ownerId: "supplier", purpose: "supplier_shop_image",
      detectedContentType: "image/png", size: 10, state: "ready",
      objectKey: "catalog/logo.png", createdAt: AT,
    }],
    catalogItemPhotos: [{ catalogItemId: "item", fileId: "photo", sortOrder: 0, createdAt: AT }],
    supplierShopMedia: [{ supplierId: "supplier", slot: "logo", fileId: "logo", updatedAt: AT }],
    catalogOptionGroups: [
      { id: "size", catalogItemId: "item", name: "Size", kind: "spec", required: true, helpText: "Pick a size", sortOrder: 0, version: 1 },
      { id: "grommets", catalogItemId: "item", name: "Grommets", kind: "addon", required: false, helpText: null, sortOrder: 1, version: 1 },
    ],
    catalogOptions: [
      { id: "a3", optionGroupId: "size", label: "2x3", priceModifierMinor: -150, specBinding: { fieldCode: "size", value: "2x3" }, active: true, sortOrder: 0 },
      { id: "a4", optionGroupId: "size", label: "4x8", priceModifierMinor: 25, specBinding: { fieldCode: "size", value: "4x8" }, active: true, sortOrder: 1 },
      { id: "grommet", optionGroupId: "grommets", label: "Add grommets", priceModifierMinor: 20, active: true, sortOrder: 0 },
    ],
    listingStarters: [{
      id: "lst_tarpaulins_outdoor_banners",
      subcategoryCode: "tarpaulins_outdoor_banners",
      name: "Tarpaulin starter",
      defaultPricingUnit: "per_unit",
      defaultPackageQty: null,
      defaultTurnaroundHours: 24,
      defaultFormatCodes: ["pdf", "png", "jpeg", "psd", "canva_link"],
    }],
    listingStarterGroups: [
      { id: "lstg_tarp_size", starterId: "lst_tarpaulins_outdoor_banners", name: "Size", kind: "spec", required: true, helpText: "Finished size", sortOrder: 0 },
      { id: "lstg_tarp_grommets", starterId: "lst_tarpaulins_outdoor_banners", name: "Grommets", kind: "addon", required: false, helpText: null, sortOrder: 1 },
    ],
    listingStarterOptions: [
      { id: "lsto_tarp_2x3", starterGroupId: "lstg_tarp_size", label: "2x3", priceModifierMinor: 0, specBinding: { fieldCode: "size", value: "2x3" }, sortOrder: 0 },
      { id: "lsto_tarp_grommets", starterGroupId: "lstg_tarp_grommets", label: "Add grommets", priceModifierMinor: 1500, specBinding: null, sortOrder: 0 },
    ],
    orders: [{ id: "order", supplierId: "supplier" }],
    orderLineItems: [],
    orderLineItemOptions: [],
  };
}

function token(subject, claims = {}) {
  const current = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "gridgo-test-key" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: ISSUER, sub: subject, sid: `sess_${subject}`, azp: AUTHORIZED_PARTY,
    iat: current - 5, nbf: current - 5, exp: current + 300, ...claims,
  })).toString("base64url");
  const input = `${header}.${payload}`;
  return `${input}.${crypto.sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function startApi(extraEnv = {}) {
  const port = await freePort();
  const api = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: path.resolve("."),
    env: {
      ...process.env,
      DATABASE_URL,
      CLERK_SECRET_KEY: "test-only-placeholder",
      CLERK_ISSUER: ISSUER,
      CLERK_AUTHORIZED_PARTIES: AUTHORIZED_PARTY,
      CLERK_JWT_KEY: JWT_KEY,
      HOST: "127.0.0.1",
      PORT: String(port),
      GRIDGO_BUILD_SHA: "supplier-catalog-test",
      GRIDGO_BUILD_TIME: AT,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode != null) throw new Error(`API exited before health:\n${output}`);
    try {
      const response = await fetch(`${api}/health`);
      if (response.ok) return { api, child, output: () => output };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill("SIGTERM");
  throw new Error(`API did not become healthy:\n${output}`);
}

async function request(api, pathname, { method = "GET", subject, body, headers = {} } = {}) {
  const response = await fetch(`${api}${pathname}`, {
    method,
    headers: {
      ...(subject ? { Authorization: `Bearer ${token(subject)}` } : {}),
      ...(body == null ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

for (const standing of ["removed", "suspended"]) {
  test(`public catalogue hides ${standing} suppliers and restores reactivated accounts`, async () => {
    const store = fixture();
    store.catalogItems[0].reviewStatus = "approved";
    const read = (pathname) => routeSupplierCatalog({
      req: { method: "GET", headers: {} },
      url: new URL(pathname, "http://127.0.0.1"), store, user: null,
    });
    const details = [
      ["/catalog/shops/supplier", "catalog_shop_not_found"],
      ["/catalog/items/item", "catalog_item_not_found"],
      ["/catalog/media/photo", "catalog_media_not_found"],
      ["/catalog/media/logo", "catalog_media_not_found"],
    ];
    for (const accountStatus of ["active", standing, "active"]) {
      store.users[0].accountStatus = accountStatus;
      const visible = accountStatus === "active";
      const index = await read("/catalog/shops");
      assert.equal(index.status, 200);
      assert.deepEqual(index.body.shops.map(shop => shop.supplierId), visible ? ["supplier"] : []);
      for (const [pathname, error] of details) {
        const result = await read(pathname);
        assert.equal(result.status, visible ? 200 : 404, `${accountStatus}: ${pathname}`);
        if (!visible) assert.deepEqual(result.body, { error });
      }
      assert.deepEqual(catalogItemBlockers(store, store.catalogItems[0]), []);
      assert.equal(store.catalogItems[0].active, true);
      assert.equal(store.catalogItems[0].reviewStatus, "approved");
      assert.equal(store.supplierServices[0].state, "live");
    }
  });
}

test("effective accepted formats inherit service defaults and honor item overrides", () => {
  const inherited = fixture();
  assert.deepEqual(effectiveAcceptedFormats(inherited, inherited.catalogItems[0]).map((format) => format.code), ["pdf"]);

  const overridden = fixture({ fileFormatMode: "override" });
  assert.deepEqual(effectiveAcceptedFormats(overridden, overridden.catalogItems[0]).map((format) => format.code), ["png"]);
});

test("single-select modifiers use integer arithmetic and floor effective price at zero", () => {
  const store = fixture();
  assert.equal(selectedCatalogPrice(store, store.catalogItems[0], ["a3"]).effectiveUnitPriceMinor, 0);
  assert.equal(selectedCatalogPrice(store, store.catalogItems[0], ["a4", "grommet"]).effectiveUnitPriceMinor, 145);
});

test("from price uses cheapest required specs and ignores add-ons until selected", () => {
  const store = fixture();
  store.catalogItems[0].basePriceMinor = 10000;
  store.catalogOptions.find((option) => option.id === "a3").priceModifierMinor = 500;
  store.catalogOptions.find((option) => option.id === "a4").priceModifierMinor = 2500;
  store.catalogOptions.find((option) => option.id === "grommet").priceModifierMinor = -4000;
  const item = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(item.fromPriceMinor, 10500);
  assert.equal(item.acceptedFormats[0].inputKind, "file");
  assert.equal(item.subcategoryCode, "tarpaulins_outdoor_banners");
  assert.equal(item.optionGroups[1].kind, "addon");
  assert.deepEqual(item.prepSteps, []);
});

test("public catalog projection adds GRIDGO client prices without changing shop amounts", async () => {
  const store = fixture();
  store.settings = { serviceFeeRateBps: 4_500, issueWindowHours: 24, deliveryFeeBands: [] };
  store.catalogItems[0].basePriceMinor = 1_200;
  store.catalogOptions.find((option) => option.id === "a3").priceModifierMinor = 0;
  store.catalogOptions.find((option) => option.id === "a4").priceModifierMinor = 500;
  store.catalogOptions.find((option) => option.id === "grommet").priceModifierMinor = 200;

  const item = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(item.fromPriceMinor, 1_200);
  assert.equal(item.clientFromPriceMinor, 1_740);
  assert.equal(item.effectivePriceMinor, null);
  assert.equal(item.clientEffectivePriceMinor, null);

  const selected = publicCatalogItem(store, store.catalogItems[0], { selectedOptionIds: ["a4"] });
  assert.equal(selected.effectivePriceMinor, 1_700);
  assert.equal(selected.clientEffectivePriceMinor, gridgoAmountMinor(1_700, 4_500));

  store.settings.serviceFeeRateBps = 1_000;
  const cheaper = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(cheaper.fromPriceMinor, 1_200);
  assert.equal(cheaper.clientFromPriceMinor, 1_320);

  const shop = privateCatalogItem(store, store.catalogItems[0]);
  assert.equal(shop.basePriceMinor, 1_200);
  assert.equal(Object.hasOwn(shop, "clientFromPriceMinor"), false);

  const routed = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/catalog/items/item"),
    store,
    user: null,
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(routed.status, 200);
  assert.equal(routed.body.item.fromPriceMinor, 1_200);
  assert.equal(routed.body.item.clientFromPriceMinor, 1_320);
});

test("pending suppliers stay private while approved complete catalog items publish", () => {
  const pending = fixture({ approvalStatus: "pending" });
  assert.equal(publicCatalogItem(pending, pending.catalogItems[0]), null);
  assert.equal(publicSupplierShop(pending, "supplier"), null);

  const approved = fixture();
  assert.equal(publicCatalogItem(approved, approved.catalogItems[0])?.id, "item");
  assert.equal(publicSupplierShop(approved, "supplier")?.shopName, "Print Shop");
});

test("public catalog requires a complete active item under a live service", () => {
  const store = fixture();
  store.catalogItemPhotos = [];
  assert.ok(catalogItemBlockers(store, store.catalogItems[0], { publicOnly: true }).includes("photo"));
  assert.equal(publicCatalogItem(store, store.catalogItems[0]), null);

  const draft = fixture();
  draft.supplierServices[0].state = "draft";
  assert.equal(publicCatalogItem(draft, draft.catalogItems[0]), null);
});

test("suspending one listing hides it from clients and leaves its sibling live", async () => {
  const store = fixture();
  const sibling = { ...store.catalogItems[0], id: "sibling", name: "Sibling banner", sortOrder: 1 };
  store.catalogItems.push(sibling);
  store.catalogItemPhotos.push({ catalogItemId: "sibling", fileId: "photo", sortOrder: 0, createdAt: AT });
  const ops = { id: "ops", role: "ops_admin" };
  const admin = { id: "super", role: "super_admin" };
  const supplier = { id: "supplier", role: "supplier" };
  const route = (method, pathname, user, body = {}) => routeSupplierCatalog({
    req: { method, headers: {} },
    url: new URL(`http://127.0.0.1${pathname}`),
    store,
    user,
    readBody: async () => body,
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });

  const missing = await assert.rejects(
    () => route("POST", "/catalog-items/item/suspend", admin, {}),
    (error) => error.code === "reason_required",
  );
  assert.equal(missing, undefined);
  const shopDenied = await assert.rejects(
    () => route("POST", "/catalog-items/item/suspend", supplier, { reason: "Blurry sample" }),
    (error) => error.code === "forbidden",
  );
  assert.equal(shopDenied, undefined);
  const opsDenied = await assert.rejects(
    () => route("POST", "/catalog-items/item/suspend", ops, { reason: "Blurry sample" }),
    (error) => error.code === "forbidden",
  );
  assert.equal(opsDenied, undefined);

  await assert.rejects(
    () => route("POST", "/catalog-items/item/suspend", admin, { reason: "x".repeat(2001) }),
    (error) => error.status === 400 && error.code === "reason_too_long",
  );
  assert.equal(store.catalogItems[0].active, true);
  await assert.rejects(
    () => route("POST", "/catalog-items/item/suspend", { id: "client", role: "client" }, { reason: "Sample" }),
    (error) => error.code === "forbidden",
  );
  const suspended = await route("POST", "/catalog-items/item/suspend", admin, { reason: "  Blurry sample  " });
  assert.equal(suspended.status, 200);
  assert.equal(suspended.body.item.active, false);
  assert.equal(suspended.body.item.suspendReason, "Blurry sample");
  assert.equal(suspended.body.item.suspendedAt, AT);
  assert.equal(store.catalogItems.find((item) => item.id === "sibling").active, true);
  assert.equal(store.catalogItems.find((item) => item.id === "sibling").suspendReason, undefined);
  assert.equal(store.supplierServices[0].state, "live");
  assert.equal(publicCatalogItem(store, store.catalogItems.find((item) => item.id === "item")), null);
  assert.equal(publicCatalogItem(store, store.catalogItems.find((item) => item.id === "sibling"))?.id, "sibling");

  const firstSuspension = structuredClone(store.catalogItems[0]);
  const noticesBeforeRepeat = (store.notifications || []).length;
  await assert.rejects(
    () => route("POST", "/catalog-items/item/suspend", admin, { reason: "Replacement reason" }),
    (error) => error.status === 409 && error.code === "listing_suspended",
  );
  assert.deepEqual(store.catalogItems[0], firstSuspension);
  assert.equal(store.notifications.length, noticesBeforeRepeat);

  const shopView = await route("GET", "/me/catalog-items/item", supplier);
  assert.equal(shopView.status, 200);
  assert.equal(shopView.body.item.suspendReason, "Blurry sample");
  const notice = (store.notifications || []).find((row) => row.type === "listing_suspended");
  assert.equal(notice.userId, "supplier");
  assert.equal(notice.appRole, "supplier");
  assert.equal(notice.body, "Blurry sample");
  assert.equal(notice.catalogItemId, "item");

  const opsRestore = await assert.rejects(
    () => route("POST", "/catalog-items/item/restore", ops),
    (error) => error.code === "forbidden",
  );
  assert.equal(opsRestore, undefined);

  await assert.rejects(
    () => route("PATCH", "/me/catalog-items/item", supplier, {
      active: true,
      expectedVersion: shopView.body.item.version,
    }),
    (error) => error.code === "listing_suspended" && error.details.reason === "Blurry sample",
  );

  const restored = await route("POST", "/catalog-items/item/restore", admin);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.item.active, false);
  assert.equal(restored.body.item.suspendReason, null);
  assert.equal(restored.body.item.suspendedAt, null);
  assert.equal(publicCatalogItem(store, store.catalogItems.find((item) => item.id === "item")), null);
  const restoreNotice = store.notifications.find((row) => row.type === "listing_restored");
  assert.equal(restoreNotice.userId, "supplier");
  assert.equal(restoreNotice.appRole, "supplier");
  assert.equal(restoreNotice.catalogItemId, "item");
  assert.match(restoreNotice.body, /still hidden/);
  const published = await route("PATCH", "/me/catalog-items/item", supplier, {
    active: true, expectedVersion: restored.body.item.version,
  });
  assert.equal(published.body.item.active, true);
  assert.equal(publicCatalogItem(store, store.catalogItems[0])?.id, "item");

  // A listing the shop already hid also stays hidden after take-down and restore.
  store.catalogItems[0].active = false;
  await route("POST", "/catalog-items/item/suspend", admin, { reason: "x".repeat(2000) });
  const hiddenRestore = await route("POST", "/catalog-items/item/restore", admin);
  assert.equal(hiddenRestore.body.item.active, false);
  assert.equal(publicCatalogItem(store, store.catalogItems.find((item) => item.id === "sibling"))?.id, "sibling");
});

test("the platform registry lists uploadable types and resolves a plus query", async () => {
  const store = fixture();
  store.acceptedFileFormats = defaultAcceptedFileFormats();
  const listed = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/accepted-file-formats"),
    store,
    user: null,
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.formats.find((format) => format.code === "webp").uploadable, true);
  assert.equal(listed.body.formats.find((format) => format.code === "3mf").uploadable, false);
  assert.equal(listed.body.resolution, undefined);

  const found = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/accepted-file-formats?q=AI"),
    store,
    user: null,
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(found.status, 200);
  assert.equal(found.body.resolution.status, "unknown");
  assert.equal(found.body.resolution.message, UNOPENED_FILE_MESSAGE);

  const jpeg = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/accepted-file-formats?q=.jpg"),
    store,
    user: null,
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(jpeg.body.resolution.status, "matched");
  assert.equal(jpeg.body.resolution.format.code, "jpeg");
});

test("listing starters for a subcategory are platform copies, not shop records", () => {
  const store = fixture();
  const starters = listingStartersFor(store, "tarpaulins_outdoor_banners");
  assert.equal(starters.length, 1);
  assert.equal(starters[0].id, "lst_tarpaulins_outdoor_banners");
  assert.equal(starters[0].groups[0].name, "Size");
  assert.equal(starters[0].groups[1].kind, "addon");
  assert.equal(starters[0].defaultFormatCodes.includes("canva_link"), true);
});

test("creating from a starter copies groups and never stores the starter id", async () => {
  const store = fixture();
  store.catalogItems = [];
  store.catalogOptionGroups = [];
  store.catalogOptions = [];
  store.catalogItemPhotos = [];
  const user = store.users[0];
  const response = await routeSupplierCatalog({
    req: { method: "POST", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items"),
    store,
    user,
    readBody: async () => ({
      supplierServiceId: "service",
      starterId: "lst_tarpaulins_outdoor_banners",
      name: "Shop tarp",
      description: "Our outdoor banner",
      basePriceMinor: 45000,
      subcategoryCode: "tarpaulins_outdoor_banners",
      pricingUnit: "per_unit",
      turnaroundMode: "inherit",
      printerMaxWidthFeet: 5,
    }),
    id: (prefix) => `${prefix}_copied`,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(response.status, 201);
  const item = response.body.item;
  assert.equal(item.starterId, undefined);
  assert.equal(item.subcategoryCode, "tarpaulins_outdoor_banners");
  assert.equal(item.printerMaxWidthFeet, 5);
  assert.equal(item.optionGroups.length, 2);
  assert.equal(item.optionGroups[0].options[0].label, "2x3");
  assert.equal(item.optionGroups[1].kind, "addon");
  assert.equal(store.catalogItems[0].starterId, undefined);
});

test("create rejects a subcategory outside the owning service category", async () => {
  const store = fixture();
  store.catalogItems = [];
  await assert.rejects(
    () => routeSupplierCatalog({
      req: { method: "POST", headers: {} },
      url: new URL("http://127.0.0.1/me/catalog-items"),
      store,
      user: store.users[0],
      readBody: async () => ({
        supplierServiceId: "service",
        name: "Shirt",
        basePriceMinor: 28000,
        subcategoryCode: "custom_apparel",
        pricingUnit: "per_unit",
        turnaroundMode: "inherit",
      }),
      id: (prefix) => `${prefix}_bad`,
      now: () => AT,
      audit: () => {},
    }),
    (error) => error.code === "invalid_subcategory_code",
  );
});

test("order-line helper writes immutable catalog, option, format, price, and listing snapshots", () => {
  const store = fixture();
  const snapshot = createOrderLineSnapshot(store, {
    orderId: "order",
    catalogItemId: "item",
    optionIds: ["a4", "grommet"],
    quantity: 2,
    expectedVersion: 3,
    expectedServiceVersion: 1,
    acceptedFormatCode: "pdf",
    structuredSpec: {},
    createdAt: AT,
  }, (prefix) => `${prefix}_snap`);
  assert.equal(snapshot.lineItem.itemNameSnapshot, "Tarpaulin");
  assert.equal(snapshot.lineItem.pricingUnitSnapshot, "per_unit");
  assert.equal(snapshot.lineItem.packageQtySnapshot, null);
  assert.equal(snapshot.lineItem.turnaroundHoursSnapshot, 24);
  assert.equal(snapshot.lineItem.baseUnitPriceMinor, 100);
  assert.equal(snapshot.lineItem.effectiveUnitPriceMinor, 145);
  assert.equal(snapshot.lineItem.lineSubtotalMinor, 290);
  assert.deepEqual(snapshot.lineItem.acceptedFormatCodesSnapshot, ["pdf"]);
  assert.equal(snapshot.options[0].groupKindSnapshot, "spec");
  assert.equal(snapshot.options[1].groupKindSnapshot, "addon");
  assert.equal(snapshot.options[1].optionLabelSnapshot, "Add grommets");

  appendOrderLineSnapshot(store, {
    orderId: "order",
    catalogItemId: "item",
    optionIds: ["a4"],
    quantity: 1,
    expectedVersion: 3,
    expectedServiceVersion: 1,
    acceptedFormatCode: "pdf",
    structuredSpec: {},
    createdAt: AT,
  }, (prefix) => `${prefix}_appended`);
  assert.equal(store.orderLineItems.length, 1);
  assert.equal(store.orderLineItemOptions.length, 1);
});

test("POST option-groups accepts expectedVersion and an empty options array", async () => {
  const store = fixture();
  const response = await routeSupplierCatalog({
    req: { method: "POST", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items/item/option-groups"),
    store,
    user: store.users[0],
    readBody: async () => ({ expectedVersion: 3, name: "Rush", kind: "addon" }),
    id: (prefix) => `${prefix}_empty`,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(response.status, 201);
  assert.equal(response.body.group.name, "Rush");
  assert.deepEqual(response.body.group.options, []);
  assert.ok(catalogItemBlockers(store, store.catalogItems[0]).some((blocker) => blocker.startsWith("option_group:")));
});

test("DELETE listing with If-Match removes a never-ordered item from the list", async () => {
  const store = fixture();
  const created = await routeSupplierCatalog({
    req: { method: "POST", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items"),
    store,
    user: store.users[0],
    readBody: async () => ({
      supplierServiceId: "service",
      name: "Draft flyer",
      basePriceMinor: 1200,
      subcategoryCode: "flyers",
      pricingUnit: "per_unit",
      turnaroundMode: "inherit",
    }),
    id: (prefix) => `${prefix}_remove`,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.item.id, "sci_remove");
  const deleted = await routeSupplierCatalog({
    req: { method: "DELETE", headers: { "if-match": String(created.body.item.version) } },
    url: new URL("http://127.0.0.1/me/catalog-items/sci_remove"),
    store,
    user: store.users[0],
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(deleted.status, 200);
  const listed = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items"),
    store,
    user: store.users[0],
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(listed.body.items.some((item) => item.id === "sci_remove"), false);
  assert.equal(listed.body.total, listed.body.items.length);
  assert.equal(listed.body.nextCursor, undefined);
});

test("GET /me/catalog-items is shop-scoped and answers total", async () => {
  const store = fixture();
  store.users.push({ id: "other", role: "supplier" });
  store.catalogItems.push({
    ...store.catalogItems[0],
    id: "other_item",
    supplierId: "other",
    name: "Other tarp",
    sortOrder: 1,
  });
  const listed = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items"),
    store,
    user: store.users[0],
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.total, 1);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].id, "item");
  assert.equal(listed.body.nextCursor, undefined);
});

test("GET /me/catalog-items q hunts this shop's name and subcategory", async () => {
  const store = fixture();
  store.catalogItems.push({
    id: "card",
    supplierId: "supplier",
    supplierServiceId: "service",
    name: "Business card",
    description: "Calling card",
    basePriceMinor: 500,
    subcategoryCode: "flyers",
    pricingUnit: "per_unit",
    packageQty: null,
    turnaroundMode: "inherit",
    turnaroundHours: null,
    fileFormatMode: "inherit",
    active: true,
    sortOrder: 1,
    version: 1,
    createdAt: AT,
    updatedAt: AT,
  });
  const listed = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items?q=tarp"),
    store,
    user: store.users[0],
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].id, "item");
  assert.equal(listed.body.total, 1);
});

test("GET item includes persisted photos after postgres round-trip", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await resetDatabase(database, `TRUNCATE
    administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
    issues, claims, credit_ledger, credit_accounts, file_references, files,
    payout_milestones, order_payments, order_line_item_options, order_line_items, orders,
    supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media,
    supplier_catalog_item_file_formats, supplier_catalog_options, supplier_catalog_option_groups,
    supplier_catalog_items, supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
    listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
    zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
    taxonomy_category_aliases, taxonomy_categories, catalog_products, users,
    platform_settings RESTART IDENTITY CASCADE`);
  await seedReferenceData(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({
      id: "user_supplier", clerkUserId: "clerk_supplier_photos", email: "photos@gridgo.test",
      name: "Supplier", role: "supplier", verificationStatus: "approved", createdAt: AT,
    });
    store.userRoleMemberships.push({ userId: "user_supplier", role: "supplier", createdAt: AT });
    store.supplierProfiles.push({
      userId: "user_supplier", shopName: "Photo Shop", contactName: "Supplier",
      shop: { lat: 7.064, lng: 125.6085, label: "Davao Shop" }, pickupAvailable: false, updatedAt: AT,
    });
    store.supplierServices.push({
      id: "svc_photo", supplierId: "user_supplier", categoryCode: "marketing_collateral",
      state: "live", pricingBasis: "per_unit", referenceRateMinor: 1000, turnaroundHours: 24,
      version: 1, createdAt: AT, updatedAt: AT,
    });
    store.catalogItems.push({
      id: "sci_photo", supplierId: "user_supplier", supplierServiceId: "svc_photo",
      subcategoryCode: "flyers", name: "Flyer", description: "", basePriceMinor: 1000,
      pricingUnit: "per_unit", turnaroundMode: "inherit", fileFormatMode: "inherit",
      active: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT,
    });
    store.files.push({
      fileId: "file_sample", ownerId: "user_supplier", purpose: "catalog_item_photo",
      originalFilename: "sample.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg",
      size: 12, state: "ready", objectKey: "catalog/sample.jpg", references: [], createdAt: AT,
    });
    store.catalogItemPhotos.push({
      catalogItemId: "sci_photo", fileId: "file_sample", sortOrder: 0, altText: "Board sample", createdAt: AT,
    });
    await saveStore(database, store);
  });
  const reloaded = await loadStore(database);
  const item = privateCatalogItem(reloaded, reloaded.catalogItems.find((candidate) => candidate.id === "sci_photo"));
  assert.equal(item.id, "sci_photo");
  assert.equal(item.photos.length, 1);
  assert.equal(item.photos[0].fileId, "file_sample");
  assert.equal(item.photos[0].sortOrder, 0);
  assert.equal(item.photos[0].altText, "Board sample");
  await database.transaction(async () => {
    const store = await loadStore(database);
    const result = await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/sci_photo", body: { expectedVersion: 1, basePriceMinor: 9000 } });
    assert.equal(result.body.item.reviewStatus, "pending");
    await reviewCall(store, "/me/product-type-requests", { categoryCode: "marketing_collateral", name: "Custom inserts", description: "Printed inserts" }, store.users[0]);
    await saveStore(database, store);
  });
  const revised = await loadStore(database);
  const draft = revised.catalogItems.find(row => row.id === "sci_photo");
  assert.equal(draft.reviewStatus, "pending");
  assert.equal(draft.basePriceMinor, 9000);
  assert.equal(draft.approvedSnapshot.item.basePriceMinor, 1000);
  assert.equal(revised.productTypeRequests[0].status, "pending");
  assert.equal(revised.productTypeRequests[0].supplierId, "user_supplier");
  const ownList = await revised.listOwnCatalogItems({ supplierId: "user_supplier", sort: "board", limit: 20 });
  assert.equal(ownList.items[0].reviewStatus, "pending");
  await database.close();
});

test("creating from a GRIDGO starter persists its file types", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await resetDatabase(database, `TRUNCATE
    administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
    issues, claims, credit_ledger, credit_accounts, file_references, files,
    payout_milestones, order_payments, order_line_item_options, order_line_items, orders,
    supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media,
    supplier_catalog_item_file_formats, supplier_catalog_options, supplier_catalog_option_groups,
    supplier_catalog_items, supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
    listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
    zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
    taxonomy_category_aliases, taxonomy_categories, catalog_products, users,
    platform_settings RESTART IDENTITY CASCADE`);
  await seedReferenceData(database);
  let itemId = "";
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({
      id: "user_supplier", clerkUserId: "clerk_supplier_starter", email: "starter@gridgo.test",
      name: "Supplier", role: "supplier", verificationStatus: "approved", createdAt: AT,
    });
    store.userRoleMemberships.push({ userId: "user_supplier", role: "supplier", createdAt: AT });
    store.supplierServices.push({
      id: "svc_starter", supplierId: "user_supplier", categoryCode: "marketing_collateral",
      state: "live", pricingBasis: "per_unit", referenceRateMinor: 1000, turnaroundHours: 24,
      version: 1, createdAt: AT, updatedAt: AT,
    });
    const response = await routeSupplierCatalog({
      req: { method: "POST", headers: {} },
      url: new URL("http://127.0.0.1/me/catalog-items"),
      store,
      user: store.users.find((candidate) => candidate.id === "user_supplier"),
      readBody: async () => ({
        supplierServiceId: "svc_starter",
        subcategoryCode: "flyers",
        name: "Test",
        starterId: "lst_flyers",
        active: false,
      }),
      id: (prefix) => `${prefix}_starter_save`,
      now: () => AT,
      audit: () => {},
    });
    assert.equal(response.status, 201);
    itemId = response.body.item.id;
    assert.ok(response.body.item.optionGroups.length >= 1);
    await saveStore(database, store);
  });
  const reloaded = await loadStore(database);
  const item = privateCatalogItem(reloaded, reloaded.catalogItems.find((candidate) => candidate.id === itemId));
  assert.equal(item.name, "Test");
  assert.equal(item.fileFormatMode, "override");
  assert.deepEqual(item.acceptedFormats.map((format) => format.code).sort(), ["jpeg", "pdf", "png"]);
  await database.close();
});

test("prep steps persist on private and public item projections", async () => {
  const store = fixture();
  const created = await routeSupplierCatalog({
    req: { method: "POST", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items/item/prep-steps"),
    store,
    user: store.users[0],
    readBody: async () => ({ expectedVersion: 3, title: "Flatten PNG", body: "Export art as a flattened PNG." }),
    id: (prefix) => `${prefix}_guide`,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.prepStep.title, "Flatten PNG");
  const got = await routeSupplierCatalog({
    req: { method: "GET", headers: {} },
    url: new URL("http://127.0.0.1/me/catalog-items/item"),
    store,
    user: store.users[0],
    readBody: async () => ({}),
    id: (prefix) => prefix,
    now: () => AT,
    audit: () => {},
  });
  assert.equal(got.body.item.id, "item");
  assert.equal(got.body.item.prepSteps[0].title, "Flatten PNG");
  const published = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(published.prepSteps[0].body, "Export art as a flattened PNG.");
});

function supplierProfileCall(store, { method, body = {}, headers = {}, audit = () => {} } = {}) {
  return routeSupplierCatalog({
    req: { method, headers },
    url: new URL("http://127.0.0.1/me/supplier-profile"),
    store,
    user: store.users[0],
    readBody: async () => body,
    id: (prefix) => prefix,
    now: () => AT,
    audit,
  });
}

test("a shop changes its own phone number and reads it back with its email", async () => {
  const store = fixture();
  const actions = [];
  const patched = await supplierProfileCall(store, {
    method: "PATCH",
    body: { expectedVersion: 1, phone: "0917 765 4321" },
    audit: (_store, entry) => actions.push(entry.action),
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.profile.phone, "+639177654321");
  assert.equal(patched.body.profile.email, "shop@gridgo.test");
  assert.equal(patched.body.profile.version, 2);
  assert.equal(patched.body.profile.updatedAt, AT);
  assert.deepEqual(actions, ["supplier_profile.update"]);
  assert.equal(store.users[0].phone, "+639177654321");

  const got = await supplierProfileCall(store, { method: "GET" });
  assert.equal(got.status, 200);
  assert.equal(got.body.profile.phone, "+639177654321");
  assert.equal(got.body.profile.email, "shop@gridgo.test");
  assert.equal(got.body.profile.shopName, "Print Shop");
  assert.equal(got.body.profile.version, 2);
});

test("a shop that never gave a number reads back an empty phone", async () => {
  const store = fixture();
  delete store.users[0].phone;
  const got = await supplierProfileCall(store, { method: "GET" });
  assert.equal(got.body.profile.phone, null);
  assert.equal(got.body.profile.email, "shop@gridgo.test");
});

test("a phone edit from a stale screen still loses to the current record", async () => {
  const store = fixture();
  await supplierProfileCall(store, { method: "PATCH", body: { expectedVersion: 1, phone: "09177654321" } });
  await assert.rejects(
    () => supplierProfileCall(store, { method: "PATCH", body: { expectedVersion: 1, phone: "09170001111" } }),
    (error) => error.status === 409 && error.code === "supplier_profile_stale",
  );
  assert.equal(store.users[0].phone, "+639177654321");
  assert.equal(store.supplierProfiles[0].version, 2);
});

test("saving shop name also writes the account supplierName Account already reads", async () => {
  const store = fixture();
  store.users[0].supplierName = "Lovis Printshop";
  const patched = await supplierProfileCall(store, {
    method: "PATCH",
    body: { expectedVersion: 1, shopName: "Lovis Print Shop" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.profile.shopName, "Lovis Print Shop");
  assert.equal(patched.body.profile.version, 2);
  assert.equal(store.supplierProfiles[0].shopName, "Lovis Print Shop");
  assert.equal(store.users[0].supplierName, "Lovis Print Shop");
});

test("saved shop name persists as users.supplierName", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await resetDatabase(database, `TRUNCATE
    administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
    issues, claims, credit_ledger, credit_accounts, file_references, files,
    payout_milestones, order_payments, order_line_item_options, order_line_items, orders,
    supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media,
    supplier_catalog_item_file_formats, supplier_catalog_options, supplier_catalog_option_groups,
    supplier_catalog_items, supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
    listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
    zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
    taxonomy_category_aliases, taxonomy_categories, catalog_products, users,
    platform_settings RESTART IDENTITY CASCADE`);
  await seedReferenceData(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({
      id: "user_lovis", clerkUserId: "clerk_lovis", email: "lovis@gridgo.test",
      name: "Lovis", role: "supplier", supplierName: "Lovis Printshop",
      verificationStatus: "pending", createdAt: AT,
    });
    store.userRoleMemberships.push({ userId: "user_lovis", role: "supplier", createdAt: AT });
    store.supplierProfiles.push({
      userId: "user_lovis", shopName: "Lovis Printshop", contactName: "Lovis",
      shop: { lat: 7.064, lng: 125.6085, label: "Davao Shop" }, pickupAvailable: false, version: 1, updatedAt: AT,
    });
    await saveStore(database, store);
  });
  await database.transaction(async () => {
    const store = await loadStore(database);
    const patched = await supplierProfileCall(store, {
      method: "PATCH",
      body: { expectedVersion: 1, shopName: "Lovis Print Shop" },
    });
    assert.equal(patched.status, 200);
    await saveStore(database, store);
  });
  const reloaded = await loadStore(database);
  assert.equal(reloaded.users.find((user) => user.id === "user_lovis").supplierName, "Lovis Print Shop");
  assert.equal(reloaded.supplierProfiles.find((profile) => profile.userId === "user_lovis").shopName, "Lovis Print Shop");
  await database.close();
});

test("email is refused because the GRIDGO sign-in owns it", async () => {
  const store = fixture();
  await assert.rejects(
    () => supplierProfileCall(store, {
      method: "PATCH",
      body: { expectedVersion: 1, email: "new@gridgo.test", contactName: "New Contact" },
    }),
    (error) => error.status === 400 && error.code === "email_not_editable",
  );
  assert.equal(store.users[0].email, "shop@gridgo.test");
  assert.equal(store.supplierProfiles[0].contactName, "Supplier");
  assert.equal(store.supplierProfiles[0].version, 1);
});

test("a mistyped phone saves nothing at all, not even the fields beside it", async () => {
  const store = fixture();
  await assert.rejects(
    () => supplierProfileCall(store, {
      method: "PATCH",
      body: { expectedVersion: 1, shopName: "Renamed Shop", phone: "0917" },
    }),
    (error) => error.status === 400 && error.code === "invalid_supplier_profile" && error.details.field === "phone",
  );
  assert.equal(store.supplierProfiles[0].shopName, "Print Shop");
  assert.equal(store.supplierProfiles[0].version, 1);
  assert.equal(store.supplierProfiles[0].updatedAt, undefined);
  assert.equal(store.users[0].phone, "+639171234567");
});

test("GET /listing-starters and public shop browse answer on the live API", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await resetDatabase(database, `TRUNCATE
    administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
    issues, claims, credit_ledger, credit_accounts, file_references, files,
    payout_milestones, order_payments, order_line_item_options, order_line_items, orders,
    supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media,
    supplier_catalog_item_file_formats, supplier_catalog_options, supplier_catalog_option_groups,
    supplier_catalog_items,
    supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
    listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
    zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
    taxonomy_category_aliases, taxonomy_categories, catalog_products, users,
    platform_settings RESTART IDENTITY CASCADE`);
  await seedReferenceData(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({
      id: "user_supplier", clerkUserId: "clerk_supplier", email: "supplier@gridgo.test",
      name: "Supplier", role: "supplier", verificationStatus: "approved", createdAt: AT,
    });
    store.userRoleMemberships.push({ userId: "user_supplier", role: "supplier", createdAt: AT });
    store.supplierProfiles.push({
      userId: "user_supplier", shopName: "Print Shop", contactName: "Supplier",
      shop: { lat: 7.064, lng: 125.6085, label: "Davao Shop" }, pickupAvailable: false, updatedAt: AT,
    });
    await saveStore(database, store);
  });

  const { api, child } = await startApi();
  t.after(() => child.kill("SIGTERM"));

  const shops = await request(api, "/catalog/shops");
  assert.equal(shops.status, 200);
  assert.deepEqual(shops.body.shops, []);

  const starters = await request(api, "/listing-starters?subcategoryCode=tarpaulins_outdoor_banners", {
    subject: "clerk_supplier",
  });
  assert.equal(starters.status, 200);
  assert.ok(starters.body.starters.some((starter) => starter.subcategoryCode === "tarpaulins_outdoor_banners"));
  assert.ok(starters.body.starters[0].groups.length > 0);

  const anonymousReadiness = await request(api, "/me/supplier-readiness");
  assert.equal(anonymousReadiness.status, 401);
  const readiness = await request(api, "/me/supplier-readiness", { subject: "clerk_supplier" });
  assert.equal(readiness.status, 200);
  assert.equal(readiness.body.operational.ready, false);
  assert.ok(readiness.body.operational.missing.some(step => step.code === "no_matchable_listing"));
  assert.deepEqual(readiness.body.operational.listings, []);
  assert.equal(readiness.body.requestEligibility.evaluated, false);
  const invalidReadiness = await request(api, "/me/supplier-readiness?units=0", { subject: "clerk_supplier" });
  assert.equal(invalidReadiness.status, 400);
  assert.equal(invalidReadiness.body.error, "invalid_readiness_request");

  await database.transaction(async () => {
    const store = await loadStore(database);
    const supplier = store.users[0];
    store.users.push({ ...supplier, id: "reviewer", clerkUserId: "clerk_reviewer", email: `reviewer-${supplier.email}`, role: "ops_admin", verificationStatus: null });
    store.userRoleMemberships.push({ userId: "reviewer", role: "ops_admin", createdAt: AT });
    store.approvalCases.push({ id: "supplier_review_case", userId: supplier.id, kind: "supplier", status: "approved", version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
    store.supplierServices.push({ id: "review_service", supplierId: supplier.id, categoryCode: "marketing_collateral", state: "live", pricingBasis: "per_unit", referenceRateMinor: 1000, turnaroundHours: 24, version: 1, createdAt: AT, updatedAt: AT });
    store.supplierServiceFileFormats.push({ supplierServiceId: "review_service", formatCode: "pdf" });
    await saveStore(database, store);
  });
  assert.equal((await request(api, "/ops/catalog-reviews")).status, 401);
  assert.equal((await request(api, "/ops/catalog-reviews", { subject: "clerk_supplier" })).status, 403);
  const created = await request(api, "/me/catalog-items", { method: "POST", subject: "clerk_supplier", body: {
    supplierServiceId: "review_service", starterId: starters.body.starters[0].id,
    name: "Banner", basePriceMinor: 1000, printerMaxWidthFeet: 5, reviewStatus: "approved",
  } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.item.reviewStatus, "pending");
  const listingId = created.body.item.id;
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.files.push({ fileId: "review_sample", ownerId: "user_supplier", purpose: "catalog_item_photo", originalFilename: "sample.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 12, state: "ready", objectKey: "sample.jpg", createdAt: AT });
    store.catalogItemPhotos.push({ catalogItemId: listingId, fileId: "review_sample", sortOrder: 0, createdAt: AT });
    await saveStore(database, store);
  });
  assert.equal((await request(api, `/catalog/items/${listingId}`)).status, 404);
  const decisionPath = `/ops/catalog-reviews/${listingId}/decision`;
  const denied = await request(api, decisionPath, { method: "POST", subject: "clerk_supplier", body: { expectedVersion: 1, status: "approved", photosUnbranded: true } });
  assert.equal(denied.status, 403);
  const sentBack = await request(api, decisionPath, { method: "POST", subject: "clerk_reviewer", body: { expectedVersion: 1, status: "needs_revision", reason: "Use a plain sample" } });
  assert.equal(sentBack.status, 200, JSON.stringify(sentBack.body));
  assert.equal(sentBack.body.item.reviewReason, "Use a plain sample");
  const submit = await request(api, `/me/catalog-items/${listingId}/submit`, { method: "POST", subject: "clerk_supplier", body: { expectedVersion: 2 } });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  const approved = await request(api, decisionPath, { method: "POST", subject: "clerk_reviewer", body: { expectedVersion: 3, status: "approved", photosUnbranded: true } });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal((await request(api, `/catalog/items/${listingId}`)).status, 200);
  const requestedType = await request(api, "/me/product-type-requests", { method: "POST", subject: "clerk_supplier", body: { categoryCode: "marketing_collateral", name: "Custom inserts", description: "Printed inserts" } });
  assert.equal(requestedType.status, 201, JSON.stringify(requestedType.body));
  const approvedType = await request(api, `/ops/product-type-requests/${requestedType.body.request.id}/decision`, { method: "POST", subject: "clerk_reviewer", body: { expectedVersion: 1, status: "approved", code: "custom_inserts" } });
  assert.equal(approvedType.status, 200, JSON.stringify(approvedType.body));
  const stored = await loadStore(database);
  assert.equal(stored.productTypeRequests[0].status, "approved");
  assert.ok(stored.auditLog.some(row => row.action === "catalog_item.review" && row.detail.photosUnbranded === true));
});

/** The fixture's groups are required; these tests are about price, not choices. */
function withoutRequiredChoices(store) {
  for (const group of store.catalogOptionGroups) group.required = false;
  return store;
}

/**
 * The pricing engine, reached the way an order actually reaches it.
 *
 * `pricing.js` has computed these shapes since it landed, but the catalogue had
 * nowhere to store them and the order line multiplied a unit price by a
 * quantity -- which is only correct for the two shapes the catalogue used to
 * have. These prove the wiring, not the arithmetic.
 */
test("an area listing is billed on measured size, with the shop's minimum applied", () => {
  const store = withoutRequiredChoices(fixture());
  const item = store.catalogItems.find((row) => row.id === "item");
  item.pricingUnit = "per_area";
  item.packageQty = null;
  item.measureUnit = "ft";
  item.basePriceMinor = 4_000; // PHP 40.00 a square foot
  item.minimumWidthMilli = 2_000;
  item.minimumHeightMilli = 4_000; // billed at no less than 2x4

  const ordinary = createOrderLineSnapshot(store, {
    orderId: "order", catalogItemId: "item", optionIds: [], quantity: 1,
    expectedVersion: 3, expectedServiceVersion: 1, acceptedFormatCode: "pdf",
    structuredSpec: {}, createdAt: AT,
    measurement: { width: 3_000, height: 4_000 }, // 3 x 4 ft
  }, (prefix) => `${prefix}_area`);
  assert.equal(ordinary.lineItem.lineSubtotalMinor, 48_000); // PHP 480.00

  const small = createOrderLineSnapshot(store, {
    orderId: "order", catalogItemId: "item", optionIds: [], quantity: 1,
    expectedVersion: 3, expectedServiceVersion: 1, acceptedFormatCode: "pdf",
    structuredSpec: {}, createdAt: AT,
    measurement: { width: 1_000, height: 4_000 }, // 1 x 4 ft, billed as 2 x 4
  }, (prefix) => `${prefix}_small`);
  assert.equal(small.lineItem.lineSubtotalMinor, 32_000); // PHP 320.00, not 160.00
});

test("a volume break replaces the rate, and a shop's minimum run is refused", () => {
  const store = withoutRequiredChoices(fixture());
  const item = store.catalogItems.find((row) => row.id === "item");
  item.pricingUnit = "per_unit";
  item.basePriceMinor = 10_000; // PHP 100.00 a piece
  item.minimumOrderQuantity = 20;
  store.catalogPriceTiers = [
    { id: "tier_bulk", catalogItemId: "item", minQuantity: 250, unitPriceMinor: 6_000 },
  ];

  const line = (quantity) => createOrderLineSnapshot(store, {
    orderId: "order", catalogItemId: "item", optionIds: [], quantity,
    expectedVersion: 3, expectedServiceVersion: 1, acceptedFormatCode: "pdf",
    structuredSpec: {}, createdAt: AT,
  }, (prefix) => `${prefix}_${quantity}`);

  assert.equal(line(100).lineItem.lineSubtotalMinor, 1_000_000); // PHP 10,000.00
  assert.equal(line(300).lineItem.lineSubtotalMinor, 1_800_000); // PHP 18,000.00, not 30,000

  assert.throws(
    () => line(5),
    (error) => error.code === "below_minimum_quantity",
  );
});

test("the public listing tells a client which questions this pricing needs", () => {
  const store = fixture();
  const item = store.catalogItems.find((row) => row.id === "item");
  item.pricingUnit = "per_area";
  item.packageQty = null;
  item.measureUnit = "ft";
  store.catalogSpeedTiers = [
    { id: "spd_5d", catalogItemId: "item", label: "5 days", turnaroundHours: 120, priceMinor: 25_000, surchargeMinor: null, sortOrder: 0 },
    { id: "spd_1d", catalogItemId: "item", label: "1 day", turnaroundHours: 24, priceMinor: 50_000, surchargeMinor: null, sortOrder: 1 },
  ];

  const listing = publicCatalogItem(store, item);
  assert.equal(listing.measurementKind, "area");
  assert.equal(listing.measureUnit, "ft");
  // Fastest first is the wrong order for a price ladder: a client reads the
  // cheapest and decides what speed is worth paying for.
  assert.deepEqual(listing.speedTiers.map((tier) => tier.turnaroundHours), [24, 120]);
  assert.equal(listing.speedTiers[0].priceMinor, 50_000);
});

test("bulk breaks and speeds are replaced as a set, and refuse a rule that cannot be read", () => {
  const store = withoutRequiredChoices(fixture());
  const item = store.catalogItems.find((row) => row.id === "item");
  const at = () => AT;

  replacePriceTiers(store, item, [
    { minQuantity: 250, unitPriceMinor: 6_000 },
    { minQuantity: 1, unitPriceMinor: 10_000 },
  ], at);
  assert.deepEqual(
    store.catalogPriceTiers.map((tier) => tier.minQuantity).sort((a, b) => a - b),
    [1, 250],
  );

  // Replacing, not appending: a shop that removes a break has removed it.
  replacePriceTiers(store, item, [{ minQuantity: 500, unitPriceMinor: 4_500 }], at);
  assert.deepEqual(store.catalogPriceTiers.map((tier) => tier.minQuantity), [500]);

  // Two rules starting at the same quantity is a coin toss, not a price.
  assert.throws(
    () => replacePriceTiers(store, item, [
      { minQuantity: 100, unitPriceMinor: 900 },
      { minQuantity: 100, unitPriceMinor: 800 },
    ], at),
    (error) => error.code === "invalid_catalog_item",
  );

  replaceSpeedTiers(store, item, [
    { label: "5 days", turnaroundHours: 120, priceMinor: 25_000 },
    { label: "2-3 hours", turnaroundHours: 3, priceMinor: 70_000 },
  ], at);
  assert.deepEqual(store.catalogSpeedTiers.map((tier) => tier.turnaroundHours).sort((a, b) => a - b), [3, 120]);

  // A speed either names its own price or adds a fee. Both, or neither, means
  // nothing, so it is refused rather than guessed at.
  for (const broken of [
    { label: "Bad", turnaroundHours: 12, priceMinor: 100, surchargeMinor: 100 },
    { label: "Bad", turnaroundHours: 12 },
  ]) {
    assert.throws(
      () => replaceSpeedTiers(store, item, [broken], at),
      (error) => error.code === "invalid_catalog_item",
    );
  }
});

test("a shop can price an extra as a multiple rather than a flat amount", async () => {
  // "Back-to-back, x2 the price" is how Lovis quotes it, and as a flat amount
  // it has to be re-entered by hand every time the base price moves -- which
  // in practice means it stops being right. The catalogue and the pricer have
  // been able to hold a multiplier for a while; a shop could not set one.
  const store = fixture();
  const group = store.catalogOptionGroups[0];
  const call = (method, path, body) => routeSupplierCatalog({
    req: { method, headers: {} },
    url: new URL(`http://127.0.0.1${path}`),
    store,
    user: { id: "supplier", role: "supplier", verificationStatus: "approved" },
    readBody: async () => body,
    id: (prefix) => `${prefix}_new`,
    now: () => AT,
    audit: () => {},
  });

  const created = await call("POST", `/me/catalog-option-groups/${group.id}/options`, {
    label: "Back-to-back",
    priceMultiplierBps: 20_000,
    expectedVersion: group.version,
    sortOrder: 9,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stored = store.catalogOptions.find((option) => option.label === "Back-to-back");
  assert.equal(stored.priceMultiplierBps, 20_000);
  assert.equal(stored.priceModifierMinor, 0);

  // An extra multiplies or it adds. Both at once is a contradiction, and
  // saying so is better than a constraint violation the shop cannot read.
  await assert.rejects(
    call("POST", `/me/catalog-option-groups/${group.id}/options`, {
      label: "Confused",
      priceMultiplierBps: 20_000,
      priceModifierMinor: 500,
      expectedVersion: store.catalogOptionGroups[0].version,
      sortOrder: 10,
    }),
    (error) => error.status === 400 && /multiplies the price or adds to it/.test(error.message),
  );

  // And a shop can take the multiplier off again, back to a flat amount.
  const cleared = await call(
    "PATCH",
    `/me/catalog-option-groups/${group.id}/options/${stored.id}`,
    { priceMultiplierBps: null, priceModifierMinor: 500, expectedVersion: store.catalogOptionGroups[0].version },
  );
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(store.catalogOptions.find((option) => option.id === stored.id).priceMultiplierBps, null);
});

function catalogCall(store, { method, path, body = {} }) {
  let sequence = store._capIds || 0;
  return routeSupplierCatalog({
    req: { method, headers: {} },
    url: new URL(`http://127.0.0.1${path}`),
    store,
    user: store.users[0],
    readBody: async () => body,
    id: (prefix) => {
      sequence += 1;
      store._capIds = sequence;
      return `${prefix}_cap_${sequence}`;
    },
    now: () => AT,
    audit: () => {},
  });
}

test("a tarpaulin listing is not complete or public without printerMaxWidthFeet", () => {
  const store = fixture();
  store.catalogItems[0].printerMaxWidthFeet = null;
  assert.ok(catalogItemBlockers(store, store.catalogItems[0]).includes("printer_max_width_feet"));
  assert.equal(publicCatalogItem(store, store.catalogItems[0]), null);

  store.catalogItems[0].printerMaxWidthFeet = 5;
  assert.equal(catalogItemBlockers(store, store.catalogItems[0]).join(","), "");
  const published = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(published.printerMaxWidthFeet, 5);
  assert.equal(privateCatalogItem(store, store.catalogItems[0]).printerMaxWidthFeet, 5);
});

test("printerMaxWidthFeet is required on tarpaulin create and forbidden on every other family", async () => {
  const store = fixture();
  store.catalogItems = [];

  await assert.rejects(
    () => catalogCall(store, {
      method: "POST",
      path: "/me/catalog-items",
      body: {
        supplierServiceId: "service",
        name: "Shop tarp",
        basePriceMinor: 4000,
        subcategoryCode: "tarpaulins_outdoor_banners",
        pricingUnit: "per_unit",
        turnaroundMode: "inherit",
      },
    }),
    (error) => error.status === 400 && error.code === "printer_cap_required" && error.details.field === "printerMaxWidthFeet",
  );

  for (const value of [null, 0, 21, 5.5, "5", 1.2]) {
    await assert.rejects(
      () => catalogCall(store, {
        method: "POST",
        path: "/me/catalog-items",
        body: {
          supplierServiceId: "service",
          name: "Shop tarp",
          basePriceMinor: 4000,
          subcategoryCode: "tarpaulins_outdoor_banners",
          pricingUnit: "per_unit",
          turnaroundMode: "inherit",
          printerMaxWidthFeet: value,
        },
      }),
      (error) => error.status === 400 && error.code === "printer_cap_required" && error.details.field === "printerMaxWidthFeet",
    );
  }

  const created = await catalogCall(store, {
    method: "POST",
    path: "/me/catalog-items",
    body: {
      supplierServiceId: "service",
      name: "Shop tarp",
      basePriceMinor: 4000,
      subcategoryCode: "tarpaulins_outdoor_banners",
      pricingUnit: "per_unit",
      turnaroundMode: "inherit",
      printerMaxWidthFeet: 5,
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.item.printerMaxWidthFeet, 5);

  await assert.rejects(
    () => catalogCall(store, {
      method: "POST",
      path: "/me/catalog-items",
      body: {
        supplierServiceId: "service",
        name: "Flyers",
        basePriceMinor: 1200,
        subcategoryCode: "flyers",
        pricingUnit: "per_unit",
        turnaroundMode: "inherit",
        printerMaxWidthFeet: 5,
      },
    }),
    (error) => error.status === 400 && error.code === "printer_cap_not_applicable" && error.details.field === "printerMaxWidthFeet",
  );

  const flyer = await catalogCall(store, {
    method: "POST",
    path: "/me/catalog-items",
    body: {
      supplierServiceId: "service",
      name: "Flyers",
      basePriceMinor: 1200,
      subcategoryCode: "flyers",
      pricingUnit: "per_unit",
      turnaroundMode: "inherit",
    },
  });
  assert.equal(flyer.status, 201);
  assert.equal(flyer.body.item.printerMaxWidthFeet, null);

  await assert.rejects(
    () => catalogCall(store, {
      method: "PATCH",
      path: `/me/catalog-items/${flyer.body.item.id}`,
      body: { expectedVersion: flyer.body.item.version, printerMaxWidthFeet: 7 },
    }),
    (error) => error.status === 400 && error.code === "printer_cap_not_applicable",
  );
});

test("a shop can revise samples while the approved photo stays retained", async () => {
  const store = fixture();
  store.files.push({
    fileId: "photo_two", ownerId: "supplier", purpose: "catalog_item_photo",
    detectedContentType: "image/jpeg", size: 10, state: "ready",
    objectKey: "catalog/photo-two.jpg", createdAt: AT,
    references: [{ type: "supplier_catalog_item", id: "item", field: "photos" }],
  });
  store.files[0].references = [{ type: "supplier_catalog_item", id: "item", field: "photos" }];
  store.catalogItemPhotos.push({ catalogItemId: "item", fileId: "photo_two", sortOrder: 1, createdAt: AT });

  const dropped = await catalogCall(store, {
    method: "POST",
    path: "/me/catalog-items/item/photos/reorder",
    body: { expectedVersion: 3, fileIds: ["photo_two"] },
  });
  assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
  assert.deepEqual(dropped.body.item.photos.map((photo) => photo.fileId), ["photo_two"]);
  assert.equal(store.catalogItemPhotos.some((photo) => photo.fileId === "photo"), false);
  assert.equal(
    (store.files[0].references || []).some((reference) => reference.type === "supplier_catalog_item"),
    true,
  );
});

test("overriding ready-in time can state the soonest and latest hours", async () => {
  const store = fixture();
  const saved = await catalogCall(store, {
    method: "PATCH",
    path: "/me/catalog-items/item",
    body: {
      expectedVersion: 3,
      turnaroundMode: "override",
      turnaroundHours: 72,
      minimumTurnaroundHours: 24,
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.item.turnaroundHours, 72);
  assert.equal(saved.body.item.minimumTurnaroundHours, 24);

  await assert.rejects(
    () => catalogCall(store, {
      method: "PATCH",
      path: "/me/catalog-items/item",
      body: {
        expectedVersion: saved.body.item.version,
        turnaroundMode: "override",
        turnaroundHours: 24,
        minimumTurnaroundHours: 72,
      },
    }),
    (error) => error.status === 400 && error.code === "invalid_catalog_item",
  );
});

async function readinessResponse(store, query = "") {
  const result = await routeSupplierCatalog({
    req: { method: "GET" }, url: new URL(`http://localhost/me/supplier-readiness${query}`),
    store, user: store.users[0], now: () => AT,
  });
  assert.equal(result.status, 200);
  return result.body;
}

// CB608D07: setup-only requirements must not make an eligible listing look blocked.
test("operational readiness accepts listing format overrides without a shop image or service defaults", async () => {
  const store = fixture({ fileFormatMode: "override" });
  store.supplierServiceFileFormats = [];
  store.supplierShopMedia = [];
  const result = await readinessResponse(store);
  assert.equal(result.readyForApproval, false);
  assert.deepEqual(result.missing, ["review_ready_service_line", "shop_identity_image"]);
  assert.deepEqual(result.publishableServiceIds, []);
  assert.equal(result.operational?.ready, true);
  assert.deepEqual(result.operational.missing, []);
  assert.equal(result.operational.listings[0].ready, true);
  assert.equal(result.profileCompletion.complete, false);
  assert.ok(result.profileCompletion.services[0].missing.some(step => step.code === "service_default_formats"));
  assert.ok(result.profileCompletion.missing.some(step => step.code === "shop_identity_image"));
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).id, "item");
  assert.equal(matchShop(store, { subcategoryCode: "tarpaulins_outdoor_banners", ranking: MATCH_FACTORS, now: AT }).listings[0].id, "item");
});

test("operational readiness reports every listing blocker including a suspended parent and printer width", async () => {
  const store = fixture();
  store.supplierServices[0].state = "suspended";
  store.catalogItems[0].printerMaxWidthFeet = null;
  store.catalogItemPhotos = [];
  store.catalogOptions = [];
  const result = await readinessResponse(store);
  assert.equal(result.operational?.ready, false);
  const missing = result.operational.listings[0].missing;
  assert.deepEqual(missing.map(step => step.code), [
    "printer_max_width_feet", "photo", "option_group", "option_group", "service_not_live",
  ]);
  assert.deepEqual(missing.filter(step => step.code === "option_group").map(step => step.optionGroupId), ["size", "grommets"]);
  for (const step of missing) {
    assert.equal(typeof step.message, "string");
    assert.ok(step.message.length > 10);
    assert.equal(typeof step.action, "string");
  }
  assert.equal(publicCatalogItem(store, store.catalogItems[0]), null);
});

test("operational readiness explains shop gates without changing legacy setup readiness", async () => {
  for (const [code, change] of [
    ["account_inactive", s => { s.users[0].accountStatus = "suspended"; }],
    ["shop_closed", s => { s.supplierProfiles[0].isClosed = true; }],
    ["shop_location", s => { s.supplierProfiles[0].shop = null; }],
    ["supplier_profile", s => { s.supplierProfiles = []; }],
    ["document_service", s => { s.approvalCases[0].status = "pending"; }],
  ]) {
    const store = fixture(); change(store);
    const result = await readinessResponse(store);
    assert.equal(result.operational?.ready, false, code);
    assert.ok(result.operational.missing.some(step => step.code === code), code);
    assert.ok(result.operational.listings[0].missing.some(step => step.code === code), code);
    assert.throws(() => matchShop(store, { subcategoryCode: "tarpaulins_outdoor_banners", ranking: MATCH_FACTORS, now: AT }), error => error.code === "match_not_found");
  }
});

test("one eligible listing makes the shop operational even when other listings need work", async () => {
  const store = fixture();
  store.catalogItems.push({ ...store.catalogItems[0], id: "draft", active: false });
  const result = await readinessResponse(store);
  assert.equal(result.operational?.ready, true);
  assert.deepEqual(result.operational.missing, []);
  assert.equal(result.operational.listings[1].ready, false);
  assert.ok(result.operational.listings[1].missing.some(step => step.code === "item_inactive"));
});

test("request deadline and printer capacity failures stay separate from operational readiness", async () => {
  const store = fixture();
  store.supplierServices[0].capacityDaily = 1;
  const plain = await readinessResponse(store);
  assert.equal(plain.requestEligibility?.evaluated, false);
  const result = await readinessResponse(store, "?deadline=2026-08-17T01:00:00Z&units=100&widthFeet=6");
  assert.equal(result.operational.ready, true);
  assert.equal(result.requestEligibility.evaluated, true);
  const request = result.requestEligibility.listings[0];
  assert.equal(request.eligible, false);
  assert.deepEqual(request.missing.map(step => step.code), ["printer_capacity_exceeded", "deadline_not_met"]);
  assert.equal(request.projection.limitedBy, "capacity");
  assert.ok(request.projection.capacityDays > 0);
  assert.ok(Date.parse(request.projection.readyBy) > Date.parse("2026-08-17T01:00:00Z"));
  assert.equal(Object.hasOwn(request.projection, "promiseBy"), false);
});

test("readiness validates optional request inputs and remains supplier scoped", async () => {
  for (const query of ["?units=0", "?units=1.5", "?units=", "?widthFeet=-1", "?deadline=bad"]) {
    await assert.rejects(readinessResponse(fixture(), query), error => error.status === 400);
  }
  await assert.rejects(readinessResponse({ ...fixture(), users: [{ id: "client", role: "client" }] }), error => error.status === 403);
});

test("request diagnostics agree with matching for a later deadline and a narrower printer width", async () => {
  const store = fixture();
  const input = { subcategoryCode: "tarpaulins_outdoor_banners", ranking: MATCH_FACTORS, now: AT };
  for (const [query, request, eligible, code] of [
    ["?widthFeet=6", { widthFeet: 6 }, false, "match_not_found"],
    ["?deadline=2026-08-17T01:00:00Z", { deadline: "2026-08-17T01:00:00Z" }, false, "deadline_not_met"],
    ["?deadline=2026-09-17T01:00:00Z&widthFeet=5", { deadline: "2026-09-17T01:00:00Z", widthFeet: 5 }, true],
  ]) {
    const result = await readinessResponse(store, query);
    assert.equal(result.operational.ready, true);
    assert.equal(result.requestEligibility.listings[0].eligible, eligible);
    if (eligible) assert.equal(matchShop(store, { ...input, ...request }).listings[0].id, "item");
    else assert.throws(() => matchShop(store, { ...input, ...request }), error => error.code === code);
  }
});

test("schedule closures are request failures and never expose the client promise to the shop", async () => {
  const store = fixture();
  store.supplierProfiles[0].schedule = {
    utcOffsetMinutes: 480, week: [{ weekday: 1, opensMinute: 480, closesMinute: 1080 }],
    closures: [{ startDay: "2026-01-01", endDay: "2028-01-01" }],
  };
  const result = await readinessResponse(store, "?units=1");
  assert.equal(result.operational.ready, true);
  assert.equal(result.requestEligibility.listings[0].eligible, false);
  assert.deepEqual(result.requestEligibility.listings[0].missing.map(step => step.code), ["shop_never_open"]);
  assert.throws(() => matchShop(store, { subcategoryCode: "tarpaulins_outdoor_banners", ranking: MATCH_FACTORS, now: AT }), error => error.code === "shop_never_open");
});

test("setup lists incomplete fields separately and readiness never includes another shop's listings", async () => {
  const store = fixture();
  Object.assign(store.supplierProfiles[0], { shopName: "", contactName: "", shop: null });
  store.catalogItems[0].active = false;
  store.catalogItems.push({ ...store.catalogItems[0], id: "other_item", supplierId: "other" });
  const result = await readinessResponse(store, "?units=1");
  assert.deepEqual(result.profileCompletion.missing.map(step => step.code), [
    "supplier_profile", "complete_catalog_item", "shop_name", "contact_name", "shop_location",
  ]);
  assert.deepEqual(result.operational.listings.map(row => row.catalogItemId), ["item"]);
  assert.deepEqual(result.requestEligibility.listings, [{ catalogItemId: "item", evaluated: false, eligible: null, missing: [] }]);
});

test("client catalogue amounts include signed options, volume, speed and rush display prices", () => {
  const store = fixture();
  store.settings = { serviceFeeRateBps: 1000 };
  store.catalogOptions[0].priceModifierMinor = -155;
  store.catalogPriceTiers = [{ catalogItemId: "item", minQuantity: 10, unitPriceMinor: 55 }];
  store.catalogSpeedTiers = [{ id: "speed", catalogItemId: "item", turnaroundHours: 12, surchargeMinor: 105 }];
  Object.assign(store.supplierServices[0], { rushEnabled: true, rushPriceMinor: 105, rushTurnaroundHours: 12 });
  const item = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(item.clientBasePriceMinor, 110);
  assert.equal(item.optionGroups[0].options[0].clientPriceModifierMinor, -171);
  assert.equal(item.priceTiers[0].clientUnitPriceMinor, 61);
  assert.equal(item.speedTiers[0].clientPriceMinor, null);
  assert.equal(item.speedTiers[0].clientSurchargeMinor, 116);
  assert.equal(item.rush.clientPriceMinor, 116);
  assert.equal(item.basePriceMinor, 100, "phase one preserves legacy amounts");
  assert.equal(item.optionGroups[0].options[0].priceModifierMinor, -155);
});

test("staff catalogue membership and own preview cannot be selected by caller identifiers", async () => {
  const store = fixture();
  const { resolveAuthorizationContext } = await import("../src/authorization-context.js");
  const call = (pathname, user) => routeSupplierCatalog({
    req: { method: "GET" }, url: new URL(`http://gridgo.test${pathname}`), store, user,
  });
  const admin = { id: "admin", role: "client" };
  store.userRoleMemberships.push({ userId: admin.id, role: "super_admin" });
  resolveAuthorizationContext(store, admin);
  const privileged = await call("/ops/catalog/shops/supplier", admin);
  assert.equal(privileged.body.shop.shopName, store.supplierProfiles[0].shopName);
  assert.deepEqual(privileged.body.shop.shop, store.supplierProfiles[0].shop);
  assert.equal(privileged.body.shop.services[0].items[0].basePriceMinor, 100);
  const forged = { id: "stranger", role: "super_admin" };
  resolveAuthorizationContext(store, forged);
  await assert.rejects(() => call("/ops/catalog/shops/supplier", forged), (error) => error.status === 403);
  const own = await call("/me/catalog-preview?supplierId=stranger", store.users[0]);
  assert.equal(own.body.shop.supplierId, "supplier");
  assert.equal((await call("/ops/catalog/items/absent", admin)).status, 404);
});

test("listing review: new listings are pending and cannot match before approval", async () => {
  const store = fixture();
  const result = await catalogCall(store, { method: "POST", path: "/me/catalog-items", body: {
    supplierServiceId: "service", subcategoryCode: "tarpaulins_outdoor_banners", starterId: "lst_tarpaulins_outdoor_banners",
    name: "Banner", basePriceMinor: 500, printerMaxWidthFeet: 5,
  } });
  assert.equal(result.body.item.reviewStatus, "pending");
  const item = store.catalogItems.find(row => row.id === result.body.item.id);
  store.catalogItemPhotos.push({ catalogItemId: item.id, fileId: "photo", sortOrder: 0 });
  assert.equal(publicCatalogItem(store, item), null);
});

test("listing review: price revisions preserve approved matching and text edits apply immediately", async () => {
  const store = fixture();
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 3, basePriceMinor: 500 } });
  assert.equal(privateCatalogItem(store, store.catalogItems[0]).reviewStatus, "pending");
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).basePriceMinor, 100);
  assert.equal(selectedCatalogPrice(store, store.catalogItems[0], ["a4"]).effectiveUnitPriceMinor, 125);
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 4, description: "Updated text" } });
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).description, "Updated text");
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).basePriceMinor, 100);
});

async function reviewCall(store, path, body, user = { id: "ops", role: "ops_admin" }, method = "POST") {
  return routeSupplierCatalog({ req: { method, headers: {} }, url: new URL(`http://localhost${path}`), store, user,
    readBody: async () => body, id: prefix => `${prefix}_${crypto.randomUUID()}`, now: () => AT, audit: () => {} });
}

test("listing review: staff decisions require specs, photo attestation, version and a send-back reason", async () => {
  const store = fixture();
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 3, basePriceMinor: 500 } });
  const path = "/ops/catalog-reviews/item/decision";
  await assert.rejects(reviewCall(store, path, { expectedVersion: 4, status: "approved" }), e => e.code === "photo_review_required");
  await assert.rejects(reviewCall(store, path, { expectedVersion: 4, status: "needs_revision" }), e => e.code === "reason_required");
  await assert.rejects(reviewCall(store, path, { expectedVersion: 4, status: "approved", photosUnbranded: true }, store.users[0]), e => e.status === 403);
  const rejected = await reviewCall(store, path, { expectedVersion: 4, status: "needs_revision", reason: "Replace branded sample" });
  assert.equal(rejected.body.item.reviewReason, "Replace branded sample");
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).basePriceMinor, 100);
  await catalogCall(store, { method: "POST", path: "/me/catalog-items/item/submit", body: { expectedVersion: 5 } });
  const approved = await reviewCall(store, path, { expectedVersion: 6, status: "approved", photosUnbranded: true });
  assert.equal(approved.body.item.reviewStatus, "approved");
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).basePriceMinor, 500);
  assert.ok(store.notifications.some(row => row.userId === "supplier"));
});

test("listing review: submission rejects missing spec variants and approval never restores a hidden listing", async () => {
  const store = fixture();
  store.catalogOptionGroups = []; store.catalogOptions = [];
  await assert.rejects(catalogCall(store, { method: "POST", path: "/me/catalog-items/item/submit", body: { expectedVersion: 3 } }), e => e.code === "listing_incomplete");
  const complete = fixture();
  await catalogCall(complete, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 3, basePriceMinor: 500, active: false } });
  await reviewCall(complete, "/ops/catalog-reviews/item/decision", { expectedVersion: 4, status: "approved", photosUnbranded: true });
  assert.equal(publicCatalogItem(complete, complete.catalogItems[0]), null);
  complete.catalogItems[0].active = true;
  complete.catalogItems[0].suspendedAt = AT;
  assert.equal(publicCatalogItem(complete, complete.catalogItems[0]), null, "take-down still blocks approved listings");
});

test("listing review: product type requests are private and only staff approval adds a picker type", async () => {
  const store = fixture();
  const supplier = store.users[0];
  const payload = { categoryCode: "marketing_collateral", name: "Custom inserts", description: "Printed packaging inserts" };
  const result = await reviewCall(store, "/me/product-type-requests", payload, supplier);
  const request = result.body.request;
  assert.equal(request.status, "pending");
  assert.equal(store.taxonomy.subcategories.some(row => row.name === payload.name), false);
  const other = await reviewCall(store, "/me/product-type-requests", {}, { id: "other", role: "supplier" }, "GET");
  assert.deepEqual(other.body.requests, []);
  await assert.rejects(reviewCall(store, `/ops/product-type-requests/${request.id}/decision`, { expectedVersion: 1, status: "approved", code: "custom_inserts" }, supplier), e => e.status === 403);
  const approved = await reviewCall(store, `/ops/product-type-requests/${request.id}/decision`, { expectedVersion: 1, status: "approved", code: "custom_inserts" });
  assert.equal(approved.body.request.productTypeCode, "custom_inserts");
  const picker = await reviewCall(store, "/me/product-types?q=inserts", {}, supplier, "GET");
  assert.deepEqual(picker.body.productTypes.map(row => row.code), ["custom_inserts"]);
  assert.equal(store.supplierServices.length, 1, "approving a type never creates shop capability");
  await assert.rejects(reviewCall(store, `/ops/product-type-requests/${request.id}/decision`, { expectedVersion: 1, status: "approved", code: "custom_inserts" }), e => e.code === "product_type_request_stale");
});

test("listing review: photo replacement retains approved media and pending photos stay private", async () => {
  const { attachCatalogItemPhoto, authorizeFileRead } = await import("../src/attachments.js");
  const { publicCatalogMediaFile } = await import("../src/supplier-catalog.js");
  const store = fixture();
  const item = store.catalogItems[0];
  const file = { ...store.files[0], fileId: "revision_photo", objectKey: "revision.jpg", references: [] };
  store.files.push(file);
  attachCatalogItemPhoto(store, file, { type: "supplier_catalog_item", record: item, sortOrder: 0 }, { at: AT });
  assert.equal(item.reviewStatus, "pending");
  assert.equal(publicCatalogItem(store, item).photos[0].fileId, "photo");
  assert.equal(publicCatalogMediaFile(store, "revision_photo"), null);
  assert.throws(() => authorizeFileRead({ id: "client", role: "client" }, store, file), error => error.status === 403);
  assert.equal(publicCatalogMediaFile(store, "photo").fileId, "photo");
  assert.ok(store.files[0].references.some(ref => ref.id === item.id));
  await reviewCall(store, "/ops/catalog-reviews/item/decision", { expectedVersion: 4, status: "approved", photosUnbranded: true });
  assert.equal(publicCatalogMediaFile(store, "photo"), null);
  assert.equal(publicCatalogMediaFile(store, "revision_photo").fileId, "revision_photo");
  assert.equal(store.files[0].references.length, 0);
});

test("listing review: changing product type and deleting variants preserves the approved match and checkout snapshot", async () => {
  const store = fixture();
  await catalogCall(store, { method: "DELETE", path: "/me/catalog-items/item/option-groups/size", body: { expectedVersion: 1 } });
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 4, subcategoryCode: "flyers" } });
  const match = matchShop(store, { subcategoryCode: "tarpaulins_outdoor_banners", ranking: MATCH_FACTORS, now: AT });
  assert.equal(match.listings[0].subcategoryCode, "tarpaulins_outdoor_banners");
  assert.throws(() => matchShop(store, { subcategoryCode: "flyers", ranking: MATCH_FACTORS, now: AT }), e => e.code === "match_not_found");
  const snapshot = createOrderLineSnapshot(store, { orderId: "order", catalogItemId: "item", optionIds: ["a4"], quantity: 1, expectedVersion: 3, expectedServiceVersion: 1 }, prefix => `${prefix}_review`);
  assert.equal(snapshot.lineItem.effectiveUnitPriceMinor, 125);
  assert.equal(snapshot.options[0].optionLabelSnapshot, "4x8");
  assert.equal(snapshot.options[0].sourceOptionId, null, "deleted source rows must not break checkout foreign keys");
  assert.equal(snapshot.options[0].sourceOptionGroupId, null);
});

test("listing review: pending matching is denied and review notices reach both staff memberships", async () => {
  const store = fixture();
  store.userRoleMemberships.push({ userId: "ops", role: "ops_admin" }, { userId: "super", role: "super_admin" });
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 3, basePriceMinor: 500 } });
  assert.deepEqual(new Set(store.notifications.map(row => row.userId)), new Set(["supplier", "ops", "super"]));
  store.catalogItems[0].approvedSnapshot = null;
  assert.throws(() => matchShop(store, { subcategoryCode: "tarpaulins_outdoor_banners", ranking: MATCH_FACTORS, now: AT }), e => e.code === "match_not_found");
  await assert.rejects(reviewCall(store, "/ops/catalog-reviews/item/decision", { expectedVersion: 3, status: "approved", photosUnbranded: true }), e => e.code === "catalog_item_stale");
  const queue = await reviewCall(store, "/ops/catalog-reviews", {}, { id: "ops", role: "ops_admin" }, "GET");
  assert.equal(queue.body.items.length, 1);
  assert.equal(queue.body.items[0].approvedSnapshot, undefined);
});

test("listing review: readiness reports new pending listings and uses approved revisions", async () => {
  const store = fixture();
  store.catalogItems[0].reviewStatus = "pending";
  const pending = await readinessResponse(store);
  assert.equal(pending.operational.ready, false);
  assert.ok(pending.operational.listings[0].missing.some(row => row.code === "listing_not_approved"));
  store.catalogItems[0].reviewStatus = "approved";
  await catalogCall(store, { method: "DELETE", path: "/me/catalog-items/item/option-groups/size", body: { expectedVersion: 1 } });
  const revision = await readinessResponse(store);
  assert.equal(revision.operational.ready, true);
});

test("listing review: text-only changes on approved listings never start review", async () => {
  const store = fixture();
  const edited = await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 3, name: "Updated banner", description: "Updated description" } });
  assert.equal(edited.body.item.reviewStatus, "approved");
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).name, "Updated banner");
});

test("listing review: take-down and restore stay independent of a pending revision", async () => {
  const store = fixture();
  const admin = { id: "admin", role: "super_admin" };
  await reviewCall(store, "/catalog-items/item/suspend", { reason: "Replace the sample" }, admin);
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 4, basePriceMinor: 500 } });
  assert.equal(publicCatalogItem(store, store.catalogItems[0]), null);
  await reviewCall(store, "/catalog-items/item/restore", {}, admin);
  assert.equal(publicCatalogItem(store, store.catalogItems[0]), null);
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 6, active: true } });
  assert.equal(publicCatalogItem(store, store.catalogItems[0])?.basePriceMinor, 100);
  await reviewCall(store, "/catalog-items/item/suspend", { reason: "Sample still needs replacement" }, admin);
  await reviewCall(store, "/ops/catalog-reviews/item/decision", { expectedVersion: 8, status: "approved", photosUnbranded: true });
  assert.equal(publicCatalogItem(store, store.catalogItems[0]), null);
  assert.equal(store.catalogItems[0].suspendReason, "Sample still needs replacement");
});

test('listing production days are canonical and old hour writes stay exact', async () => {
  const store = fixture();
  const response = await catalogCall(store, {
    method: 'PATCH', path: '/me/catalog-items/item',
    body: { expectedVersion: 3, turnaroundMode: 'override', turnaroundDays: 2, minimumTurnaroundDays: 1 },
  });
  assert.equal(response.body.item.turnaroundDays, 2);
  assert.equal(response.body.item.minimumTurnaroundDays, 1);
  assert.equal(response.body.item.turnaroundHours, 20);
  assert.equal(response.body.item.productionDayMinutes, 600);
  const old = await catalogCall(store, {
    method: 'PATCH', path: '/me/catalog-items/item',
    body: { expectedVersion: response.body.item.version, turnaroundHours: 48 },
  });
  assert.equal(old.body.item.turnaroundDays, null);
  assert.equal(old.body.item.turnaroundHours, 48);
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).turnaroundDays, null);
});


test('private listing search rows derive compatibility hours from canonical days for a half-hour shift', () => {
  const store = fixture();
  store.supplierProfiles[0].schedule = { utcOffsetMinutes: 480, week: [{ weekday: 1, opensMinute: 480, closesMinute: 990 }] };
  const row = { ...store.catalogItems[0], turnaroundMode: 'override', turnaroundDays: 1, turnaroundHours: 9 };
  assert.equal(privateCatalogItem(store, row).turnaroundHours, 8.5);
  assert.equal(privateCatalogItem(store, row).turnaroundDays, 1);
});

test('same-day listing writes and checkout snapshots retain exact minutes', async () => {
  const store = fixture();
  const edited = await catalogCall(store, { method: 'PATCH', path: '/me/catalog-items/item',
    body: { expectedVersion: 3, turnaroundMode: 'override', turnaroundMinutes: 75, minimumTurnaroundMinutes: 30 } });
  assert.equal(edited.body.item.turnaroundMinutes, 75);
  assert.equal(edited.body.item.turnaroundHours, 1.25);
  assert.equal(edited.body.item.turnaroundDays, null);
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).turnaroundMinutes, 75);
  const snapshot = createOrderLineSnapshot(store, { orderId: 'order', lineItemId: 'line', catalogItemId: 'item',
    quantity: 1, expectedVersion: edited.body.item.version, expectedServiceVersion: 1, optionIds: ['a4'], createdAt: AT });
  assert.equal(snapshot.lineItem.turnaroundMinutesSnapshot, 75);
});

test('same-day service defaults and rush speeds inherit exactly and clear all overrides', async () => {
  const store = fixture();
  const saved = await catalogCall(store, { method: 'PATCH', path: '/me/supplier-services/service',
    body: { expectedVersion: 1, turnaroundMinutes: 90, rushEnabled: true, rushTurnaroundMinutes: 30, rushPriceMinor: 1000 } });
  assert.equal(saved.body.service.standardTurnaroundMinutes, 90);
  assert.equal(saved.body.service.turnaroundHours, 1.5);
  const publicItem = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(publicItem.turnaroundMinutes, 90);
  assert.equal(publicItem.rush.turnaroundMinutes, 30);
  replaceSpeedTiers(store, store.catalogItems[0], [{ label: 'Quick', turnaroundMinutes: 45, priceMinor: 1000 }], () => AT);
  assert.equal(privateCatalogItem(store, store.catalogItems[0]).speedTiers[0].turnaroundHours, 0.75);
  const edited = await catalogCall(store, { method: 'PATCH', path: '/me/catalog-items/item',
    body: { expectedVersion: 3, turnaroundMode: 'override', turnaroundMinutes: 75 } });
  const inherited = await catalogCall(store, { method: 'PATCH', path: '/me/catalog-items/item',
    body: { expectedVersion: edited.body.item.version, turnaroundMode: 'inherit' } });
  assert.equal(inherited.body.item.turnaroundMinutes, null);
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).turnaroundMinutes, 90);
});

test('same-day starter is copied once into a listing without rounding', async () => {
  const store = fixture();
  Object.assign(store.listingStarters[0], { defaultTurnaroundDays: null, defaultTurnaroundMinutes: 75, defaultTurnaroundHours: 1.25 });
  assert.equal(listingStartersFor(store, 'tarpaulins_outdoor_banners')[0].defaultTurnaroundMinutes, 75);
  const result = await catalogCall(store, { method: 'POST', path: '/me/catalog-items', body: {
    supplierServiceId: 'service', starterId: store.listingStarters[0].id, name: 'Quick print', basePriceMinor: 1000, printerMaxWidthFeet: 5,
  } });
  assert.equal(result.body.item.turnaroundMinutes, 75);
  assert.equal(result.body.item.turnaroundHours, 1.25);
  store.listingStarters[0].defaultTurnaroundMinutes = 120;
  assert.equal(result.body.item.turnaroundMinutes, 75);
});

test('an exact standard service duration does not inherit the legacy default day count', () => {
  const store = fixture();
  Object.assign(store.supplierServices[0], { turnaroundDays: 5, turnaroundMinutes: 3000, turnaroundHours: 50,
    standardTurnaroundDays: null, standardTurnaroundMinutes: 60, standardTurnaroundHours: 1 });
  const item = publicCatalogItem(store, store.catalogItems[0]);
  assert.equal(item.turnaroundDays, null);
  assert.equal(item.turnaroundMinutes, 60);
  const snapshot = createOrderLineSnapshot(store, { orderId: 'order', catalogItemId: 'item', optionIds: ['a4'], quantity: 1,
    expectedVersion: 3, expectedServiceVersion: 1 });
  assert.equal(snapshot.lineItem.turnaroundDaysSnapshot, undefined);
  assert.equal(snapshot.lineItem.turnaroundMinutesSnapshot, 60);
});

test("Express: a shop switches it per listing with expectedVersion, at once and without review", async () => {
  const store = fixture();
  assert.equal(privateCatalogItem(store, store.catalogItems[0]).express, false);
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).express, false);
  const stale = await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 2, express: true } })
    .catch((error) => error);
  assert.equal(stale.code, "catalog_item_stale");
  const invalid = await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 3, express: "yes" } })
    .catch((error) => error);
  assert.equal(invalid.code, "invalid_catalog_item");
  assert.equal(invalid.details.field, "express");

  const switched = await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 3, express: true } });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.item.express, true);
  assert.equal(switched.body.item.version, 4);
  // Not what the client buys or pays: no review, and clients see it straight away.
  assert.equal(switched.body.item.reviewStatus, "approved");
  assert.equal(store.catalogItems[0].approvedSnapshot ?? null, null);
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).express, true);

  // A price edit opens a review; Express still applies to the approved version clients see.
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 4, basePriceMinor: 500 } });
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 5, express: false } });
  assert.equal(store.catalogItems[0].reviewStatus, "pending");
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).express, false);
  assert.equal(publicCatalogItem(store, store.catalogItems[0]).basePriceMinor, 100);
  // Omitting the field leaves the switch alone.
  await catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body: { expectedVersion: 6, description: "Same day" } });
  assert.equal(store.catalogItems[0].express, false);
});

test("Express: a new listing starts with it off unless the shop sends it", async () => {
  const store = fixture();
  const plain = await catalogCall(store, { method: "POST", path: "/me/catalog-items", body: {
    supplierServiceId: "service", subcategoryCode: "tarpaulins_outdoor_banners", name: "Banner", basePriceMinor: 500, printerMaxWidthFeet: 5,
  } });
  assert.equal(plain.body.item.express, false);
  const express = await catalogCall(store, { method: "POST", path: "/me/catalog-items", body: {
    supplierServiceId: "service", subcategoryCode: "tarpaulins_outdoor_banners", name: "Rush banner", basePriceMinor: 500, printerMaxWidthFeet: 5, express: true,
  } });
  assert.equal(express.body.item.express, true);
});

const requiresExpressLayout = {
  status: 400,
  code: "express_requires_print_layout",
  details: { field: "printLayouts", allowed: ["fit_to_paper", "actual_size_centered", "actual_size_original_position"] },
};

test("Express: creating a document listing enabled requires a print layout", async () => {
  const store = fixture({ subcategoryCode: "document_printing" });
  store.supplierServices[0].categoryCode = "document_publication";
  const create = (fields) => catalogCall(store, { method: "POST", path: "/me/catalog-items", body: {
    supplierServiceId: "service", subcategoryCode: "document_printing", name: "Documents", pricingUnit: "per_page",
    basePriceMinor: 500, express: true, ...fields,
  } });

  await assert.rejects(create({}), requiresExpressLayout);
  await assert.rejects(create({ printLayouts: [] }), requiresExpressLayout);
  assert.equal(store.catalogItems.length, 1);

  const created = await create({ printLayouts: ["fit_to_paper"] });
  assert.equal(created.status, 201);
  assert.equal(created.body.item.express, true);
  assert.deepEqual(created.body.item.printLayouts, ["fit_to_paper"]);
});

test("Express: document layout edits preserve the layout requirement and approved-view boundary", async () => {
  const store = fixture({ subcategoryCode: "document_printing" });
  store.supplierServices[0].categoryCode = "document_publication";
  const item = store.catalogItems[0];
  item.pricingUnit = "per_page";
  const patch = (body) => catalogCall(store, { method: "PATCH", path: "/me/catalog-items/item", body });
  const staffRead = () => reviewCall(store, "/ops/catalog-items/item", {}, undefined, "GET");

  await assert.rejects(patch({ expectedVersion: 3, express: true }), requiresExpressLayout);
  const configured = await patch({ expectedVersion: 3, express: true, printLayouts: ["fit_to_paper"] });
  assert.equal(configured.body.item.express, true);
  assert.equal(configured.body.item.reviewStatus, "pending");
  assert.equal(configured.body.item.expressUnavailableReason, "express_requires_print_layout");
  assert.equal(publicCatalogItem(store, item).express, false);
  assert.equal((await staffRead()).body.item.express, false);
  assert.equal((await reviewCall(store, "/ops/catalog-reviews", {}, undefined, "GET")).body.items[0].express, false);

  const approved = await reviewCall(store, "/ops/catalog-reviews/item/decision", {
    expectedVersion: 4, status: "approved", photosUnbranded: true,
  });
  assert.equal(approved.body.item.express, true);
  assert.equal(publicCatalogItem(store, item).express, true);

  await assert.rejects(patch({ expectedVersion: 5, printLayouts: [] }), requiresExpressLayout);
  assert.equal(item.version, 5);
  assert.deepEqual(item.printLayouts, ["fit_to_paper"]);
  const disabled = await patch({ expectedVersion: 5, express: false, printLayouts: [] });
  assert.equal(disabled.body.item.express, false);
  assert.deepEqual(disabled.body.item.printLayouts, []);
});

test('summary-only Browse counts complete listings without projecting per-item ratings', () => {
  const store = fixture();
  let ratingReads = 0;
  Object.defineProperty(store, 'shopReviews', { get() { ratingReads++; return []; } });
  assert.equal(publicSupplierShops(store).shops[0].itemCount, 1);
  assert.equal(ratingReads, 0);
  assert.ok(publicSupplierShops(store, { includeBoards: true }).shops[0].services[0].items.length);
  assert.ok(ratingReads > 0);
});
