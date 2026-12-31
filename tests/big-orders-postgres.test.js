import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { seedReferenceData } from "../src/seed.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, AT } from "./fixtures/reschedule.js";
import { apiForTest } from "./fixtures/reschedule-http.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAddProductsServices } from "../src/add-products.js";
import { defaultAcceptedFileFormats } from "../src/reference-data.js";

const DATABASE_URL = process.env.DATABASE_URL;
const CLEAN_DB = `TRUNCATE
  administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
  issues, claims, credit_ledger, credit_accounts, file_references, files,
  payout_milestones, order_payments, order_line_item_options, order_line_items, orders,
  supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media, supplier_catalog_item_file_formats,
  supplier_catalog_options, supplier_catalog_option_groups, supplier_catalog_items,
  supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
  listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
  zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
  taxonomy_category_aliases, taxonomy_categories, catalog_products, add_products_services, product_templates, users,
  platform_settings RESTART IDENTITY CASCADE`;

async function checkoutFlyers(api, { quantity, dropoff = { lat: 7.07, lng: 125.61, label: "Dropoff" } }) {
  const cart = await api("client", "POST", "/me/carts", { fulfillmentMode: "delivery", dropoff });
  assert.equal(cart.status, 201, JSON.stringify(cart.body));
  const cartId = cart.body.cart.id;
  const line = await api("client", "POST", `/me/carts/${cartId}/lines`, {
    catalogItemId: "item_supplier",
    quantity,
    optionIds: [],
    artworkFileId: "artwork_client",
    dropoff,
  });
  assert.equal(line.status, 201, JSON.stringify(line.body));
  const checkedOut = await api("client", "POST", `/me/carts/${cartId}/checkout`, {
    payment: { method: "qr_manual", reference: `QR-REF-${quantity}`, proofFileId: `proof_${quantity}` },
  });
  return checkedOut;
}

test("Big orders over HTTP + PostgreSQL: switch off, settings, limit edit, checkout flagging, queue actions, role privacy, and money invariance", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  await resetDatabase(db, CLEAN_DB);

  // Verify partial index from migration 1796610000000 is valid and ready
  const idx = await db.query(`
    SELECT i.indisvalid, i.indisready
    FROM pg_index i
    WHERE i.indexrelid = to_regclass('orders_big_order_idx')
  `);
  assert.equal(idx.rows.length, 1, "orders_big_order_idx exists");
  assert.deepEqual(idx.rows[0], { indisvalid: true, indisready: true });

  // Seed reference data and verify starting limits + Shirts + Jackets SOON
  await seedReferenceData(db);
  const seededStore = await db.transaction(() => loadStore(db));
  assert.deepEqual(seededStore.addProductsServices.find((x) => x.id === "ap_flyers").bigOrderLimit, { quantity: 1000, unit: "pcs" });
  assert.deepEqual(seededStore.addProductsServices.find((x) => x.id === "ap_shirts").bigOrderLimit, { quantity: 50, unit: "pcs" });
  assert.deepEqual(seededStore.addProductsServices.find((x) => x.id === "ap_document_printing").bigOrderLimit, { quantity: 1000, unit: "pages" });
  assert.deepEqual(seededStore.addProductsServices.find((x) => x.id === "ap_plans").bigOrderLimit, { quantity: 100, unit: "sheets" });
  assert.equal(seededStore.addProductsServices.find((x) => x.id === "ap_jackets").status, "soon");

  // Load fixture users/shop/listing alongside seeded taxonomy & Add products services
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.addProductsServices = defaultAddProductsServices().map((row) => ({ ...row, seededVersion: row.version }));
  s.orders = [];
  s.orderJobs = [];
  s.orderLineItems = [];
  // Ready artwork PDF and QR proof files for regular checkout
  s.files.push(
    {
      fileId: "artwork_client",
      ownerId: "client",
      purpose: "artwork",
      state: "ready",
      objectKey: "private/artwork_client.pdf",
      originalFilename: "flyer.pdf",
      declaredContentType: "application/pdf",
      detectedContentType: "application/pdf",
      size: 2048,
      artworkCheck: { status: "passed", checkedAt: AT },
      createdAt: AT,
    },
    ...[1500, 799, 900, 999, 1000].map((quantity) => ({
      fileId: `proof_${quantity}`,
      ownerId: "client",
      purpose: "payment_proof",
      state: "ready",
      objectKey: `private/proof_${quantity}.png`,
      originalFilename: "proof.png",
      declaredContentType: "image/png",
      detectedContentType: "image/png",
      size: 100,
      createdAt: AT,
    })),
  );
  // Test-operations user (review-data isolated)
  s.users.push({
    id: "test_ops",
    role: "ops_admin",
    email: "test_ops@example.invalid",
    name: "Test Ops",
    clerkUserId: "clerk_test_ops",
    reviewData: true,
    createdAt: AT,
  });
  s.userRoleMemberships.push({ userId: "test_ops", role: "ops_admin", status: "active", createdAt: AT });
  await db.transaction(() => saveStore(db, s));

  const api = await apiForTest(t);
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await resetDatabase(db, CLEAN_DB); } finally { await db.close(); } });

  // 1. Switch ships OFF; client and supplier settings keep identical keys
  const clientSettings = await api("client", "GET", "/settings");
  const shopSettings = await api("supplier", "GET", "/settings");
  assert.equal(clientSettings.status, 200);
  assert.deepEqual(clientSettings.body.settings.bigOrders, { enabled: false });
  assert.deepEqual(Object.keys(clientSettings.body.settings).sort(), Object.keys(shopSettings.body.settings).sort());

  // 2. While switch is OFF: client/queue routes return 404, and checkout above limit is NOT flagged
  assert.equal((await api("client", "GET", "/me/big-order-limits")).status, 404);
  assert.equal((await api("client", "POST", "/me/big-order-limits/check", { serviceId: "ap_flyers", quantity: 1500 })).status, 404);
  assert.equal((await api("ops", "GET", "/ops/big-orders")).status, 404);
  assert.equal((await api(null, "GET", "/ops/big-orders")).status, 401);

  const offOrderRes = await checkoutFlyers(api, { quantity: 1500 });
  assert.equal(offOrderRes.status, 201, JSON.stringify(offOrderRes.body));
  assert.equal("bigOrder" in offOrderRes.body.order, false, "switch off leaves checkout response untouched");
  const offOrderRead = await api("ops", "GET", `/orders/${offOrderRes.body.order.id}`);
  assert.equal(offOrderRead.status, 200);
  assert.equal("bigOrder" in offOrderRead.body.order, false, "switch off never marks order as bigOrder");

  // 3. Staff can read & edit limits BEFORE turning the switch on; Super Admin switch write is Super-Admin-only
  const opsLimitList = await api("ops", "GET", "/ops/big-order-limits");
  assert.equal(opsLimitList.status, 200);
  assert.equal(opsLimitList.body.enabled, false);
  const flyersLimit = opsLimitList.body.limits.find((l) => l.serviceId === "ap_flyers");
  assert.deepEqual(flyersLimit.bigOrderLimit, { quantity: 1000, unit: "pcs" });

  // Client & supplier & test_ops cannot edit limits
  assert.equal((await api("client", "PATCH", "/ops/big-order-limits/ap_flyers", { expectedVersion: 1, reason: "no", bigOrderLimit: { quantity: 500, unit: "pcs" } })).status, 403);
  assert.equal((await api("supplier", "PATCH", "/ops/big-order-limits/ap_flyers", { expectedVersion: 1, reason: "no", bigOrderLimit: { quantity: 500, unit: "pcs" } })).status, 403);
  assert.equal((await api("test_ops", "PATCH", "/ops/big-order-limits/ap_flyers", { expectedVersion: 1, reason: "no", bigOrderLimit: { quantity: 500, unit: "pcs" } })).status, 403);

  // Ops edits Flyers limit to 800 pcs (audited) and survives a subsequent seedReferenceData run
  const editedLimit = await api("ops", "PATCH", "/ops/big-order-limits/ap_flyers", {
    expectedVersion: flyersLimit.version,
    reason: "Lower Flyers limit for launch validation",
    bigOrderLimit: { quantity: 800, unit: "pcs" },
  });
  assert.equal(editedLimit.status, 200, JSON.stringify(editedLimit.body));
  assert.deepEqual(editedLimit.body.limit.bigOrderLimit, { quantity: 800, unit: "pcs" });
  await seedReferenceData(db);
  const afterSeed = await api("ops", "GET", "/ops/big-order-limits");
  assert.deepEqual(afterSeed.body.limits.find((l) => l.serviceId === "ap_flyers").bigOrderLimit, { quantity: 800, unit: "pcs" });

  // 4. Only Super Admin can toggle bigOrders.enabled
  let version = clientSettings.body.version;
  assert.equal((await api("ops", "PATCH", "/settings", { expectedVersion: version, reason: "ops attempt", bigOrders: { enabled: true } })).status, 403);
  assert.equal((await api("admin", "PATCH", "/settings", { expectedVersion: version, reason: "bad value", bigOrders: { enabled: "yes" } })).status, 400);
  const enabledRes = await api("admin", "PATCH", "/settings", { expectedVersion: version, reason: "Enable big orders", bigOrders: { enabled: true } });
  assert.equal(enabledRes.status, 200, JSON.stringify(enabledRes.body));
  assert.deepEqual(enabledRes.body.settings.bigOrders, { enabled: true });

  // 5. With switch ON: client limits & check work, below-limit order is NOT flagged, at-limit and above-limit are big orders
  const clientLimits = await api("client", "GET", "/me/big-order-limits");
  assert.equal(clientLimits.status, 200);
  assert.deepEqual(clientLimits.body.limits.find((l) => l.serviceId === "ap_flyers").bigOrderLimit, { quantity: 800, unit: "pcs" });

  const checkBelow = await api("client", "POST", "/me/big-order-limits/check", { serviceId: "ap_flyers", quantity: 799 });
  assert.equal(checkBelow.status, 200);
  assert.equal(checkBelow.body.isBigOrder, false);
  const checkAt = await api("client", "POST", "/me/big-order-limits/check", { serviceId: "ap_flyers", quantity: 800 });
  assert.equal(checkAt.status, 200);
  assert.equal(checkAt.body.isBigOrder, true);
  const checkOver = await api("client", "POST", "/me/big-order-limits/check", { serviceId: "ap_flyers", quantity: 801 });
  assert.equal(checkOver.status, 200);
  assert.equal(checkOver.body.isBigOrder, true);

  const normalOrder = await checkoutFlyers(api, { quantity: 799 });
  assert.equal(normalOrder.status, 201, JSON.stringify(normalOrder.body));
  assert.equal("bigOrder" in normalOrder.body.order, false, "order below the limit is not flagged");

  const bigOrderCheckout = await checkoutFlyers(api, { quantity: 900 });
  assert.equal(bigOrderCheckout.status, 201, JSON.stringify(bigOrderCheckout.body));
  const bigOrderId = bigOrderCheckout.body.order.id;
  assert.equal(bigOrderCheckout.body.order.bigOrder.isBigOrder, true);
  assert.equal(bigOrderCheckout.body.order.bigOrder.status, "pending_review");
  assert.equal(bigOrderCheckout.body.order.bigOrder.triggers[0].orderedQuantity, 900);
  assert.equal(bigOrderCheckout.body.order.bigOrder.triggers[0].limitQuantity, 800);

  // Snapshot money columns from PostgreSQL before any queue actions
  const readOrderMoney = async () => (await db.query(
    `SELECT state, supplier_subtotal_minor, service_fee_minor, delivery_fee_minor, total_minor, online_due_minor, direct_store_due_minor, supplier_platform_payout_minor, payout_hold
     FROM orders WHERE id = $1`,
    [bigOrderId],
  )).rows[0];
  const moneyBefore = await readOrderMoney();

  // 6. Admin queue list, detail, assign, notes, status — plus role checks
  assert.equal((await api("client", "GET", "/ops/big-orders")).status, 403);
  assert.equal((await api("supplier", "GET", "/ops/big-orders")).status, 403);
  assert.equal((await api("rider", "GET", "/ops/big-orders")).status, 403);

  const queue = await api("ops", "GET", "/ops/big-orders");
  assert.equal(queue.status, 200, JSON.stringify(queue.body));
  assert.equal(queue.body.items.length, 1);
  assert.equal(queue.body.items[0].orderId, bigOrderId);
  assert.equal(queue.body.counts.pending_review, 1);
  assert.equal(queue.body.counts.open, 1);

  // Test-operations sees 0 real big orders (review-data isolation)
  const testOpsQueue = await api("test_ops", "GET", "/ops/big-orders");
  assert.equal(testOpsQueue.status, 200);
  assert.equal(testOpsQueue.body.items.length, 0);

  const detail = await api("ops", "GET", `/ops/big-orders/${bigOrderId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.bigOrder.lines.length, 1);
  assert.equal(detail.body.bigOrder.client.id, "client");

  const claimed = await api("ops", "POST", `/ops/big-orders/${bigOrderId}/assign`, { expectedVersion: 1 });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.bigOrder.bigOrder.status, "in_review");
  assert.equal(claimed.body.bigOrder.bigOrder.assignedAdmin.id, "ops");

  const noted = await api("ops", "POST", `/ops/big-orders/${bigOrderId}/notes`, {
    expectedVersion: 2,
    note: "Checked press slots with partner shop.",
    shopNotes: "Use 2-day split run.",
  });
  assert.equal(noted.status, 200);
  assert.equal(noted.body.bigOrder.bigOrder.notes.length, 1);
  assert.equal(noted.body.bigOrder.bigOrder.shopNotes, "Use 2-day split run.");

  // Role privacy on GET /orders/:id: client/supplier never see internal admin notes or assignee
  const clientOrder = await api("client", "GET", `/orders/${bigOrderId}`);
  assert.equal(clientOrder.status, 200);
  assert.equal(clientOrder.body.order.bigOrder.isBigOrder, true);
  assert.equal(clientOrder.body.order.bigOrder.status, "in_review");
  assert.equal(clientOrder.body.order.bigOrder.notes, undefined);
  assert.equal(clientOrder.body.order.bigOrder.shopNotes, undefined);
  assert.equal(clientOrder.body.order.bigOrder.assignedAdminId, undefined);

  const opsOrder = await api("ops", "GET", `/orders/${bigOrderId}`);
  assert.equal(opsOrder.status, 200);
  assert.equal(opsOrder.body.order.bigOrder.notes.length, 1);
  assert.equal(opsOrder.body.order.bigOrder.assignedAdminId, "ops");

  // Status transitions persist cleanly
  const coord = await api("ops", "POST", `/ops/big-orders/${bigOrderId}/status`, { expectedVersion: 3, status: "coordinating" });
  assert.equal(coord.status, 200);
  const done = await api("admin", "POST", `/ops/big-orders/${bigOrderId}/status`, {
    expectedVersion: 4,
    status: "ready_for_standard_flow",
    reason: "Schedule confirmed; handed off to normal fulfillment.",
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.bigOrder.bigOrder.status, "ready_for_standard_flow");

  // Later limit edit does NOT rewrite the already-flagged order's snapshot
  const raised = await api("admin", "PATCH", "/ops/big-order-limits/ap_flyers", {
    expectedVersion: editedLimit.body.limit.version,
    reason: "Raise Flyers limit back to 2,000",
    bigOrderLimit: { quantity: 2000, unit: "pcs" },
  });
  assert.equal(raised.status, 200);
  const reread = await api("ops", "GET", `/ops/big-orders/${bigOrderId}`);
  assert.equal(reread.body.bigOrder.bigOrder.triggers[0].limitQuantity, 800, "existing order keeps its snapshotted limit");

  // Verify money columns were NEVER changed by any queue action
  assert.deepEqual(await readOrderMoney(), moneyBefore);

  // Verify audit log entries persisted in PostgreSQL
  const auditRows = await db.query(
    `SELECT action FROM audit_log WHERE action IN (
      'settings.big_orders_update',
      'add_products_service.big_order_limit_update',
      'order.big_order_flagged',
      'order.big_order_assign',
      'order.big_order_note',
      'order.big_order_status_update'
    ) ORDER BY action`,
  );
  assert.deepEqual(
    [...new Set(auditRows.rows.map((r) => r.action))].sort(),
    [
      "add_products_service.big_order_limit_update",
      "order.big_order_assign",
      "order.big_order_flagged",
      "order.big_order_note",
      "order.big_order_status_update",
      "settings.big_orders_update",
    ],
  );

  // The legacy switch is on and its threshold is now 2000. A client on an
  // older build still gets the trial decision at send without a preview header.
  const current = await api("admin", "GET", "/settings");
  const preview = await api("admin", "PATCH", "/settings", { expectedVersion: current.body.version,
    reason: "Exercise preview isolation", designPreview: { enabled: true } });
  assert.equal(preview.status, 200);
  await db.query("INSERT INTO design_preview_accounts(user_id, enabled) VALUES ('client',true)");
  const below = await checkoutFlyers(api, { quantity: 999 });
  assert.equal(below.status, 201, JSON.stringify(below.body));
  assert.equal(below.body.order.bigOrderDecision.isBigOrder, false);
  assert.equal(below.body.order.bigOrderDecision.products[0].limitQuantity, 1000);
  const blocked = await checkoutFlyers(api, { quantity: 1000 });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error, "big_order_request_required");
  assert.equal(blocked.body.triggers[0].orderedQuantity, 1000);
  assert.equal((await api("client", "GET", "/orders/" + bigOrderId)).body.order.bigOrderDecision, undefined);
  assert.deepEqual(await readOrderMoney(), moneyBefore);
});
