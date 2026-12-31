import test from "node:test";
import assert from "node:assert/strict";

import {
  OperationalError,
  calculateOrderMoney,
  clientRiderLocationPing,
  cargoSummaryFor,
  checklistDigest,
  confirmIssueWindow,
  createPaymentSchedule,
  createPayoutMilestones,
  defaultOperationalSettings,
  defaultProductionNudge,
  deliverySplit,
  expireIssueWindows,
  moneyReportingForOrder,
  publicOrderFor,
  PAYOUT_STAGES,
  recordDeliveryProof,
  releaseMilestone,
  roundBps,
  validateOperationalSettings,
} from "../src/operational-model.js";
import { CURRENT_PAYOUT_PLAN_VERSION, PAYOUT_PLANS } from "../src/payout-plan.js";

const AT = "2026-08-10T12:00:00.000Z";

function expectDomainError(fn, status, code) {
  assert.throws(fn, (error) => {
    assert.equal(error instanceof OperationalError, true);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.match(error.message, /[A-Za-z]/);
    return true;
  });
}

test("uses BigInt half-up basis-point rounding including the 99,999 remainder vector", () => {
  assert.equal(roundBps(100_000, 1_000), 10_000);
  assert.equal(roundBps(99_999, 1_000), 10_000);
  assert.equal(roundBps(99_999, 2_500), 25_000);
  assert.equal(99_999 - roundBps(99_999, 2_500), 74_999);
  assert.equal(roundBps(Number.MAX_SAFE_INTEGER, 10_000), Number.MAX_SAFE_INTEGER);
});

test("requires service-fee settings to use an actual integer", () => {
  for (const serviceFeeRateBps of ["1000", "", null]) {
    expectDomainError(
      () => validateOperationalSettings({ ...defaultOperationalSettings(), serviceFeeRateBps }),
      400,
      "invalid_service_fee_rate",
    );
  }
});

test("printed-invoice requests stay off until Super Admin turns them on", () => {
  assert.equal(defaultOperationalSettings().physicalInvoiceRequestsEnabled, false);
  const { physicalInvoiceRequestsEnabled: _omitted, ...withoutFlag } = defaultOperationalSettings();
  assert.equal(validateOperationalSettings(withoutFlag), true);
  for (const physicalInvoiceRequestsEnabled of ["true", 1, null]) {
    expectDomainError(
      () => validateOperationalSettings({ ...defaultOperationalSettings(), physicalInvoiceRequestsEnabled }),
      400,
      "invalid_physical_invoice_requests",
    );
  }
  assert.equal(
    validateOperationalSettings({ ...defaultOperationalSettings(), physicalInvoiceRequestsEnabled: true }),
    true,
  );
});

test("requires the client service-fee row visibility to be a JSON boolean when set", () => {
  assert.equal(defaultOperationalSettings().serviceFeeVisibleToClient, true);
  const { serviceFeeVisibleToClient: _omitted, ...withoutVisibility } = defaultOperationalSettings();
  assert.equal(validateOperationalSettings(withoutVisibility), true);
  for (const serviceFeeVisibleToClient of ["true", 1, null]) {
    expectDomainError(
      () => validateOperationalSettings({ ...defaultOperationalSettings(), serviceFeeVisibleToClient }),
      400,
      "invalid_service_fee_visibility",
    );
  }
  assert.equal(
    validateOperationalSettings({ ...defaultOperationalSettings(), serviceFeeVisibleToClient: false }),
    true,
  );
});

test("production reminders reject a zero wait, 31 days, 11 repeats, and a numeric string", () => {
  const base = defaultProductionNudge();
  for (const productionNudge of [
    { ...base, afterValue: 0 },
    { ...base, afterValue: 31, afterUnit: "days" },
    { ...base, maxCount: 11 },
    { ...base, afterValue: "4" },
    { ...base, enabled: "true" },
    { ...base, afterUnit: "weeks" },
    { ...base, afterValue: 3601, afterUnit: "seconds" },
    { ...base, repeatValue: 0, repeatUnit: "minutes" },
  ]) {
    expectDomainError(
      () => validateOperationalSettings({ ...defaultOperationalSettings(), productionNudge }),
      400,
      "invalid_production_nudge",
    );
  }
  assert.equal(
    validateOperationalSettings({ ...defaultOperationalSettings(), productionNudge: { ...base, afterValue: 2, afterUnit: "days", repeatValue: 12, repeatUnit: "hours", maxCount: 5 } }),
    true,
  );
  assert.equal(
    validateOperationalSettings({ ...defaultOperationalSettings(), productionNudge: { ...base, afterValue: 30, afterUnit: "seconds", repeatValue: 1, repeatUnit: "minutes" } }),
    true,
  );
});

test("requires delivery fee settings to use actual safe integers", () => {
  const settings = defaultOperationalSettings();
  for (const feeMinor of ["2500", "", null]) {
    expectDomainError(
      () => validateOperationalSettings({
        ...settings,
        deliveryFeeBands: settings.deliveryFeeBands.map((band, i) => i === 0 ? { ...band, feeMinor } : band),
      }),
      400,
      "invalid_money",
    );
  }
});

function plan(overrides = {}) {
  return calculateOrderMoney({
    supplierSubtotalMinor: 100_000,
    fulfillmentMode: "delivery",
    paymentPlan: "delivery_online",
    supplierDownpaymentRateBps: 2_500,
    pickup: { lat: 7.0731, lng: 125.6128 },
    dropoff: { lat: 7.0731, lng: 125.6128 },
    settings: defaultOperationalSettings(),
    ...overrides,
  });
}

test("allocates delivery, pickup full-online, and pickup-at-store plans exactly", () => {
  const delivery = plan();
  assert.deepEqual(
    {
      fee: delivery.serviceFeeMinor,
      principalNow: delivery.initialSupplierPrincipalMinor,
      initial: delivery.initialOnlineMinor,
      later: delivery.finalOnlineMinor,
      store: delivery.directStoreDueMinor,
      total: delivery.totalMinor,
      supplierPayout: delivery.supplierPlatformPayoutMinor,
    },
    { fee: 10_000, principalNow: 25_000, initial: 35_000, later: 83_900, store: 0, total: 118_900, supplierPayout: 100_000 },
  );

  const fullOnline = plan({ fulfillmentMode: "pickup", paymentPlan: "pickup_full_online", supplierDownpaymentRateBps: 10_000 });
  assert.deepEqual(
    [fullOnline.initialOnlineMinor, fullOnline.finalOnlineMinor, fullOnline.directStoreDueMinor, fullOnline.totalMinor],
    [110_000, 0, 0, 110_000],
  );

  const atStore = plan({ fulfillmentMode: "pickup", paymentPlan: "pickup_downpayment_store" });
  assert.deepEqual(
    [atStore.initialOnlineMinor, atStore.finalOnlineMinor, atStore.directStoreDueMinor, atStore.totalMinor, atStore.supplierPlatformPayoutMinor],
    [35_000, 0, 75_000, 110_000, 25_000],
  );

  const schedule = createPaymentSchedule(delivery);
  assert.deepEqual(Object.keys(schedule.payments), ["initial", "final_online"]);
  assert.deepEqual(schedule.paymentAllocations, [
    { paymentCode: "initial", component: "supplier_principal", amountMinor: 25_000 },
    { paymentCode: "initial", component: "service_fee", amountMinor: 10_000 },
    { paymentCode: "final_online", component: "supplier_principal", amountMinor: 75_000 },
    { paymentCode: "final_online", component: "delivery_pass_through", amountMinor: 8_900 },
  ]);
});

test("uses the default inclusive distance boundaries exactly", () => {
  const settings = defaultOperationalSettings();
  assert.equal(plan({ supplierSubtotalMinor: 1_000, distanceMeters: 4_999, settings }).deliveryFeeMinor, 8_900);
  assert.equal(plan({ supplierSubtotalMinor: 1_000, distanceMeters: 5_000, settings }).deliveryFeeMinor, 8_900);
  assert.equal(plan({ supplierSubtotalMinor: 1_000, distanceMeters: 10_000, settings }).deliveryFeeMinor, 14_900);
  assert.equal(plan({ supplierSubtotalMinor: 1_000, distanceMeters: 10_001, settings }).deliveryFeeMinor, 22_900);
});

test("publicOrderFor always sends a timeline array, even when the row never stored one", () => {
  const projected = publicOrderFor(
    { id: "ord-bare", clientId: "client-a", state: "production" },
    { id: "client-a", role: "client" },
  );
  assert.deepEqual(projected.timeline, []);
});

test("a client collects at GRIDGO's office and is never given the shop's address", () => {
  const shop = { lat: 7.064, lng: 125.6085, label: "Lovis Printshop · Bajada, Davao City" };
  const base = {
    id: "ord-pickup",
    clientId: "client-a",
    supplierId: "supplier-a",
    state: "production",
    pickup: { ...shop },
    dropoff: null,
    payments: {},
  };

  // Collecting: one pin, and it is GRIDGO's counter. A rider brings the job
  // there; the client never goes to the press.
  const collected = publicOrderFor({ ...base, fulfillmentMode: "pickup" }, { id: "client-a", role: "client" });
  assert.deepEqual(collected.pickup, {
    lat: 7.092287234449552,
    lng: 125.61651084538697,
    label: "GRIDGO Office",
  });

  // Delivered: the client watches the rider and their own address. The shop's
  // coordinates are not theirs to have, so no origin is projected at all.
  const delivered = publicOrderFor(
    { ...base, fulfillmentMode: "delivery", dropoff: { lat: 7.076, lng: 125.615, label: "Talomo" } },
    { id: "client-a", role: "client" },
  );
  assert.equal("pickup" in delivered, false);

  // Production is untouched: whoever actually drives there still gets the shop.
  for (const reader of [{ id: "rider-a", role: "rider" }, { id: "supplier-a", role: "supplier" }, { id: "ops-a", role: "ops_admin" }]) {
    const projected = publicOrderFor({ ...base, fulfillmentMode: "pickup" }, reader);
    assert.deepEqual(projected.pickup, shop, `${reader.role} keeps the shop pickup`);
  }
});

test("a physical-invoice request reaches only the client who asked and Operations", () => {
  const order = {
    id: "ord-paper",
    clientId: "client-a",
    supplierId: "supplier-a",
    riderId: "rider-a",
    state: "production",
    physicalInvoiceRequest: {
      contactPerson: "Ana Reyes",
      officeAddress: "7th floor, 12 J.P. Laurel Ave, Davao City",
      operatingHours: "Mon\u2013Fri 9am\u20135pm",
      requestedAt: AT,
      promisedDeliveryAt: "2026-09-21T02:00:00.000Z",
    },
  };

  for (const reader of [
    { id: "supplier-a", role: "supplier" },
    { id: "rider-a", role: "rider" },
    { id: "other-client", role: "client" },
  ]) {
    assert.equal(
      "physicalInvoiceRequest" in publicOrderFor(order, reader),
      false,
      `${reader.role} ${reader.id} must not read the client's office contact`,
    );
  }

  for (const reader of [
    { id: "client-a", role: "client" },
    { id: "ops-a", role: "ops_admin" },
    { id: "super-a", role: "super_admin" },
  ]) {
    const projected = publicOrderFor(order, reader).physicalInvoiceRequest;
    assert.equal(
      projected.officeAddress,
      "7th floor, 12 J.P. Laurel Ave, Davao City",
      `${reader.role} ${reader.id} must still read the request`,
    );
    assert.equal(
      projected.promisedDeliveryAt,
      "2026-09-21T02:00:00.000Z",
      `${reader.role} ${reader.id} must still read the promised delivery`,
    );
  }
});

test("role-aware projections expose client fee lines and truthful supplier settlement", () => {
  const money = plan();
  const schedule = createPaymentSchedule(money);
  const order = {
    id: "ord-a",
    clientId: "client-a",
    supplierId: "supplier-a",
    state: "production",
    commercialCommittedAt: AT,
    ...money,
    ...schedule,
    payoutPlanVersion: 2,
    payoutMilestones: createPayoutMilestones(money),
    acceptedQuote: {
      payments: structuredClone(schedule.payments),
      paymentTerms: { deliveryDownpaymentRateBps: 2_500 },
      supplierDownpaymentRateBps: 2_500,
    },
    quoteHistory: [{
      payments: structuredClone(schedule.payments),
      paymentTerms: { deliveryDownpaymentRateBps: 5_000 },
      supplierDownpaymentRateBps: 5_000,
    }],
  };
  order.payments.initial.status = "confirmed";
  order.payments.initial.reference = "PRIVATE-GCASH-REFERENCE";

  const clientOrder = publicOrderFor(order, { id: "client-a", role: "client" });
  assert.equal("supplierSubtotalMinor" in clientOrder, false);
  assert.equal("payoutMilestones" in clientOrder, false);
  assert.equal(clientOrder.payments.initial.amountMinor, 35_000);
  assert.equal(clientOrder.subtotalMinor, 100_000);
  assert.equal(clientOrder.serviceFeeMinor, 10_000);
  assert.equal(clientOrder.deliveryFeeMinor, 8_900);
  assert.equal(clientOrder.totalMinor, 118_900);

  const supplierOrder = publicOrderFor(order, { id: "supplier-a", role: "supplier" });
  assert.equal(supplierOrder.supplierSubtotalMinor, 100_000);
  assert.equal(supplierOrder.supplierSettlement.gridgoDeductionsMinor, 0);
  assert.equal(supplierOrder.supplierSettlement.totalSupplierEarningsMinor, 100_000);
  // The first stage is start of production at 40 percent of the shop's own
  // price, whatever share of it the client happened to pay up front.
  assert.equal(supplierOrder.payoutPlanVersion, 2);
  assert.equal(supplierOrder.payoutMilestones[0].code, "production_started");
  assert.equal(supplierOrder.payoutMilestones[0].label, "Start of production");
  assert.equal(supplierOrder.payoutMilestones[0].releaseRequires, "shop_proof");
  assert.equal(supplierOrder.payoutMilestones[0].amountMinor, 40_000);
  // Shop stages and their internal codes are private.
  assert.equal("payoutPlanVersion" in clientOrder, false);
  assert.equal(supplierOrder.supplierSettlement.collectedSupplierPrincipalMinor, 25_000);
  assert.equal(supplierOrder.supplierSettlement.protectedPaymentMinor, 25_000);
  assert.equal("reference" in supplierOrder.payments.initial, false);

  assert.equal(clientOrder.payments.initial.reference, "PRIVATE-GCASH-REFERENCE");

  const opsOrder = publicOrderFor(order, { id: "ops-a", role: "ops_admin" });
  assert.equal(opsOrder.supplierSubtotalMinor, 100_000);
  assert.equal(opsOrder.platformRevenue.collectedMinor, 10_000);
  assert.equal(opsOrder.payments.initial.reference, "PRIVATE-GCASH-REFERENCE");
  assert.deepEqual(moneyReportingForOrder(order).platformRevenue, {
    grossServiceFeeMinor: 10000, netServiceFeeMinor: 10000, organizationDiscountMinor: 0,
    billedMinor: 11_780,
    collectedMinor: 10_000,
    recognizedMinor: 0,
    adjustedMinor: 0,
    refundedMinor: 0,
  });
  const adjusted = structuredClone(order);
  adjusted.state = "delivered";
  adjusted.revenueAdjustments = [
    { kind: "adjustment", amountMinor: -1_000 },
    { kind: "refund", amountMinor: -2_000 },
  ];
  assert.deepEqual(moneyReportingForOrder(adjusted).platformRevenue, {
    grossServiceFeeMinor: 10000, netServiceFeeMinor: 10000, organizationDiscountMinor: 0,
    billedMinor: 11_780,
    collectedMinor: 10_000,
    recognizedMinor: 7_000,
    adjustedMinor: -1_000,
    refundedMinor: -2_000,
  });

  const riderOrder = publicOrderFor(order, { id: "rider-a", role: "rider" });
  assert.equal("supplierDownpaymentRateBps" in riderOrder, false);
  assert.equal("initialSupplierPrincipalMinor" in riderOrder, false);
  assert.equal("supplierRemainderMinor" in riderOrder, false);
  assert.equal("payoutMilestones" in riderOrder, false);
  assert.equal("payoutPlanVersion" in riderOrder, false);
  assert.equal("quoteHistory" in riderOrder, false);
  assert.equal("componentLines" in riderOrder.payments.initial, false);
  assert.equal("supplierPrincipalRateBps" in riderOrder.payments.initial, false);
  assert.equal(riderOrder.acceptedQuote, undefined);
  assert.deepEqual(riderOrder.payments.initial, { status: order.payments.initial.status });

  const pickupMoney = plan({ fulfillmentMode: "pickup", paymentPlan: "pickup_downpayment_store" });
  const pickupSchedule = createPaymentSchedule(pickupMoney);
  pickupSchedule.payments.initial.status = "confirmed";
  const pickupAtStore = {
    ...order,
    ...pickupMoney,
    ...pickupSchedule,
    state: "delivered",
    payoutMilestones: createPayoutMilestones(pickupMoney),
  };
  assert.deepEqual(moneyReportingForOrder(pickupAtStore).supplierSettlement, {
    orderPriceMinor: 100_000,
    dueAtStoreMinor: 75_000,
    receivedAtStoreMinor: 0,
    collectedSupplierPrincipalMinor: 25_000,
    protectedPaymentMinor: 25_000,
    gridgoDeductionsMinor: 0,
    totalSupplierEarningsMinor: 100_000,
    supplierReleasedMinor: 0,
    supplierOutstandingMinor: 100_000,
  });
});

test("each plan sums to exactly what the shop is owed", () => {
  // A stray centavo in the shares would either shortchange the shop or have
  // GRIDGO pay out more than it holds, and both are silent.
  for (const [version, shares] of [[1, [50, 15, 25, 10]], [2, [40, 35, 25]]]) {
    for (const supplierSubtotalMinor of [100_000, 99_999, 1, 7, 30, 123_457]) {
      const money = plan({ supplierSubtotalMinor });
      const milestones = createPayoutMilestones(money, { version });
      assert.deepEqual(milestones.map((m) => m.code), PAYOUT_PLANS[version].stages.map((stage) => stage.code));
      assert.deepEqual(milestones.map((m) => m.sharePercent), shares);
      assert.equal(
        milestones.reduce((sum, m) => sum + m.amountMinor, 0),
        money.supplierPlatformPayoutMinor,
      );
      for (const milestone of milestones) assert.ok(milestone.amountMinor >= 0);
    }
  }
  // New commitments take the escrow split.
  assert.equal(CURRENT_PAYOUT_PLAN_VERSION, 2);
  assert.deepEqual(PAYOUT_STAGES.map((stage) => stage.code), ["production_started", "delivered", "issue_window"]);
  assert.deepEqual(createPayoutMilestones(plan()).map((m) => m.code), ["production_started", "delivered", "issue_window"]);
});

test("the escrow split rounds each share half-up and leaves the remainder to the last", () => {
  const amounts = (payout) => createPayoutMilestones({ supplierPlatformPayoutMinor: payout }).map((m) => m.amountMinor);
  // 30 x 35% is 10.5: half-up is 11, where banker's rounding would say 10.
  assert.deepEqual(amounts(30), [12, 11, 7]);
  // 99,999 x 40% is 39,999.6 and x 35% is 34,999.65; the last takes 25,000.
  assert.deepEqual(amounts(99_999), [40_000, 35_000, 24_999]);
  assert.deepEqual(amounts(1), [0, 0, 1]);
  assert.deepEqual(amounts(0), [0, 0, 0]);
  for (let payout = 0; payout <= 2_000; payout += 1) {
    const [first, second, last] = amounts(payout);
    assert.equal(first, roundBps(payout, 4_000));
    assert.equal(second, roundBps(payout, 3_500));
    assert.equal(first + second + last, payout, `payout ${payout}`);
    assert.ok(last >= 0);
  }
});

test("a legacy four-stage order: nothing releases itself, and nothing without a photograph", () => {
  const money = plan({ supplierDownpaymentRateBps: 5_000 });
  const schedule = createPaymentSchedule(money);
  schedule.payments.initial.status = "confirmed";
  // No stored plan version: placed before the escrow split.
  const order = {
    id: "ord-stages",
    fulfillmentMode: "delivery",
    state: "production",
    payoutHold: false,
    ...money,
    ...schedule,
    payoutMilestones: createPayoutMilestones(money, { version: 1 }),
  };
  const ops = { id: "user_ops", role: "ops_admin" };

  // The proof is the whole point of the release: a stage with nothing to look
  // at is refused rather than granted quietly.
  expectDomainError(() => releaseMilestone(order, "printing", ops, AT, { claims: [] }), 409, "pof_required");

  const attach = (code) => {
    order.payoutMilestones.find((m) => m.code === code).pofFileIds = [`file_${code}`];
  };
  for (const code of ["printing", "packaging_qc", "delivered", "retention"]) attach(code);

  // Each stage names work that has to have happened first.
  expectDomainError(() => releaseMilestone(order, "packaging_qc", ops, AT, { claims: [] }), 409, "milestone_not_reached");
  expectDomainError(() => releaseMilestone(order, "delivered", ops, AT, { claims: [] }), 409, "delivery_required");
  expectDomainError(() => releaseMilestone(order, "retention", ops, AT, { claims: [] }), 409, "issue_window_open");

  assert.equal(releaseMilestone(order, "printing", ops, AT, { claims: [] }).status, "released");

  order.state = "supplier_self_qc";
  order.payments.final_online.status = "confirmed";
  assert.equal(releaseMilestone(order, "packaging_qc", ops, AT, { claims: [] }).status, "released");
});

test("a legacy stage is never released ahead of the money the client actually sent", () => {
  // The older four-stage code never checked this, which is how it could have
  // GRIDGO funding the gap out of its own pocket.
  const money = plan({ supplierDownpaymentRateBps: 5_000 });
  const schedule = createPaymentSchedule(money);
  schedule.payments.initial.status = "confirmed";
  const order = {
    id: "ord-collected",
    fulfillmentMode: "delivery",
    state: "issue_window_open",
    payoutHold: false,
    ...money,
    ...schedule,
    payoutMilestones: createPayoutMilestones(money, { version: 1 }),
  };
  const ops = { id: "user_ops", role: "ops_admin" };
  for (const milestone of order.payoutMilestones) milestone.pofFileIds = ["file_proof"];

  // 50 percent collected covers printing, and stops at packing.
  assert.equal(releaseMilestone(order, "printing", ops, AT, { claims: [] }).status, "released");
  expectDomainError(
    () => releaseMilestone(order, "packaging_qc", ops, AT, { claims: [] }),
    409,
    "supplier_principal_not_collected",
  );

  order.payments.final_online.status = "confirmed";
  for (const code of ["packaging_qc", "delivered"]) {
    assert.equal(releaseMilestone(order, code, ops, AT, { claims: [] }).status, "released");
  }

  // Retention still waits out the window, whatever has been collected.
  expectDomainError(() => releaseMilestone(order, "retention", ops, AT, { claims: [] }), 409, "issue_window_open");
  order.state = "completed";
  assert.equal(releaseMilestone(order, "retention", ops, AT, { claims: [] }).status, "released");

  assert.equal(
    order.payoutMilestones.reduce((sum, m) => sum + m.amountMinor, 0),
    money.supplierPlatformPayoutMinor,
  );
});

test("the escrow split releases each stage on its own proof, and never ahead of the money", () => {
  const money = plan({ supplierDownpaymentRateBps: 5_000 });
  const schedule = createPaymentSchedule(money);
  schedule.payments.initial.status = "confirmed";
  const order = {
    id: "ord-escrow",
    fulfillmentMode: "delivery",
    state: "production",
    payoutHold: false,
    ...money,
    ...schedule,
    payoutPlanVersion: 2,
    payoutMilestones: createPayoutMilestones(money),
  };
  const ops = { id: "user_ops", role: "ops_admin" };
  const store = { claims: [] };

  expectDomainError(() => releaseMilestone(order, "production_started", ops, AT, store), 409, "pof_required");
  expectDomainError(() => releaseMilestone(order, "delivered", ops, AT, store), 409, "pof_required");
  // The last share has no file to wait on, only the window.
  expectDomainError(() => releaseMilestone(order, "issue_window", ops, AT, store), 409, "issue_window_open");
  // Nobody outside Operations and Super Admin pays a shop.
  for (const role of ["supplier", "client", "rider"]) {
    expectDomainError(() => releaseMilestone(order, "production_started", { id: role, role }, AT, store), 403, "forbidden");
  }
  // Legacy stage codes are not this order's to release.
  expectDomainError(() => releaseMilestone(order, "printing", ops, AT, store), 404, "milestone_not_found");

  order.payoutMilestones[0].pofFileIds = ["file_start"];
  assert.equal(releaseMilestone(order, "production_started", ops, AT, store).status, "released");

  // The rider's delivery evidence is the delivered proof on this plan.
  recordDeliveryProof(order, "file_drop");
  assert.equal(order.payoutMilestones[1].status, "pof_attached");
  assert.deepEqual(order.payoutMilestones[1].pofFileIds, ["file_drop"]);
  expectDomainError(() => releaseMilestone(order, "delivered", ops, AT, store), 409, "delivery_required");

  // Half the shop's price collected covers the 40 percent, not 75.
  order.state = "issue_window_open";
  expectDomainError(() => releaseMilestone(order, "delivered", ops, AT, store), 409, "supplier_principal_not_collected");
  order.payments.final_online.status = "confirmed";

  // A claim holds every remaining stage.
  const held = { claims: [{ orderId: order.id, status: "payout_held" }] };
  expectDomainError(() => releaseMilestone(order, "delivered", ops, AT, held), 409, "payout_held");
  order.state = "completed";
  expectDomainError(() => releaseMilestone(order, "issue_window", ops, AT, held), 409, "payout_held");

  assert.equal(releaseMilestone(order, "delivered", ops, AT, store).status, "released");
  assert.equal(releaseMilestone(order, "issue_window", ops, AT, store).status, "released");
  assert.equal(
    order.payoutMilestones.reduce((sum, m) => sum + m.amountMinor, 0),
    money.supplierPlatformPayoutMinor,
  );
});

test("closing the window pays nobody on the escrow split, and still releases legacy retention", () => {
  const money = plan();
  const windowOpen = (overrides) => ({
    clientId: "client-a",
    state: "issue_window_open",
    fulfillmentMode: "delivery",
    payoutHold: false,
    issueWindowExpiresAt: "2026-08-10T11:59:59.000Z",
    timeline: [],
    ...money,
    payments: { initial: { status: "confirmed" }, final_online: { status: "confirmed" } },
    paymentAllocations: [
      { paymentCode: "initial", component: "supplier_principal", amountMinor: money.supplierSubtotalMinor },
    ],
    ...overrides,
  });
  const escrow = windowOpen({ id: "ord-escrow-window", payoutPlanVersion: 2, payoutMilestones: createPayoutMilestones(money) });
  const legacy = windowOpen({ id: "ord-legacy-window", payoutMilestones: createPayoutMilestones(money, { version: 1 }) });
  for (const milestone of legacy.payoutMilestones) milestone.pofFileIds = ["file_drop"];
  const store = { claims: [], issues: [], settings: defaultOperationalSettings(), orders: [escrow, legacy] };

  // The client's "everything is fine" closes the window on an escrow order ...
  confirmIssueWindow(store, escrow, { id: "client-a", role: "client" }, AT);
  assert.equal(escrow.state, "completed");
  assert.equal(escrow.payoutMilestones.some((m) => m.status === "released"), false);
  // ... and the clock closes the legacy one, releasing its retention as sold.
  assert.equal(expireIssueWindows(store, AT), true);
  assert.equal(legacy.state, "completed");
  assert.equal(legacy.payoutMilestones.find((m) => m.code === "retention").status, "released");

  // A legacy order never takes the rider's evidence as its delivered proof.
  const untouched = { payoutMilestones: createPayoutMilestones(money, { version: 1 }) };
  recordDeliveryProof(untouched, "file_drop");
  assert.equal(untouched.payoutMilestones.find((m) => m.code === "delivered").status, "pending_pof");
});

test("elapsed global issue window completes an already settled order", () => {
  const money = plan();
  const milestones = createPayoutMilestones(money);
  for (const milestone of milestones) milestone.status = "released";
  const store = {
    claims: [],
    settings: defaultOperationalSettings(),
    orders: [
      {
        id: "ord-expired",
        state: "issue_window_open",
        payoutHold: false,
        issueWindowExpiresAt: "2026-08-10T11:59:59.000Z",
        payoutMilestones: milestones,
        timeline: [],
      },
    ],
  };

  assert.equal(expireIssueWindows(store, AT), true);
  assert.equal(store.orders[0].state, "completed");
  assert.equal(store.orders[0].payoutMilestones.every((milestone) => milestone.status === "released"), true);
  assert.equal(expireIssueWindows(store, AT), false);
});

test("client confirmation closes the issue window now, the same way expiry would", () => {
  const money = plan();
  const milestones = createPayoutMilestones(money);
  for (const milestone of milestones) milestone.status = "released";
  const order = {
    id: "ord-fine",
    clientId: "client-a",
    state: "issue_window_open",
    payoutHold: false,
    issueWindowExpiresAt: "2026-08-11T12:00:00.000Z",
    payoutMilestones: milestones,
    timeline: [],
  };
  const store = { claims: [], issues: [], settings: defaultOperationalSettings(), orders: [order] };

  assert.equal(confirmIssueWindow(store, order, { id: "client-a", role: "client" }, AT), order);
  assert.equal(order.state, "completed");
  assert.equal(order.updatedAt, AT);
  assert.equal(order.timeline[0].by, "client-a");
  assert.match(order.timeline[0].note, /no problems/);
  assert.equal(order.payoutMilestones.every((milestone) => milestone.status === "released"), true);
  // Already closed: the clock has nothing left to do, and a second confirm is refused.
  assert.equal(expireIssueWindows(store, "2026-08-12T00:00:00.000Z"), false);
  expectDomainError(
    () => confirmIssueWindow(store, order, { id: "client-a", role: "client" }, AT),
    409,
    "issue_window_not_open",
  );
});

test("a client with a report open cannot call the job clean", () => {
  const order = {
    id: "ord-held",
    clientId: "client-a",
    state: "issue_window_open",
    payoutHold: true,
    issueWindowExpiresAt: "2026-08-11T12:00:00.000Z",
    payoutMilestones: [],
    timeline: [],
  };
  const store = {
    claims: [{ orderId: "ord-held", status: "payout_held" }],
    issues: [{ id: "iss-1", orderId: "ord-held", status: "open" }],
    orders: [order],
  };

  expectDomainError(
    () => confirmIssueWindow(store, order, { id: "client-a", role: "client" }, AT),
    409,
    "issue_open",
  );
  assert.equal(order.state, "issue_window_open");
});

test("publicOrderFor fills specification from checkout line items", () => {
  const order = {
    id: "ord_line",
    clientId: "client-a",
    supplierId: null,
    state: "needs_qa",
    dropoff: { lat: 7.19, lng: 125.46, label: "12 Bara, Barangay, Davao City" },
    timeline: [],
  };
  const store = {
    orderLineItems: [
      {
        id: "cline_1",
        orderId: "ord_line",
        itemNameSnapshot: "Flyers",
        quantity: 2,
        pricingUnitSnapshot: "per_package",
        packageQtySnapshot: 100,
        structuredSpecSnapshot: { size: "A4", material: "matte_150gsm", finish: "lamination" },
        artworkFileId: "file_art",
        mockupFileId: "file_mock",
        sortOrder: 0,
      },
    ],
    files: [
      { fileId: "file_art", originalFilename: "flyer.jpeg", purpose: "artwork", state: "ready" },
      { fileId: "file_mock", originalFilename: "mockup.png", purpose: "mockup", state: "ready" },
    ],
  };
  const projected = publicOrderFor(order, { id: "client-a", role: "client" }, store);
  assert.equal(projected.title, "Flyers");
  assert.equal(projected.quantity, 2);
  assert.equal(projected.unit, "pack100");
  assert.equal(projected.size, "A4");
  assert.equal(projected.material, "matte_150gsm");
  assert.equal(projected.finish, "lamination");
  assert.equal(projected.address, "12 Bara, Barangay, Davao City");
  assert.deepEqual(projected.artworkFileIds, ["file_art"]);
  assert.deepEqual(projected.mockupFileIds, ["file_mock"]);
  assert.equal(projected.artworkName, "flyer.jpeg");
  assert.equal("quantity" in order, false);
});

test('expiry worker processes a bounded batch and repeats without double closing',()=>{
 const at='2026-09-08T01:00:00.000Z';const store={orders:Array.from({length:3},(_,i)=>({id:`bounded_${i}`,state:'issue_window_open',issueWindowExpiresAt:'2026-09-08T00:00:00.000Z',payoutHold:false,timeline:[],payoutMilestones:[]})),claims:[]};
 assert.equal(expireIssueWindows(store,at,{limit:2}),true);
 assert.equal(store.orders.filter(o=>o.state==='completed').length,2);
 assert.equal(expireIssueWindows(store,at,{limit:2}),true);
 assert.equal(store.orders.every(o=>o.timeline.length===1),true);
 assert.equal(expireIssueWindows(store,at,{limit:2}),false);
});


test("production items show every assigned line and options without payment evidence or prices", () => {
  const order = { id: "production-order", clientId: "client", supplierId: "supplier", riderId: "rider", state: "out_for_delivery", payments: { final_online: { status: "pending_confirmation", proofFileId: "receipt" } }, timeline: [] };
  const store = { orderLineItems: [1, 2].map((n) => ({ id: `line-${n}`, orderId: order.id, itemNameSnapshot: `Item ${n}`, quantity: n, pricingUnitSnapshot: "per_area", measurement: { width: 2000, height: 3000 }, structuredSpecSnapshot: { size: "2 × 3 ft", material: "Canvas", finish: "None", measureUnit: "ft", privateData: { reference: "secret" } }, artworkFileId: `art-${n}`, mockupFileId: `mock-${n}`, baseUnitPriceMinor: 900, sortOrder: n })), orderLineItemOptions: [{ orderLineItemId: "line-2", groupNameSnapshot: "Sides", optionLabelSnapshot: "Both", priceModifierMinor: 100 }] };
  for (const role of ["client", "supplier", "rider", "ops_admin"]) {
    const projected = publicOrderFor(order, { id: role, role }, store);
    assert.equal(projected.productionItems.length, 2);
    assert.deepEqual(projected.productionItems[0].measurement, { widthMilli: 2000, heightMilli: 3000, unit: "ft" });
    assert.deepEqual(projected.productionItems[1].options, [{ groupName: "Sides", label: "Both" }]);
    assert.deepEqual(projected.productionItems[1].structuredSpec, { size: "2 × 3 ft", material: "Canvas", finish: "None" });
    // Operations' QA review reads each line's agreed price; no other party receives one.
    assert.equal(JSON.stringify(projected.productionItems).includes("Minor"), role === "ops_admin");
    if (role === "ops_admin") assert.deepEqual(Object.keys(projected.productionItems[0]).filter((key) => key.endsWith("Minor")), ["effectiveUnitPriceMinor", "lineSubtotalMinor"]);
    assert.equal(projected.payments.final_online.proofFileId, ["client", "ops_admin"].includes(role) ? "receipt" : undefined);
  }
  assert.deepEqual(publicOrderFor(order, { id: "unassigned", role: "rider" }, store).productionItems, []);
  assert.equal(order.payments.final_online.proofFileId, "receipt");
});


test("assigned riders get a true marker on confirmed product lines and unchanged rows elsewhere", () => {
  const order = { id: "marked", clientId: "client", supplierId: "shop", riderId: "rider", state: "rider_assigned", timeline: [] };
  const rider = { id: "rider", role: "rider" };
  const selection = {
    productId: "prod_private", version: 7, name: "Private product name", mode: "each", quantity: 25,
    choices: [{ id: "choice_private", group: "Size", name: "2XL" }], cellId: "cell_private", rush: true,
    supplierServiceId: "service_private", priceMinor: 12345,
  };
  const line = (id, spec, extra = {}) => ({
    id, orderId: order.id, itemNameSnapshot: id, quantity: 1, pricingUnitSnapshot: "whole_job",
    packageQtySnapshot: null, structuredSpecSnapshot: spec, effectiveUnitPriceMinor: 12345, lineSubtotalMinor: 12345, ...extra,
  });
  const product = (productSelection) => ({ quoteRequestId: "qreq_1", quoteOption: "A", productSelection });
  const read = (lines, user = rider, source = order) => publicOrderFor(source, user, { orderLineItems: lines });
  const marker = (item, source) => {
    const [row] = read([item], rider, source).productionItems;
    return Object.hasOwn(row, "confirmedProduct") ? row.confirmedProduct : "absent";
  };

  // Every selection mode a client can confirm, on already-stored orders too.
  for (const mode of ["each", "table", "pack", "area", "length", "unit", "job", "ask"]) {
    assert.equal(marker(line(mode, product({ ...selection, mode, ...(mode === "pack" ? { packQty: 100 } : {}) }))), true, mode);
  }

  // whole_job is shared with lines that are not products.
  const scan = { ...order, orderType: "scan_copy", scanCopy: { originalPages: 12, copies: 2 } };
  assert.equal(marker(line("scan", {}), scan), "absent");
  assert.equal(marker(line("listing", { size: "A4" }, { sourceCatalogItemId: "item" })), "absent");
  assert.equal(marker(line("older_quote", { quoteRequestId: "qreq_old", size: "A4" }, { quantity: 25 })), "absent");

  // A selection without its server-owned quote, or on another unit, is not trusted.
  assert.equal(marker(line("no_quote", { productSelection: selection })), "absent");
  assert.equal(marker(line("bad_quote", { quoteRequestId: "other", productSelection: selection })), "absent");
  assert.equal(marker(line("per_unit", product(selection), { pricingUnitSnapshot: "per_unit" })), "absent");
  assert.equal(marker(line("no_unit", product(selection), { pricingUnitSnapshot: undefined })), "absent");
  assert.equal(marker(line("no_spec", undefined)), "absent");
  for (const bad of [null, true, "yes", [], {}, { ...selection, quantity: 0 }, { ...selection, mode: "new" },
    { ...selection, productId: "item_1" }, { ...selection, version: null }, { ...selection, choices: null }]) {
    assert.equal(marker(line("bad", product(bad))), "absent", JSON.stringify(bad));
  }

  // One bad line blocks the order's count but does not relabel the good ones.
  const mixed = read([line("a_product", product(selection)), line("b_bad", product(null)), line("c_regular", {})]);
  assert.deepEqual(mixed.productionItems.map((item) => ["confirmedProduct" in item, item.confirmedProduct]), [[true, true], [false, undefined], [false, undefined]]);
  assert.equal(mixed.pickupCountItems, null);

  // The marker is the only thing it adds: a regular row has the keys it always had.
  const keys = (row) => Object.keys(row).filter((key) => key !== "confirmedProduct");
  assert.deepEqual(Object.keys(mixed.productionItems[2]), keys(mixed.productionItems[0]));

  // The marker adds one boolean and none of the selection's private values.
  const [item] = read([line("shirts", product(selection))]).productionItems;
  assert.equal(item.pricingUnit, "whole_job");
  assert.equal(item.quantity, 1);
  assert.equal("productSelection" in item, false);
  assert.doesNotMatch(JSON.stringify(item), /_private|Private product|qreq_|Minor|12345|"rush"|"version"/);

  // Other roles and unassigned riders see no marker.
  for (const user of [{ id: "client", role: "client" }, { id: "shop", role: "supplier" }, { id: "ops", role: "ops_admin" }, { id: "super", role: "super_admin" }]) {
    const [other] = read([line("shirts", product(selection))], user).productionItems;
    assert.equal(other.id, "shirts");
    assert.equal("confirmedProduct" in other, false, user.role);
  }
  assert.deepEqual(read([line("shirts", product(selection))], { id: "other", role: "rider" }).productionItems, []);
  const jobs = [{ id: "mine", orderId: order.id, riderId: "rider" }, { id: "theirs", orderId: order.id, riderId: "other" }];
  const split = publicOrderFor(order, rider, { orderJobs: jobs, orderLineItems: [
    line("mine_line", product(selection), { jobId: "mine" }), line("their_line", product(selection), { jobId: "theirs" })] });
  assert.deepEqual(split.productionItems.map(({ id, confirmedProduct }) => [id, confirmedProduct]), [["mine_line", true]]);
});

test("client production items expose only the stored subcategory for reorder", () => {
  const order = { id: "reorder", clientId: "client", supplierId: "supplier", riderId: "rider", timeline: [] };
  const store = {
    catalogItems: [{ id: "listing", subcategoryCode: "brochures" }],
    orderLineItems: [{ id: "line", orderId: order.id, sourceCatalogItemId: "listing", quantity: 2,
      artworkGuidance: { subcategoryCode: "flyers" } }],
    orderLineItemOptions: [{ orderLineItemId: "line", groupNameSnapshot: "Size", optionLabelSnapshot: "A4" }],
  };
  const before = structuredClone({ order, store });
  const item = publicOrderFor(order, { id: "client", role: "client" }, store).productionItems[0];
  assert.equal(item.subcategoryCode, "flyers");
  assert.deepEqual(item.options, [{ groupName: "Size", label: "A4" }]);
  for (const role of ["supplier", "rider", "ops_admin", "super_admin"]) {
    assert.equal(Object.hasOwn(publicOrderFor(order, { id: role, role }, store).productionItems[0], "subcategoryCode"), false);
  }
  assert.deepEqual(publicOrderFor(order, { id: "another-client", role: "client" }, store).productionItems, []);
  assert.deepEqual({ order, store }, before);
});

test("client production items without a stored subcategory return null without guessing", () => {
  const order = { id: "legacy", clientId: "client", productId: "flyers", timeline: [] };
  const store = {
    catalogItems: [{ id: "listing", subcategoryCode: "flyers" }],
    orderLineItems: [undefined, null, {}, { subcategoryCode: null }, { subcategoryCode: 42 }]
      .map((artworkGuidance, index) => ({ id: `line-${index}`, orderId: order.id, sourceCatalogItemId: "listing",
        quantity: 1, artworkGuidance })),
  };
  const items = publicOrderFor(order, { id: "client", role: "client" }, store).productionItems;
  assert.equal(items.length, 5);
  assert.deepEqual(items.map(item => item.subcategoryCode), [null, null, null, null, null]);
  assert.deepEqual(publicOrderFor(order, { id: "client", role: "client" }).productionItems, []);
});

test("production line visibility follows jobs ahead of legacy primary party ids", () => {
  const order = { id: "mixed", clientId: "client", supplierId: "supplier-a", riderId: "rider-a", timeline: [] };
  const store = {
    orderJobs: ["a", "b"].map((key) => ({ id: `job-${key}`, orderId: order.id, supplierId: `supplier-${key}`, riderId: `rider-${key}` })),
    orderLineItems: ["a", "b"].map((key) => ({ id: `line-${key}`, orderId: order.id, jobId: `job-${key}`, quantity: 1 })),
  };
  for (const role of ["supplier", "rider"]) for (const key of ["a", "b"]) {
    assert.deepEqual(publicOrderFor(order, { role, id: `${role}-${key}` }, store).productionItems.map((line) => line.id), [`line-${key}`]);
  }
  assert.equal(publicOrderFor(order, { role: "client", id: "client" }, store).productionItems.length, 2);
});

test("delivery split snapshots the rider rate and rounds half-up with an exact remainder", () => {
  for (const [feeMinor, rate, payout, share] of [
    [2500, 8500, 2125, 375], [10, 8500, 9, 1], [3, 8500, 3, 0],
    [0, 8500, 0, 0], [99, 0, 0, 99], [99, 10000, 99, 0],
  ]) {
    const settings = { ...defaultOperationalSettings(), riderCommissionBps: rate,
      deliveryFeeBands: defaultOperationalSettings().deliveryFeeBands.map((band, i) => i === 0 ? { ...band, feeMinor } : band) };
    const money = plan({ settings });
    settings.riderCommissionBps = 1000;
    assert.equal(money.riderCommissionBps, rate);
    assert.equal(money.riderPayoutMinor, payout);
    assert.equal(money.platformDeliveryShareMinor, share);
    assert.equal(money.riderPayoutMinor + money.platformDeliveryShareMinor, feeMinor);
  }
  assert.equal(plan().riderCommissionBps, 8000);
});

test("rider commission setting rejects coerced and out-of-range rates", () => {
  for (const riderCommissionBps of [null, "8500", -1, 10001, 85.5, true]) {
    expectDomainError(() => validateOperationalSettings({ ...defaultOperationalSettings(), riderCommissionBps }),
      400, "invalid_rider_commission_rate");
  }
});

test("dispatch and ops expose delivery earnings while client and supplier omit the split", () => {
  const order = { id: "split", clientId: "client", supplierId: "supplier", ...plan() };
  for (const role of ["rider", "ops_admin", "super_admin"]) {
    const projected = publicOrderFor(order, { id: role, role });
    assert.equal(projected.riderPayoutMinor, 7120);
    assert.equal(projected.platformDeliveryShareMinor, 1780);
    assert.equal(projected.riderCommissionBps, 8000);
  }
  for (const role of ["client", "supplier"]) {
    const projected = publicOrderFor(order, { id: role, role });
    assert.equal(projected.riderPayoutMinor, undefined);
    assert.equal(projected.platformDeliveryShareMinor, undefined);
    assert.equal(projected.riderCommissionBps, undefined);
    assert.equal(projected.deliveryFeeMinor, 8900);
  }
});

test("finance counts GRIDGO delivery revenue only from confirmed collection", () => {
  const order = { ...plan(), ...createPaymentSchedule(plan()), commercialCommittedAt: AT, state: "delivered" };
  assert.equal(moneyReportingForOrder(order).platformRevenue.billedMinor, 11780);
  assert.equal(moneyReportingForOrder(order).platformRevenue.collectedMinor, 0);
  order.payments.final_online.status = "confirmed";
  assert.equal(moneyReportingForOrder(order).platformRevenue.collectedMinor, 1780);
  assert.equal(moneyReportingForOrder(order).platformRevenue.recognizedMinor, 1780);
  assert.equal(moneyReportingForOrder(order).deliverySettlement.riderPayoutMinor, 7120);
  // The 75/25 plan collects delivery in both installments. Round cumulatively:
  // 8 paid centavos at 85% -> 7 rider, 1 platform; all 10 -> 9 rider, 1 platform.
  Object.assign(order, { deliveryFeeMinor: 10, riderCommissionBps: 8500, paymentAllocations: [
    { paymentCode: "initial", component: "delivery_pass_through", amountMinor: 8 },
    { paymentCode: "final_online", component: "delivery_pass_through", amountMinor: 2 },
  ] });
  order.payments.initial.status = "confirmed";
  order.payments.final_online.status = "not_submitted";
  assert.equal(moneyReportingForOrder(order).deliverySettlement.platformCollectedMinor, 1);
  order.payments.final_online.status = "confirmed";
  const full = moneyReportingForOrder(order).deliverySettlement;
  assert.equal(full.platformCollectedMinor, 1);
  assert.equal(full.riderCollectedMinor, 9);
});

test("delivery split stays exact at the largest API-safe amount", () => {
  assert.deepEqual(deliverySplit(Number.MAX_SAFE_INTEGER, 8500), {
    riderCommissionBps: 8500, riderPayoutMinor: 7656119366529842, platformDeliveryShareMinor: 1351079888211149,
  });
});


test("finance includes the final service-fee allocation of a 75/25 checkout", () => {
  const order = { ...plan(), commercialCommittedAt: AT, state: "delivered",
    payments: { initial: { status: "confirmed" }, final_online: { status: "not_submitted" } },
    paymentAllocations: [
      { paymentCode: "initial", component: "service_fee", amountMinor: 7500 },
      { paymentCode: "final_online", component: "service_fee", amountMinor: 2500 },
    ],
  };
  assert.equal(moneyReportingForOrder(order).platformRevenue.collectedMinor, 7500);
  order.payments.final_online.status = "confirmed";
  assert.equal(moneyReportingForOrder(order).platformRevenue.collectedMinor, 10000);
  assert.equal(moneyReportingForOrder(order).platformRevenue.recognizedMinor, 10000);
});


test("counter quantities come from ordered snapshots, including pieces in packages and legacy orders", () => {
  const order = { id: "order_count", supplierId: "shop", riderId: "rider", quantity: 999 };
  const store = { orderLineItems: [
    { id: "packs", orderId: order.id, quantity: 2, pricingUnitSnapshot: "per_package", packageQtySnapshot: 100, itemNameSnapshot: "Flyers", sortOrder: 0 },
    { id: "copies", orderId: order.id, quantity: 3, pricingUnitSnapshot: "per_page", measurement: { pages: 48 }, itemNameSnapshot: "Thesis", sortOrder: 1 },
    { id: "foreign", orderId: "another_order", quantity: 1000 },
  ] };
  for (const user of [{ id: "rider", role: "rider" }, { id: "shop", role: "supplier" }, { role: "ops_admin" }, { role: "super_admin" }]) {
    assert.deepEqual(publicOrderFor(order, user, store).pickupCountItems, [
      { lineItemId: "packs", itemName: "Flyers", expectedQuantity: 200 },
      { lineItemId: "copies", itemName: "Thesis", expectedQuantity: 3 },
    ]);
  }
  assert.deepEqual(publicOrderFor({ id: "legacy", quantity: 5, title: "Banner" }, { role: "ops_admin" }, {}).pickupCountItems,
    [{ lineItemId: null, itemName: "Banner", expectedQuantity: 5 }]);
  assert.equal(publicOrderFor({ id: "unknown" }, { role: "ops_admin" }, {}).pickupCountItems, null);
  store.orderLineItems[0].packageQtySnapshot = null;
  assert.equal(publicOrderFor(order, { role: "ops_admin" }, store).pickupCountItems, null);
  store.orderLineItems[0].packageQtySnapshot = Number.MAX_SAFE_INTEGER;
  assert.equal(publicOrderFor(order, { role: "ops_admin" }, store).pickupCountItems, null);
});

test("preview product counter counts use confirmed productSelection quantity and packQty, fail closed on invalid snapshots, and preserve ordinary and historical records", () => {
  const previewLine = (id, name, selection, sortOrder = 0) => ({
    id, orderId: "order_preview", quantity: 1, pricingUnitSnapshot: "whole_job", packageQtySnapshot: null,
    itemNameSnapshot: name, sortOrder,
    structuredSpecSnapshot: { quoteRequestId: "qreq_1", quoteOption: "A", productSelection: selection },
  });
  const baseSelection = { productId: "prod_1", version: 1, name: "Shirts", choices: [{ id: "s", group: "Size", name: "2XL" }] };
  const historicalCounts = [{ lineItemId: "shirts", expectedQuantity: 1, countedQuantity: 1 }];
  const order = {
    id: "order_preview", clientId: "client", supplierId: "shop", riderId: "rider", quantity: 1,
    pickupChecklist: { status: "passed", counts: structuredClone(historicalCounts) },
  };
  const store = {
    orderLineItems: [
      previewLine("shirts", "Shirts", { ...baseSelection, mode: "each", quantity: 25 }, 0),
      previewLine("packs", "Stickers", { ...baseSelection, name: "Stickers", mode: "pack", quantity: 3, packQty: 100 }, 1),
      previewLine("ask", "Custom", { ...baseSelection, name: "Custom", mode: "ask", quantity: 5 }, 2),
      previewLine("area", "Tarpaulin", { ...baseSelection, name: "Tarpaulin", mode: "area", quantity: 4, widthMilli: 4000, heightMilli: 6000, unit: "foot" }, 3),
      previewLine("length", "Banner", { ...baseSelection, name: "Banner", mode: "length", quantity: 3, lengthMilli: 2500, unit: "metre" }, 4),
      previewLine("table", "Flyers", { ...baseSelection, name: "Flyers", mode: "table", quantity: 10, cellId: "c1", size: "A5", material: "Matte" }, 5),
      // Non-pack mode must ignore any packQty field.
      previewLine("nonpack", "Cards", { ...baseSelection, name: "Cards", mode: "each", quantity: 25, packQty: 100 }, 6),
    ],
  };
  const expected = [
    { lineItemId: "shirts", itemName: "Shirts", expectedQuantity: 25 },
    { lineItemId: "packs", itemName: "Stickers", expectedQuantity: 300 },
    { lineItemId: "ask", itemName: "Custom", expectedQuantity: 5 },
    { lineItemId: "area", itemName: "Tarpaulin", expectedQuantity: 4 },
    { lineItemId: "length", itemName: "Banner", expectedQuantity: 3 },
    { lineItemId: "table", itemName: "Flyers", expectedQuantity: 10 },
    { lineItemId: "nonpack", itemName: "Cards", expectedQuantity: 25 },
  ];
  for (const user of [{ id: "rider", role: "rider" }, { id: "shop", role: "supplier" }, { role: "ops_admin" }, { role: "super_admin" }]) {
    const view = publicOrderFor(order, user, store);
    assert.deepEqual(view.pickupCountItems, expected, user.role);
    assert.deepEqual(view.pickupChecklist.counts, historicalCounts);
  }
  // Client access is never expanded to pickupCountItems; historical counts are never mutated.
  assert.equal(publicOrderFor(order, { id: "client", role: "client" }, store).pickupCountItems, undefined);
  assert.deepEqual(order.pickupChecklist.counts, historicalCounts);

  // Ordinary lines (including untrusted productSelection without preview quoteRequestId, or ordinary quote without productSelection) keep ordinary quantity.
  const ordinaryOrder = { id: "order_ordinary", supplierId: "shop", riderId: "rider" };
  const ordinaryStore = {
    orderLineItems: [
      { id: "spoof_unit", orderId: ordinaryOrder.id, quantity: 2, pricingUnitSnapshot: "per_unit", itemNameSnapshot: "Flyers", sortOrder: 0,
        structuredSpecSnapshot: { productSelection: { ...baseSelection, mode: "each", quantity: 99 } } },
      { id: "spoof_job", orderId: ordinaryOrder.id, quantity: 1, pricingUnitSnapshot: "whole_job", itemNameSnapshot: "Job", sortOrder: 1,
        structuredSpecSnapshot: { productSelection: { ...baseSelection, mode: "each", quantity: 99 } } },
      { id: "ordinary_quote", orderId: ordinaryOrder.id, quantity: 7, pricingUnitSnapshot: "whole_job", itemNameSnapshot: "Quote", sortOrder: 2,
        structuredSpecSnapshot: { quoteRequestId: "qreq_ordinary", size: "A4" } },
    ],
  };
  assert.deepEqual(publicOrderFor(ordinaryOrder, { id: "rider", role: "rider" }, ordinaryStore).pickupCountItems, [
    { lineItemId: "spoof_unit", itemName: "Flyers", expectedQuantity: 2 },
    { lineItemId: "spoof_job", itemName: "Job", expectedQuantity: 1 },
    { lineItemId: "ordinary_quote", itemName: "Quote", expectedQuantity: 7 },
  ]);

  // Malformed preview snapshots fail closed (pickupCountItems: null), never falling back to whole_job line.quantity = 1.
  for (const badSelection of [
    null,
    { ...baseSelection, mode: "each", quantity: 0 },
    { ...baseSelection, mode: "each", quantity: -5 },
    { ...baseSelection, mode: "each", quantity: 2.5 },
    { ...baseSelection, mode: "pack", quantity: 3, packQty: null },
    { ...baseSelection, mode: "pack", quantity: 3, packQty: 1 },
    { ...baseSelection, mode: "pack", quantity: 2, packQty: Number.MAX_SAFE_INTEGER },
  ]) {
    const badStore = { orderLineItems: [previewLine("bad", "Shirts", badSelection)] };
    assert.equal(publicOrderFor(order, { id: "rider", role: "rider" }, badStore).pickupCountItems, null, JSON.stringify(badSelection));
    assert.deepEqual(cargoSummaryFor(badStore, order), {
      lines: [{ lineItemId: "bad", description: "Shirts", quantity: null }],
      totalQuantity: null,
    }, JSON.stringify(badSelection));
  }

  // Dispatch cargoSummary uses checkout quantities and structured packageQty (pack count for pack/per_package, not expanded).
  assert.deepEqual(cargoSummaryFor(store, order), {
    lines: [
      { lineItemId: "shirts", description: "Shirts", quantity: 25 },
      { lineItemId: "packs", description: "Stickers (packs of 100)", quantity: 3, packageQty: 100 },
      { lineItemId: "ask", description: "Custom", quantity: 5 },
      { lineItemId: "area", description: "Tarpaulin", quantity: 4 },
      { lineItemId: "length", description: "Banner", quantity: 3 },
      { lineItemId: "table", description: "Flyers", quantity: 10 },
      { lineItemId: "nonpack", description: "Cards", quantity: 25 },
    ],
    totalQuantity: 75,
  });
  const regularPackOrder = { id: "order_reg_pack", supplierId: "shop", riderId: "rider" };
  const regularPackStore = {
    orderLineItems: [
      { id: "reg_packs", orderId: regularPackOrder.id, quantity: 10, pricingUnitSnapshot: "per_package", packageQtySnapshot: 100, itemNameSnapshot: "Flyers", sortOrder: 0 },
    ],
  };
  assert.deepEqual(cargoSummaryFor(regularPackStore, regularPackOrder), {
    lines: [{ lineItemId: "reg_packs", description: "Flyers", quantity: 10, packageQty: 100 }],
    totalQuantity: 10,
  });
  assert.deepEqual(publicOrderFor(regularPackOrder, { id: "rider", role: "rider" }, regularPackStore).pickupCountItems, [
    { lineItemId: "reg_packs", itemName: "Flyers", expectedQuantity: 1000 },
  ]);
  for (const badPackQty of [null, 0, Number.MAX_SAFE_INTEGER]) {
    const badRegPack = {
      orderLineItems: [{ ...regularPackStore.orderLineItems[0], packageQtySnapshot: badPackQty }],
    };
    assert.deepEqual(cargoSummaryFor(badRegPack, regularPackOrder), {
      lines: [{ lineItemId: "reg_packs", description: "Flyers", quantity: null }],
      totalQuantity: null,
    });
  }
  assert.deepEqual(cargoSummaryFor(ordinaryStore, ordinaryOrder), {
    lines: [
      { lineItemId: "spoof_unit", description: "Flyers", quantity: 2 },
      { lineItemId: "spoof_job", description: "Job", quantity: 1 },
      { lineItemId: "ordinary_quote", description: "Quote", quantity: 7 },
    ],
    totalQuantity: 10,
  });
  assert.deepEqual(cargoSummaryFor({}, { id: "legacy", quantity: 5, title: "Banner" }), {
    lines: [{ lineItemId: "legacy", description: "Banner", quantity: 5 }],
    totalQuantity: 5,
  });
});

test("handoff digest binds the recorded counts as well as checks and preserves legacy hashes", () => {
  const checks = [{ code: "quantity_match", passed: true }];
  const counts = [{ lineItemId: "a", expectedQuantity: 2, countedQuantity: 2 }, { lineItemId: "b", expectedQuantity: 1, countedQuantity: 1 }];
  assert.notEqual(checklistDigest("order", checks, counts), checklistDigest("order", checks));
  assert.equal(checklistDigest("order", checks, counts), checklistDigest("order", checks, [...counts].reverse()));
  assert.notEqual(checklistDigest("order", checks, counts), checklistDigest("order", checks, [{ ...counts[0], countedQuantity: 1 }, counts[1]]));
  assert.equal(checklistDigest("order", checks), checklistDigest("order", checks, undefined));
});

test("client and rider order history contains only plain progress, never internal proof or shop money", () => {
  const order = {
    id: "ord-history", clientId: "client", supplierId: "shop", riderId: "rider", state: "payout_released",
    payoutPlanVersion: 2, payoutHold: true, fulfilmentProofFileIds: ["proof"],
    payoutMilestones: [{ code: "production_started", status: "released", pofFileIds: ["proof"] }],
    timeline: [
      { at: "1", state: "production", by: "shop", note: "In production" },
      { at: "2", state: "production", note: "Proof of Fulfilment attached for production_started", milestoneCode: "production_started", fileId: "proof" },
      { at: "3", state: "production", note: "production_started supplier payout milestone released", milestoneCode: "production_started" },
      { at: "4", state: "ready_for_dispatch", note: "Packaging ready; packaging_qc internal event", internal: "secret" },
      { at: "5", state: "completed", note: "retention released" },
      { at: "6", state: "payout_released", note: "Shop paid" },
    ],
  };
  for (const role of ["client", "rider"]) {
    const result = publicOrderFor(order, { id: role, role });
    assert.doesNotMatch(JSON.stringify(result), /payout|milestone|production_started|packaging_qc|retention|internal|fulfilment/i);
    assert.deepEqual(result.timeline, [
      { at: "1", state: "production", note: "In production" },
      { at: "4", state: "ready_for_dispatch", note: "Ready for dispatch" },
      { at: "5", state: "completed", note: "Order completed" },
    ]);
    assert.equal(result.state, "completed");
  }
  assert.deepEqual(publicOrderFor(order, { id: "ops", role: "ops_admin" }).timeline, order.timeline);
  const shopHistory = publicOrderFor(order, { id: "shop", role: "supplier" }).timeline;
  assert.equal(shopHistory.length, order.timeline.length);
  assert.doesNotMatch(JSON.stringify(shopHistory), /production_started|packaging_qc|retention|fileId|milestoneCode/);
  assert.match(shopHistory[2].note, /Start of production/);
});

test("only the owning client gets the latest Operations correction, separate from sanitized history", () => {
  const reason = "Bleed is missing on all four edges";
  const order = {
    id: "correction-order", clientId: "client", supplierId: "shop", riderId: "rider", state: "client_correction",
    correction: { reason: "untrusted stored projection", internal: "secret" },
    timeline: [
      { at: "1", state: "needs_qa", note: "Internal QA note" },
      { at: "2", state: "client_correction", by: "ops", note: "First correction" },
      { at: "3", state: "needs_qa", by: "client", note: "Resubmitted" },
      { at: "4", state: "client_correction", by: "super", note: reason, internal: "secret" },
      { at: "5", state: "client_correction", note: "Payout held: internal claim reason" },
      { at: "6", state: "client_correction", milestoneCode: "printing", note: "Internal milestone" },
    ],
  };
  const original = structuredClone(order);
  for (const state of ["client_correction", "submitted", "needs_qa", "production", "completed"]) {
    const result = publicOrderFor({ ...order, state }, { id: "client", role: "client" });
    assert.deepEqual(result.correction, { reason, requestedAt: "4" });
    assert.equal(result.timeline.at(-1).note, "Artwork needs a change");
    assert.doesNotMatch(JSON.stringify(result), /internal|payout|milestone|untrusted/i);
  }
  for (const reader of [
    { id: "stranger", role: "client" }, { id: "shop", role: "supplier" },
    { id: "rider", role: "rider" }, { id: "ops", role: "ops_admin" }, null,
  ]) {
    const result = publicOrderFor(order, reader);
    assert.equal(Object.hasOwn(result, "correction"), false);
    if (reader?.role === "supplier") {
      assert.deepEqual(result.timeline[2], { at: '3', state: 'needs_qa', note: 'Artwork being checked' });
      assert.equal(result.timeline[3].note, reason, 'shop retains Operations production instructions');
    } else if (reader?.role === "ops_admin") {
      assert.deepEqual(result.timeline, order.timeline, "Operations retain raw audit history");
    } else {
      assert.equal(JSON.stringify(result).includes(reason), false);
    }
  }
  assert.deepEqual(order, original);
});

test("legacy correction history handles missing reasons and never substitutes unrelated notes", () => {
  const project = (timeline) => publicOrderFor(
    { id: "legacy", clientId: "client", state: "client_correction", timeline },
    { id: "client", role: "client" },
  ).correction;
  const qa = { state: "needs_qa" };
  const correction = { state: "client_correction", note: "Please add bleed" };
  assert.deepEqual(project([qa, correction]), { reason: "Please add bleed", requestedAt: null });
  for (const timeline of [undefined, null, [], [correction], [qa, { ...correction, note: undefined }],
    [qa, { ...correction, note: "  " }], [qa, { ...correction, note: { internal: "secret" } }],
    [qa, correction, { state: "needs_qa" }, { state: "client_correction" }],
    [qa, correction, { state: "proof_approval" }, { ...correction, note: "Client rejected proof" }],
  ]) assert.equal(project(timeline), null);
});

test("production photos use ready attached supplier images, including legacy proofs, not PDF or delivery evidence", () => {
  const order = { id: "ord", clientId: "client", supplierId: "shop", state: "production", timeline: [] };
  const file = (fileId, changes = {}) => ({ fileId, ownerId: "shop", state: "ready", purpose: "fulfilment_proof", detectedContentType: "image/jpeg", objectKey: `private/${fileId}`, readyAt: "now", references: [{ type: "order", id: "ord", milestoneCode: "printing" }], ...changes });
  const store = { files: [file("legacy"), file("start", { references: [{ type: "order", id: "ord", milestoneCode: "production_started" }] }), file("pdf", { detectedContentType: "application/pdf" }), file("pending", { state: "pending_upload" }), file("other", { ownerId: "other-shop" }), file("unattached", { references: [] }), file("delivery", { references: [{ type: "order", id: "ord", milestoneCode: "delivered" }] })] };
  const result = publicOrderFor(order, { id: "client", role: "client" }, store);
  assert.deepEqual(result.productionProgress, { status: "photos_available", photos: [
    { fileId: "legacy", contentType: "image/jpeg", at: "now" },
    { fileId: "start", contentType: "image/jpeg", at: "now" },
  ] });
  assert.deepEqual(publicOrderFor(order, { id: "client", role: "client" }, { files: [] }).productionProgress,
    { status: "waiting_for_photo", photos: [] });
  assert.equal(publicOrderFor(order, { id: "stranger", role: "client" }, store).productionProgress, undefined);
});

test("hidden client fee breakdowns cover legacy quotes without changing staff copy or stored money", () => {
  const payments = createPaymentSchedule(plan()).payments;
  const order = {
    id: "order", clientId: "client", supplierId: "shop",
    payments,
    acceptedQuote: { payments },
    pendingQuote: { payments },
    quoteHistory: [{ payments }],
  };
  const original = structuredClone(order);
  for (const visible of [false, true, undefined]) {
    const store = { settings: { serviceFeeVisibleToClient: visible } };
    for (const reader of [
      { id: "client", role: "client" },
      { id: "shop", role: "supplier" },
      { id: "ops", role: "ops_admin" },
      { id: "admin", role: "super_admin" },
    ]) {
      const projected = publicOrderFor(order, reader, store);
      for (const quote of [projected, projected.acceptedQuote, projected.pendingQuote, ...projected.quoteHistory]) {
        assert.equal(quote.payments.initial.amountMinor, payments.initial.amountMinor);
        if (reader.role === "client" && visible === false) {
          assert.equal("componentLines" in quote.payments.initial, false);
          assert.doesNotMatch(JSON.stringify(quote.payments), /service fee/i);
        } else {
          assert.deepEqual(quote.payments.initial.componentLines, payments.initial.componentLines);
        }
      }
    }
  }
  assert.deepEqual(order, original);
});


test("client rider reveal radius defaults to 1 km and requires positive whole meters", () => {
  assert.equal(defaultOperationalSettings().clientRiderLocationRevealDistanceMeters, 1000);
  for (const value of [null, "1000", 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expectDomainError(() => validateOperationalSettings({ ...defaultOperationalSettings(), clientRiderLocationRevealDistanceMeters: value }), 400, "invalid_rider_location_reveal_distance");
  }
  const { clientRiderLocationRevealDistanceMeters, ...legacy } = defaultOperationalSettings();
  assert.equal(validateOperationalSettings(legacy), true);
});

test("client rider location is confined to delivery after pickup, independent of distance", () => {
  const order = { fulfillmentMode: 'delivery', state: 'picked_up', riderId: 'rider',
    pickupChecklist: { completedAt: AT }, dropoff: { lat: 0, lng: 0 } };
  const ping = { riderId: 'rider', lat: 50, lng: 50, at: AT };
  assert.equal(clientRiderLocationPing(order, ping, {}), ping, 'legacy fix with a proven handoff remains readable');
  assert.equal(clientRiderLocationPing({ ...order, dropoff: null }, ping, {}), ping);
  for (const state of ['rider_assigned', 'ready_for_dispatch', 'delivered', 'issue_window_open', 'completed', 'cancelled', 'awaiting_collection']) {
    assert.equal(clientRiderLocationPing({ ...order, state }, ping, {}), null);
  }
  assert.equal(clientRiderLocationPing({ ...order, fulfillmentMode: 'pickup' }, ping), null);
  assert.equal(clientRiderLocationPing({ ...order, deliveryEvidence: { recordedAt: AT } }, ping), null);
  assert.equal(clientRiderLocationPing(order, { ...ping, leg: 'pickup' }), null);
  assert.equal(clientRiderLocationPing(order, { ...ping, riderId: 'previous' }), null);
  assert.equal(clientRiderLocationPing(order, { ...ping, at: '2026-08-10T11:59:59.000Z' }), null);
  assert.equal(clientRiderLocationPing({ ...order, pickupChecklist: null }, ping), null);
  assert.equal(clientRiderLocationPing({ ...order, pickupChecklist: null }, { ...ping, leg: 'delivery' }).lat, 50);
  for (const point of [null, { lat: undefined }, { lat: 91, lng: 0 }, { lat: 0, lng: '0' }]) {
    assert.equal(clientRiderLocationPing(order, point && { ...ping, ...point }), null);
  }
});

test('join QR refresh defaults to one minute and accepts only bounded integer seconds', () => {
  assert.equal(defaultOperationalSettings().shopTeamJoinQrRefreshSeconds,60);
  for(const value of [null,'60',0,14,301,60.5]) {
    expectDomainError(()=>validateOperationalSettings({...defaultOperationalSettings(),shopTeamJoinQrRefreshSeconds:value}),400,'invalid_shop_join_qr_refresh');
  }
  for(const value of [15,60,300]) assert.doesNotThrow(()=>validateOperationalSettings({...defaultOperationalSettings(),shopTeamJoinQrRefreshSeconds:value}));
});
