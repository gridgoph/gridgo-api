import test from "node:test";
import assert from "node:assert/strict";
import { fixture, actors, id, AT } from "./fixtures/reschedule.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAddProductsServices, validateAddProductsService } from "../src/add-products.js";
import { reviseAddProductsServices } from "../src/add-products-revision.js";
import { bigOrdersSettings, bigOrdersEnabled, validateBigOrdersSettings, publicBigOrderFor } from "../src/big-orders-settings.js";
import {
  BIG_ORDER_STATUSES,
  validateBigOrderLimit,
  resolveBigOrderService,
  effectiveLineQuantityForLimit,
  evaluateBigOrder,
  applyBigOrderAtCheckout,
  routeBigOrders,
} from "../src/big-orders.js";
import { defaultOperationalSettings, validateOperationalSettings, publicOrderFor } from "../src/operational-model.js";

function setup({ enabled = true } = {}) {
  const s = fixture();
  s.taxonomy = defaultTaxonomy();
  s.addProductsServices = defaultAddProductsServices().map((row) => ({ ...row, seededVersion: row.version }));
  s.settings.bigOrders = { enabled };
  return s;
}

function audit(store, entry) {
  store.auditLog.push({
    id: id("aud"),
    at: AT,
    actorId: entry.actor?.id || null,
    actorRole: entry.actor?.role || "system",
    action: entry.action,
    entityId: entry.entityId,
    entityType: entry.entityType,
    orderId: entry.orderId || null,
    reason: entry.reason ?? null,
    detail: entry.detail,
  });
}

const call = (store, actor, method, path, body = {}, at = AT) =>
  routeBigOrders({
    store,
    user: actor ? (actors[actor] || actor) : null,
    req: { method, headers: {} },
    url: new URL(path, "http://api.test"),
    readBody: async () => structuredClone(body),
    now: () => at,
    id,
    audit,
  });

async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    return { status: error.status, code: error.code, field: error.details?.field };
  }
  assert.fail("expected a refusal");
}

test("bigOrders release switch defaults off and validates strictly", () => {
  assert.deepEqual(bigOrdersSettings({}), { enabled: false });
  assert.equal(bigOrdersEnabled({}), false);
  assert.equal(bigOrdersEnabled({ bigOrders: { enabled: true } }), true);
  assert.deepEqual(defaultOperationalSettings().bigOrders, { enabled: false });
  assert.doesNotThrow(() => validateOperationalSettings(defaultOperationalSettings()));
  assert.doesNotThrow(() => validateBigOrdersSettings({ bigOrders: { enabled: true } }));
  for (const bad of [null, true, [], {}, { enabled: "yes" }, { enabled: true, extra: 1 }]) {
    assert.throws(
      () => validateBigOrdersSettings({ bigOrders: bad }),
      (e) => e.status === 400 && e.code === "invalid_big_orders_settings",
      JSON.stringify(bad),
    );
  }
});

test("starting per-product bigOrderLimit values and Shirts/Jackets catalog rows match api#562", () => {
  const s = setup();
  const byId = (serviceId) => s.addProductsServices.find((row) => row.id === serviceId);

  // Per-product starting values (gridgo-api#562 item 4)
  assert.deepEqual(byId("ap_flyers").bigOrderLimit, { quantity: 1000, unit: "pcs" });
  assert.deepEqual(byId("ap_brochures").bigOrderLimit, { quantity: 1000, unit: "pcs" });
  assert.deepEqual(byId("ap_stickers").bigOrderLimit, { quantity: 1000, unit: "pcs" });
  assert.deepEqual(byId("ap_business_cards").bigOrderLimit, { quantity: 1000, unit: "pcs" });
  assert.deepEqual(byId("ap_shirts").bigOrderLimit, { quantity: 50, unit: "pcs" });
  assert.deepEqual(byId("ap_document_printing").bigOrderLimit, { quantity: 1000, unit: "pages" });
  assert.deepEqual(byId("ap_plans").bigOrderLimit, { quantity: 100, unit: "sheets" });
  assert.equal(byId("ap_id_photos").bigOrderLimit, null);

  // Shirts rows and columns + Jackets stay SOON (gridgo-api#562 item 5 & supplier#347)
  const shirts = byId("ap_shirts");
  assert.equal(shirts.status, "open");
  assert.equal(shirts.subcategoryCode, "custom_apparel");
  assert.deepEqual(shirts.table.rows.map((r) => [r.key, r.label]), [
    ["plain_shirt", "Plain shirt"],
    ["sport_shirt", "Sport shirt"],
    ["office_shirt", "Office shirt"],
  ]);
  assert.deepEqual(shirts.table.columns.map((c) => [c.key, c.label]), [
    ["front_only", "Front only"],
    ["front_back", "Front + back"],
  ]);
  assert.equal(shirts.units.default, "shirt");
  assert.match(shirts.table.subtitle, /per shirt.*shirt.*included/i);
  assert.deepEqual(shirts.minimumOrder, { default: 1, word: "shirts", hint: "Smallest order you take" });

  const jackets = byId("ap_jackets");
  assert.ok(jackets, "Jackets card exists in Add products catalogue");
  assert.equal(jackets.status, "soon");
  assert.equal(jackets.subcategoryCode, "custom_apparel");
  assert.equal(jackets.table, null);
  assert.equal(jackets.bigOrderLimit, null);

  for (const service of s.addProductsServices) {
    const { id: _id, version: _version, seededVersion: _seeded, ...body } = service;
    assert.doesNotThrow(() => validateAddProductsService(s, body), service.id);
  }
});

test("evaluateBigOrder respects the release switch, at-or-above threshold, package units, page counts, and multi-line totals", () => {
  const off = setup({ enabled: false });
  assert.deepEqual(
    evaluateBigOrder(off, [{ item: { subcategoryCode: "flyers", pricingUnit: "per_unit" }, line: { quantity: 5000 } }]),
    { isBigOrder: false, triggers: [] },
    "switch off never marks orders as big orders",
  );

  const s = setup({ enabled: true });

  // Boundary (gridgo-api#562, 11 Dec 2026): limit - 1 is NOT a big order; the limit itself and limit + 1 ARE
  const flyers = (quantity) => evaluateBigOrder(s, [{ item: { subcategoryCode: "flyers", pricingUnit: "per_unit" }, line: { quantity } }]);
  assert.equal(flyers(999).isBigOrder, false);
  assert.equal(flyers(1000).isBigOrder, true);
  assert.equal(flyers(1000).triggers[0].orderedQuantity, 1000);
  assert.equal(flyers(1001).isBigOrder, true);
  const flyersOver = evaluateBigOrder(s, [{ item: { subcategoryCode: "flyers", pricingUnit: "per_unit" }, line: { quantity: 1001 } }]);
  assert.equal(flyersOver.isBigOrder, true);
  assert.deepEqual(flyersOver.triggers, [{
    serviceId: "ap_flyers",
    serviceName: "Flyers",
    subcategoryCode: "flyers",
    express: null,
    orderedQuantity: 1001,
    limitQuantity: 1000,
    limitUnit: "pcs",
  }]);

  // Multi-line aggregation for the same product
  const splitFlyers = evaluateBigOrder(s, [
    { item: { subcategoryCode: "flyers", pricingUnit: "per_unit" }, line: { quantity: 600 } },
    { item: { subcategoryCode: "flyers", pricingUnit: "per_unit" }, line: { quantity: 401 } },
  ]);
  assert.equal(splitFlyers.isBigOrder, true);
  assert.equal(splitFlyers.triggers[0].orderedQuantity, 1001);

  // Per-package listings multiply ordered packs by packageQty (e.g. Flyers packs of 100, Shirts dozens of 12)
  assert.equal(
    effectiveLineQuantityForLimit({ pricingUnit: "per_package", packageQty: 100 }, { quantity: 10 }),
    1000,
  );
  assert.equal(
    evaluateBigOrder(s, [{ item: { subcategoryCode: "flyers", pricingUnit: "per_package", packageQty: 100 }, line: { quantity: 9 } }]).isBigOrder,
    false,
  );
  assert.equal(
    evaluateBigOrder(s, [{ item: { subcategoryCode: "flyers", pricingUnit: "per_package", packageQty: 100 }, line: { quantity: 10 } }]).isBigOrder,
    true,
  );
  // Shirts: 4 dozens = 48 < 50 (not big); 5 dozens = 60 >= 50 (big)
  assert.equal(
    evaluateBigOrder(s, [{ item: { subcategoryCode: "custom_apparel", pricingUnit: "per_package", packageQty: 12 }, line: { quantity: 4 } }]).isBigOrder,
    false,
  );
  const shirtsOver = evaluateBigOrder(s, [{ item: { subcategoryCode: "custom_apparel", pricingUnit: "per_package", packageQty: 12 }, line: { quantity: 5 } }]);
  assert.equal(shirtsOver.isBigOrder, true);
  assert.equal(shirtsOver.triggers[0].serviceId, "ap_shirts");
  assert.equal(shirtsOver.triggers[0].orderedQuantity, 60);

  // Express Documents (1,000 pages) & Plans (100 sheets) multiply printed pages/sheets by copies
  assert.equal(
    evaluateBigOrder(s, [{ item: { subcategoryCode: "document_printing", pricingUnit: "per_page" }, line: { quantity: 9, documentPages: { printed: 100 }, expressPrint: { productType: "documents" } } }]).isBigOrder,
    false,
  );
  const docsOver = evaluateBigOrder(s, [{ item: { subcategoryCode: "document_printing", pricingUnit: "per_page" }, line: { quantity: 11, documentPages: { printed: 100 }, expressPrint: { productType: "documents" } } }]);
  assert.equal(docsOver.isBigOrder, true);
  assert.equal(docsOver.triggers[0].serviceId, "ap_document_printing");
  assert.equal(docsOver.triggers[0].orderedQuantity, 1100);
  assert.equal(docsOver.triggers[0].limitUnit, "pages");

  const plansOver = evaluateBigOrder(s, [{ item: { subcategoryCode: "blueprint_cad_plotting", pricingUnit: "per_unit" }, line: { quantity: 5, documentPages: { printed: 21 }, expressPrint: { productType: "plans" } } }]);
  assert.equal(plansOver.isBigOrder, true);
  assert.equal(plansOver.triggers[0].serviceId, "ap_plans");
  assert.equal(plansOver.triggers[0].orderedQuantity, 105);
  assert.equal(plansOver.triggers[0].limitUnit, "sheets");

  // Service with null bigOrderLimit (ID photos) never flags
  assert.equal(
    evaluateBigOrder(s, [{ item: { subcategoryCode: "id_photos", pricingUnit: "per_unit" }, line: { quantity: 99999 } }]).isBigOrder,
    false,
  );

  // custom_apparel resolves to open ap_shirts rather than SOON ap_jackets
  assert.equal(resolveBigOrderService(s, { subcategoryCode: "custom_apparel" })?.id, "ap_shirts");
});

test("Admin edits per-product big order limits (audited, versioned, preserves staff ownership across seed revisions)", async () => {
  const s = setup({ enabled: false });

  // Role gates on /ops/big-order-limits
  assert.equal((await refusal(call(s, null, "GET", "/ops/big-order-limits"))).status, 401);
  for (const role of ["client", "supplier", "rider"]) {
    assert.equal((await refusal(call(s, role, "GET", "/ops/big-order-limits"))).status, 403);
    assert.equal((await refusal(call(s, role, "PATCH", "/ops/big-order-limits/ap_flyers", { expectedVersion: 1, reason: "test", bigOrderLimit: null }))).status, 403);
  }

  // Readable even while switch is OFF so Admin can configure before launch
  const list = await call(s, "ops", "GET", "/ops/big-order-limits");
  assert.equal(list.status, 200);
  assert.equal(list.body.enabled, false);
  const flyers = list.body.limits.find((l) => l.serviceId === "ap_flyers");
  assert.deepEqual(flyers.bigOrderLimit, { quantity: 1000, unit: "pcs" });

  // Validation checks
  assert.deepEqual(await refusal(call(s, "admin", "PATCH", "/ops/big-order-limits/no_such", { expectedVersion: 1, reason: "x", bigOrderLimit: null })), { status: 404, code: "add_products_service_not_found", field: undefined });
  assert.deepEqual(await refusal(call(s, "admin", "PATCH", "/ops/big-order-limits/ap_flyers", { expectedVersion: 99, reason: "x", bigOrderLimit: null })), { status: 409, code: "add_products_service_stale", field: undefined });
  assert.deepEqual(await refusal(call(s, "admin", "PATCH", "/ops/big-order-limits/ap_flyers", { expectedVersion: 1, reason: "   ", bigOrderLimit: { quantity: 2000, unit: "pcs" } })), { status: 400, code: "reason_required", field: "reason" });
  for (const [bad, field] of [
    [{ quantity: 0, unit: "pcs" }, "bigOrderLimit.quantity"],
    [{ quantity: 1_000_001, unit: "pcs" }, "bigOrderLimit.quantity"],
    [{ quantity: 10.5, unit: "pcs" }, "bigOrderLimit.quantity"],
    [{ quantity: 200, unit: "" }, "bigOrderLimit.unit"],
    [{ quantity: 200, unit: "x".repeat(21) }, "bigOrderLimit.unit"],
    [{ quantity: 200, unit: "pcs", extra: 1 }, "bigOrderLimit.extra"],
    ["1000", "bigOrderLimit"],
  ]) {
    assert.throws(() => validateBigOrderLimit(bad), (e) => e.status === 400 && e.code === "invalid_big_order_limit" && e.details.field === field);
  }

  // Successful edit by Operations
  const updated = await call(s, "ops", "PATCH", "/ops/big-order-limits/ap_flyers", {
    expectedVersion: 1,
    reason: "Raise Flyers threshold for seasonal promo",
    bigOrderLimit: { quantity: 2500, unit: "pcs" },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.mutated, true);
  assert.equal(updated.body.limit.version, 2);
  assert.deepEqual(updated.body.limit.bigOrderLimit, { quantity: 2500, unit: "pcs" });
  assert.equal(s.addProductsServices.find((x) => x.id === "ap_flyers").seededVersion, undefined, "staff edit clears seed ownership");

  // Audited and notified
  const auditRow = s.auditLog.find((a) => a.action === "add_products_service.big_order_limit_update");
  assert.ok(auditRow);
  assert.equal(auditRow.actorId, "ops");
  assert.equal(auditRow.entityId, "ap_flyers");
  assert.equal(auditRow.reason, "Raise Flyers threshold for seasonal promo");
  assert.deepEqual(auditRow.detail, {
    previous: { quantity: 1000, unit: "pcs" },
    current: { quantity: 2500, unit: "pcs" },
    version: 2,
  });
  assert.ok(s.notifications.some((n) => n.type === "big_order_limit_updated" && n.userId === "admin"));
  assert.ok(s.notifications.some((n) => n.type === "big_order_limit_updated" && n.userId === "ops"));

  // A subsequent catalogue seed revision preserves Admin's edited limit
  const rev = reviseAddProductsServices(s.addProductsServices, defaultAddProductsServices());
  assert.ok(rev.skipped.some((row) => row.id === "ap_flyers" && row.version === 2));
  assert.deepEqual(s.addProductsServices.find((x) => x.id === "ap_flyers").bigOrderLimit, { quantity: 2500, unit: "pcs" });

  // Admin can also clear a product's limit with null
  const cleared = await call(s, "admin", "PATCH", "/ops/big-order-limits/ap_flyers", {
    expectedVersion: 2,
    reason: "Remove Flyers limit temporarily",
    bigOrderLimit: null,
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.limit.bigOrderLimit, null);
  assert.equal(cleared.body.limit.version, 3);
});

test("switch OFF hides client limit routes and all Admin big order queue routes with 404", async () => {
  const s = setup({ enabled: false });
  for (const [actor, method, path, body] of [
    ["client", "GET", "/me/big-order-limits"],
    ["client", "POST", "/me/big-order-limits/check", { serviceId: "ap_flyers", quantity: 2000 }],
    ["ops", "GET", "/ops/big-orders"],
    ["ops", "GET", "/ops/big-orders/order"],
    ["ops", "POST", "/ops/big-orders/order/assign", {}],
    ["ops", "POST", "/ops/big-orders/order/notes", { note: "hi" }],
    ["ops", "POST", "/ops/big-orders/order/status", { status: "in_review" }],
  ]) {
    const res = await refusal(call(s, actor, method, path, body));
    assert.deepEqual(res, { status: 404, code: "not_found", field: undefined }, `${method} ${path}`);
  }
});

test("Admin big order queue: list, filters, pagination, detail, assign, notes, status transitions, privacy, and zero money change", async () => {
  const s = setup({ enabled: true });
  const order = s.orders[0];
  const moneySnapshot = {
    state: order.state,
    supplierSubtotalMinor: order.supplierSubtotalMinor,
    serviceFeeMinor: order.serviceFeeMinor,
    deliveryFeeMinor: order.deliveryFeeMinor,
    totalMinor: order.totalMinor,
    payments: structuredClone(order.payments),
    payoutMilestones: structuredClone(order.payoutMilestones),
  };

  // Flag the order at checkout via applyBigOrderAtCheckout
  const flagged = applyBigOrderAtCheckout(
    s,
    order,
    [{ item: { subcategoryCode: "flyers", pricingUnit: "per_unit" }, line: { quantity: 1500 } }],
    { user: actors.client, at: AT, createId: id },
  );
  assert.ok(flagged);
  assert.equal(order.bigOrder.status, "pending_review");
  assert.equal(order.bigOrder.version, 1);
  assert.ok(s.auditLog.some((a) => a.action === "order.big_order_flagged" && a.orderId === order.id));
  assert.ok(s.notifications.some((n) => n.type === "ops_big_order_queued" && n.userId === "ops"));
  assert.ok(s.notifications.some((n) => n.type === "ops_big_order_queued" && n.userId === "admin"));

  // Role gates on queue routes
  for (const role of ["client", "supplier", "rider"]) {
    assert.equal((await refusal(call(s, role, "GET", "/ops/big-orders"))).status, 403);
    assert.equal((await refusal(call(s, role, "GET", "/ops/big-orders/order"))).status, 403);
    assert.equal((await refusal(call(s, role, "POST", "/ops/big-orders/order/assign", {}))).status, 403);
    assert.equal((await refusal(call(s, role, "POST", "/ops/big-orders/order/notes", { note: "x" }))).status, 403);
    assert.equal((await refusal(call(s, role, "POST", "/ops/big-orders/order/status", { status: "in_review" }))).status, 403);
  }
  assert.equal((await refusal(call(s, "supplier", "POST", "/me/big-order-limits/check", { serviceId: "ap_flyers", quantity: 1200 }))).status, 403);

  // Client limits read & check
  const clientLimits = await call(s, "client", "GET", "/me/big-order-limits");
  assert.equal(clientLimits.status, 200);
  assert.equal(clientLimits.body.limits.length, 7);
  const check = await call(s, "client", "POST", "/me/big-order-limits/check", { serviceId: "ap_shirts", quantity: 60 });
  assert.equal(check.status, 200);
  assert.equal(check.body.isBigOrder, true);
  assert.equal(check.body.triggers[0].serviceId, "ap_shirts");

  // List & filter
  const list = await call(s, "ops", "GET", "/ops/big-orders");
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.counts.pending_review, 1);
  assert.equal(list.body.counts.open, 1);
  assert.equal(list.body.items[0].bigOrder.assignedAdmin, null);
  assert.equal((await call(s, "ops", "GET", "/ops/big-orders?assignedTo=unassigned")).body.items.length, 1);
  assert.equal((await call(s, "ops", "GET", "/ops/big-orders?assignedTo=me")).body.items.length, 0);
  assert.equal((await call(s, "ops", "GET", "/ops/big-orders?serviceId=ap_flyers")).body.items.length, 1);
  assert.equal((await call(s, "ops", "GET", "/ops/big-orders?serviceId=ap_shirts")).body.items.length, 0);
  assert.equal((await refusal(call(s, "ops", "GET", "/ops/big-orders?status=bogus"))).code, "invalid_big_order_status");

  // Self-claim (assign) advances pending_review -> in_review
  const assigned = await call(s, "ops", "POST", "/ops/big-orders/order/assign", { expectedVersion: 1 });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.bigOrder.bigOrder.version, 2);
  assert.equal(assigned.body.bigOrder.bigOrder.status, "in_review");
  assert.equal(assigned.body.bigOrder.bigOrder.assignedAdmin.id, "ops");
  assert.equal((await call(s, "ops", "GET", "/ops/big-orders?assignedTo=me")).body.items.length, 1);

  // Refuses invalid assignee & version conflict
  assert.equal((await refusal(call(s, "ops", "POST", "/ops/big-orders/order/assign", { assigneeId: "client" }))).code, "invalid_big_order_assignee");
  assert.equal((await refusal(call(s, "ops", "POST", "/ops/big-orders/order/assign", { expectedVersion: 1 }))).code, "big_order_version_conflict");

  // Add internal note + shop coordination notes
  const noted = await call(s, "ops", "POST", "/ops/big-orders/order/notes", {
    expectedVersion: 2,
    note: "Confirmed press capacity for 1,500 flyers across two batches.",
    shopNotes: "Split run across primary print shop, delivery coordinated for Friday.",
  });
  assert.equal(noted.status, 200);
  assert.equal(noted.body.bigOrder.bigOrder.version, 3);
  assert.equal(noted.body.bigOrder.bigOrder.notes.length, 1);
  assert.equal(noted.body.bigOrder.bigOrder.shopNotes, "Split run across primary print shop, delivery coordinated for Friday.");

  // Role-safe projection on publicOrderFor hides internal notes/assignee from client/supplier and omits for rider
  const opsView = publicOrderFor(order, actors.ops, s);
  assert.equal(opsView.bigOrder.notes.length, 1);
  assert.equal(opsView.bigOrder.assignedAdminId, "ops");
  assert.equal(opsView.bigOrder.shopNotes, "Split run across primary print shop, delivery coordinated for Friday.");

  const clientView = publicOrderFor(order, actors.client, s);
  assert.deepEqual(Object.keys(clientView.bigOrder).sort(), ["flaggedAt", "isBigOrder", "status", "triggers"]);
  assert.equal(clientView.bigOrder.isBigOrder, true);
  assert.equal(clientView.bigOrder.notes, undefined);

  const supplierView = publicOrderFor(order, actors.supplier, s);
  assert.deepEqual(Object.keys(supplierView.bigOrder).sort(), ["flaggedAt", "isBigOrder", "status", "triggers"]);

  const riderView = publicOrderFor(order, actors.rider, s);
  assert.equal(riderView.bigOrder, undefined);
  assert.equal(publicBigOrderFor({ id: "normal" }, actors.ops), undefined);

  // Status transitions
  assert.deepEqual(BIG_ORDER_STATUSES, ["pending_review", "in_review", "coordinating", "ready_for_standard_flow", "closed"]);
  const coord = await call(s, "ops", "POST", "/ops/big-orders/order/status", { expectedVersion: 3, status: "coordinating" });
  assert.equal(coord.status, 200);
  assert.equal(coord.body.bigOrder.bigOrder.status, "coordinating");
  assert.equal((await refusal(call(s, "ops", "POST", "/ops/big-orders/order/status", { status: "coordinating" }))).code, "big_order_status_unchanged");
  assert.equal((await refusal(call(s, "ops", "POST", "/ops/big-orders/order/status", { status: "ready_for_standard_flow" }))).code, "reason_required");

  const handoff = await call(s, "admin", "POST", "/ops/big-orders/order/status", {
    expectedVersion: 4,
    status: "ready_for_standard_flow",
    reason: "Shop schedule and delivery plan confirmed; ready for standard flow.",
  });
  assert.equal(handoff.status, 200);
  assert.equal(handoff.body.bigOrder.bigOrder.status, "ready_for_standard_flow");
  assert.equal(handoff.body.bigOrder.bigOrder.decision.action, "ready_for_standard_flow");

  // Closed is terminal
  const closed = await call(s, "admin", "POST", "/ops/big-orders/order/status", {
    expectedVersion: 5,
    status: "closed",
    reason: "Big order coordination completed.",
  });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.bigOrder.bigOrder.status, "closed");
  assert.equal((await refusal(call(s, "admin", "POST", "/ops/big-orders/order/status", { status: "in_review", reason: "reopen" }))).code, "big_order_closed");
  assert.equal((await refusal(call(s, "admin", "POST", "/ops/big-orders/order/assign", { assigneeId: "admin" }))).code, "big_order_closed");

  // Open queue is now empty; status=closed shows it
  assert.equal((await call(s, "ops", "GET", "/ops/big-orders?status=open")).body.items.length, 0);
  assert.equal((await call(s, "ops", "GET", "/ops/big-orders?status=closed")).body.items.length, 1);

  // Money, payments, and payout stages were NEVER modified by any big-order queue action
  assert.deepEqual({
    state: order.state,
    supplierSubtotalMinor: order.supplierSubtotalMinor,
    serviceFeeMinor: order.serviceFeeMinor,
    deliveryFeeMinor: order.deliveryFeeMinor,
    totalMinor: order.totalMinor,
    payments: order.payments,
    payoutMilestones: order.payoutMilestones,
  }, moneySnapshot);
});
