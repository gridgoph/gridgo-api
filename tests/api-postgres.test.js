import { resetDatabase } from './fixtures/reset-database.js';
import { alwaysOpenOperatingHours } from "./helpers/operating-hours.mjs";
import { businessApplication } from "./helpers/client-application.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { freePort } from "./helpers/free-port.mjs";
import path from "node:path";
import { spawn } from "node:child_process";
import os from "node:os";
import pg from "pg";
import { mkdtemp, rm, writeFile } from "node:fs/promises";

import { recordRiderConsent } from "../src/rider-onboarding.js";
import { createDatabase } from "../src/database.js";
import {
  attachRiderDocument,
  invalidateRiderDocumentsForFile,
  markFileDeleted,
} from "../src/attachments.js";
import { createPayoutMilestones } from "../src/operational-model.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { seedReferenceData } from "../src/seed.js";

const DATABASE_URL = process.env.DATABASE_URL;
const ISSUER = "https://casual-crab-9.clerk.accounts.dev";
const AUTHORIZED_PARTY = "http://localhost:19006";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" });
const AT = "2026-08-16T00:00:00.000Z";
const MANILA_YEAR = Number(new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  year: "numeric",
}).format(new Date()));
const LICENSE_EXPIRY = `${MANILA_YEAR + 2}-12-31`;
const REPLACEMENT_LICENSE_EXPIRY = `${MANILA_YEAR + 3}-12-31`;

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
      GRIDGO_BUILD_SHA: "api-postgres-test",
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

async function request(api, pathname, { method = "GET", subject, claims, body, headers = {}, signal } = {}) {
  const response = await fetch(`${api}${pathname}`, {
    method,
    signal,
    headers: {
      ...(subject ? { Authorization: `Bearer ${token(subject, claims)}` } : {}),
      ...(body == null ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

async function loadStoreEventually(database, predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const store = await loadStore(database);
    if (predicate(store)) return store;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the committed PostgreSQL state");
}

/** Sends rawPath exactly as given — fetch would normalize dot segments client-side. */
function rawRequest(api, rawPath, { method = "POST", subject, body } = {}) {
  const { hostname, port } = new URL(api);
  return new Promise((resolve, reject) => {
    const clientRequest = http.request(
      {
        hostname,
        port,
        path: rawPath,
        method,
        headers: {
          ...(subject ? { Authorization: `Bearer ${token(subject)}` } : {}),
          ...(body == null ? {} : { "Content-Type": "application/json" }),
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { text += chunk; });
        response.on("end", () => {
          try {
            resolve({ status: response.statusCode, body: JSON.parse(text) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    clientRequest.on("error", reject);
    clientRequest.end(body == null ? undefined : JSON.stringify(body));
  });
}

function completeRiderDocuments(store, riderId) {
  for (const kind of ['drivers_license', 'drivers_license_back', 'or_cr', 'motorcycle_photo', 'resume']) {
    if (store.riderDocuments.some(d => d.riderId === riderId && d.kind === kind && d.isCurrent !== false)) continue;
    const fileId = `${riderId}_${kind}`;
    store.files.push({ fileId, ownerId: riderId, purpose: 'rider_verification_document', originalFilename: `${kind}.png`,
      declaredContentType: 'image/png', detectedContentType: 'image/png', size: 128, state: 'ready', objectKey: `riders/${fileId}`, references: [], createdAt: AT });
    attachRiderDocument(store, store.files.at(-1), {type: 'rider_document', record: store.users.find(u => u.id === riderId),
      kind, ...(kind === 'drivers_license' ? {expiresOn: LICENSE_EXPIRY} : {}),
      ...(kind === 'motorcycle_photo' ? {description: 'Blue motorcycle, side view'} : {}), replacedDocuments: []}, { documentId: `document_${fileId}`, at: AT });
  }
  const c = store.approvalCases.find(c => c.userId === riderId && c.kind === 'rider');
  recordRiderConsent(c, {accepted: true, version: 1}, AT);
}

async function clearAndFixture(database, { moneyModelVersion = 1 } = {}) {
  await resetDatabase(database, `TRUNCATE
    administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
    issues, claims, credit_ledger, credit_accounts, file_references, files,
    payout_milestones, order_payments, order_line_item_options, order_line_items, orders,
    supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media, supplier_payout_accounts, supplier_catalog_item_file_formats,
    supplier_catalog_options, supplier_catalog_option_groups, supplier_catalog_items,
    supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
    listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
    zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
    taxonomy_category_aliases, taxonomy_categories, catalog_products, users,
    platform_settings RESTART IDENTITY CASCADE`);
  await seedReferenceData(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    delete store.settings.serviceFeeSchedule; // Legacy flat-fee integration coverage.
    store.settings.operatingHours = alwaysOpenOperatingHours();
    store.users.push(
      { id: "user_client", clerkUserId: "clerk_client", email: "client@gridgo.test", name: "Client", role: "client", accountType: "individual", createdAt: AT },
      { id: "user_supplier", clerkUserId: "clerk_supplier", email: "supplier@gridgo.test", name: "Supplier", role: "supplier", supplierName: "Print Shop", verificationStatus: "approved", shop: { lat: 7.064, lng: 125.6085, label: "Davao Shop" }, createdAt: AT },
      { id: "user_rider", clerkUserId: "clerk_rider", email: "rider@gridgo.test", name: "Rider", role: "rider", verificationStatus: "approved", createdAt: AT },
      { id: "user_ops", clerkUserId: "clerk_ops", email: "ops@gridgo.test", name: "Ops", role: "ops_admin", createdAt: AT },
      { id: "user_super", clerkUserId: "clerk_super", email: "super@gridgo.test", name: "Super", role: "super_admin", createdAt: AT },
      { id: "user_promote", clerkUserId: "clerk_promote", email: "promote@gridgo.test", name: "Promote", role: "client", accountType: "individual", createdAt: AT },
    );
    store.userRoleMemberships.push(
      { userId: "user_client", role: "client", createdAt: AT },
      { userId: "user_supplier", role: "supplier", createdAt: AT },
      { userId: "user_rider", role: "rider", createdAt: AT },
      { userId: "user_ops", role: "ops_admin", createdAt: AT },
      { userId: "user_super", role: "super_admin", createdAt: AT },
      { userId: "user_promote", role: "client", createdAt: AT },
    );
    store.clientProfiles.push(
      { userId: "user_client", clientKind: "personal", updatedAt: AT },
      { userId: "user_promote", clientKind: "personal", updatedAt: AT },
    );
    store.supplierProfiles.push({
      userId: "user_supplier", shopName: "Print Shop", contactName: "Supplier",
      shop: { lat: 7.064, lng: 125.6085, label: "Davao Shop" },
      pickupAvailable: false, updatedAt: AT,
    });
    store.riderProfiles.push({
      userId: "user_rider", vehicleType: "motorcycle", plateNumber: "GRIDGO-1", updatedAt: AT,
    });
    store.approvalCases.push(
      {
        id: "case_supplier", userId: "user_supplier", kind: "supplier", status: "approved",
        version: 1, applicationRevision: 1, submittedAt: AT, decidedAt: AT,
        createdAt: AT, updatedAt: AT,
      },
      {
        id: "case_rider", userId: "user_rider", kind: "rider", status: "approved",
        version: 1, applicationRevision: 1, submittedAt: AT, decidedAt: AT,
        createdAt: AT, updatedAt: AT,
      },
    );
    store.supplierServices.push({
      id: "svc_banner", supplierId: "user_supplier", categoryCode: "marketing_collateral",
      materialCodes: ["tarpaulin_13oz"], finishCodes: ["none"], productFamilyIds: ["banner"],
      qtyMin: 1, qtyMax: 100, pricingBasis: "per_sqm", referenceRateMinor: 100000,
      turnaroundHours: 24, capacityDaily: 20, capacityWeekly: 100, zones: ["davao_central"],
      state: "live", verifiedAt: AT, verifiedBy: "user_ops", createdAt: AT, updatedAt: AT,
    });
    const milestones = [
      ["printing", 50, 50000],
      ["packaging_qc", 15, 15000],
      ["delivered", 25, 25000],
      ["retention", 10, 10000],
    ].map(([code, sharePercent, amountMinor]) => ({
      code,
      sharePercent,
      amountMinor,
      status: "released",
      pofFileIds: ["file_pof"],
      releasedAt: AT,
      releasedBy: "user_ops",
    }));
    for (const milestone of milestones) {
      milestone.status = "released";
    }
    milestones[0].status = "pof_attached";
    milestones[0].releasedAt = null;
    milestones[0].releasedBy = null;
    store.orders.push({
      id: "ord_payout", clientId: "user_client", supplierId: "user_supplier", riderId: null,
      productId: "prod_tarpaulin", state: "completed", zone: "davao_central",
      supplierSubtotalMinor: 100000, subtotalMinor: 100000, serviceFeeRateBps: 1000, serviceFeeMinor: 10000,
      deliveryFeeMinor: 2500, totalMinor: 112500, fulfillmentMode: "delivery", paymentPlan: "delivery_online",
      quoteVersion: 1, supplierDownpaymentRateBps: null, onlineDueMinor: 112500, directStoreDueMinor: 0,
      supplierPlatformPayoutMinor: 100000, commercialCommittedAt: AT, moneyModelVersion,
      payoutHold: false, pickup: { lat: 7.064, lng: 125.6085, label: "Davao Shop" },
      dropoff: { lat: 7.08, lng: 125.62, label: "Client" }, payments: {
        initial: { amountMinor: 84375, method: "qr_manual", status: "confirmed" },
        final_online: { amountMinor: 28125, method: "qr_manual", status: "confirmed" },
      }, paymentAllocations: [
        { paymentCode: "initial", component: "service_fee", amountMinor: 10000 },
        { paymentCode: "initial", component: "supplier_principal", amountMinor: 74375 },
        { paymentCode: "final_online", component: "supplier_principal", amountMinor: 25625 },
        { paymentCode: "final_online", component: "delivery_pass_through", amountMinor: 2500 },
      ], payoutMilestones: milestones, timeline: [], createdAt: AT, updatedAt: AT,
    });
    store.orders.push({
      id: "ord_expired", clientId: "user_client", supplierId: null, riderId: null,
      productId: "prod_tarpaulin", state: "issue_window_open", zone: "davao_central",
      payoutHold: false, pickup: null,
      dropoff: { lat: 7.08, lng: 125.62, label: "Client" }, payments: {}, payoutMilestones: [],
      issueWindowOpenedAt: "2020-01-01T00:00:00.000Z",
      issueWindowExpiresAt: "2020-01-02T00:00:00.000Z",
      timeline: [], createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z",
    });
    store.files.push({ fileId: "file_pof", ownerId: "user_supplier", purpose: "fulfilment_proof", originalFilename: "proof.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 100, state: "ready", objectKey: "proof/file_pof.jpg", references: [{ type: "order", id: "ord_payout", field: "fulfilmentProofFileIds", milestoneCode: "printing" }], createdAt: AT, readyAt: AT });
    store.files.push({ ...structuredClone(store.files.at(-1)), fileId: "file_packing", purpose: "packing_photo", objectKey: "packing/photo.jpg", references: [{ type: "order", id: "ord_payout", field: "packingPhotoFileIds" }] });
    const riderLicense = {
      fileId: "file_rider_license_fixture",
      ownerId: "user_rider",
      purpose: "rider_verification_document",
      originalFilename: "license.png",
      declaredContentType: "image/png",
      detectedContentType: "image/png",
      size: 128,
      state: "ready",
      objectKey: "rider_verification_document/fixture-license.png",
      references: [],
      createdAt: AT,
      readyAt: AT,
    };
    store.files.push(riderLicense);
    attachRiderDocument(store, riderLicense, {
      type: "rider_document",
      record: store.users.find((user) => user.id === "user_rider"),
      kind: "drivers_license",
      expiresOn: LICENSE_EXPIRY,
      replacedDocuments: [],
    }, { documentId: "rdoc_rider_license_fixture", at: AT });
    completeRiderDocuments(store, "user_rider");
    await saveStore(database, store);
  });
}

async function addApprovalDecisionFixtures(database) {
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push(
      {
        id: "user_supplier_pending", clerkUserId: "clerk_supplier_pending",
        email: "pending-supplier@gridgo.test", name: "Pending Supplier", role: "supplier",
        verificationStatus: "pending", createdAt: AT,
      },
      {
        id: "user_supplier_incomplete", clerkUserId: "clerk_supplier_incomplete",
        email: "incomplete-supplier@gridgo.test", name: "Incomplete Supplier", role: "supplier",
        verificationStatus: "pending", createdAt: AT,
      },
      {
        id: "user_rider_intake", clerkUserId: "clerk_rider_intake",
        email: "intake-rider@gridgo.test", name: "Intake Rider", role: "rider",
        verificationStatus: "pending", createdAt: AT,
      },
      {
        id: "user_business_pending", clerkUserId: "clerk_business_pending",
        email: "business@gridgo.test", name: "Business Applicant", role: "client",
        accountType: "business", orgName: "GRIDGO Buyer", createdAt: AT,
      },
    );
    store.userRoleMemberships.push(
      { userId: "user_supplier_pending", role: "supplier", createdAt: AT },
      { userId: "user_supplier_incomplete", role: "supplier", createdAt: AT },
      { userId: "user_rider_intake", role: "rider", createdAt: AT },
      { userId: "user_business_pending", role: "client", createdAt: AT },
    );
    store.supplierProfiles.push(
      {
        userId: "user_supplier_pending", shopName: "Ready Prints", contactName: "Pending Supplier",
        shop: { lat: 7.07, lng: 125.61, label: "Ready Shop" }, pickupAvailable: false, updatedAt: AT,
      },
      {
        userId: "user_supplier_incomplete", shopName: "Draft Prints", contactName: "Incomplete Supplier",
        shop: { lat: 7.08, lng: 125.62, label: "Draft Shop" }, pickupAvailable: false, updatedAt: AT,
      },
    );
    store.riderProfiles.push({
      userId: "user_rider_intake", vehicleType: "motorcycle", plateNumber: "INTAKE-1", updatedAt: AT,
    });
    store.clientProfiles.push({
      userId: "user_business_pending", clientKind: "business",
      businessName: "GRIDGO Buyer", businessNature: "Retail", updatedAt: AT,
    });
    store.approvalCases.push(
      {
        id: "case_supplier_pending", userId: "user_supplier_pending", kind: "supplier", status: "pending",
        version: 1, applicationRevision: 1, submittedAt: "2026-08-15T00:00:00.000Z",
        createdAt: AT, updatedAt: AT,
      },
      {
        id: "case_supplier_incomplete", userId: "user_supplier_incomplete", kind: "supplier", status: "pending",
        version: 1, applicationRevision: 1, submittedAt: "2026-08-15T01:00:00.000Z",
        createdAt: AT, updatedAt: AT,
      },
      {
        id: "case_rider_intake", userId: "user_rider_intake", kind: "rider", status: "pending",
        version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT,
      },
      {
        id: "case_business_pending", userId: "user_business_pending", kind: "business_client", status: "pending",
        version: 1, applicationRevision: 1, submittedAt: "2026-08-15T02:00:00.000Z",
        createdAt: AT, updatedAt: AT,
      },
    );
    store.supplierServices.push(
      {
        id: "svc_pending_complete", supplierId: "user_supplier_pending",
        categoryCode: "marketing_collateral", state: "pending_verification",
        pricingBasis: "per_unit", referenceRateMinor: 2500, turnaroundHours: 24,
        materialCodes: [], finishCodes: [], productFamilyIds: ["business_cards"], zones: [],
        createdAt: AT, updatedAt: AT,
      },
      {
        id: "svc_pending_incomplete", supplierId: "user_supplier_pending",
        categoryCode: "marketing_collateral", state: "pending_verification",
        pricingBasis: "", referenceRateMinor: 2500, turnaroundHours: 24,
        materialCodes: [], finishCodes: [], productFamilyIds: [], zones: [],
        createdAt: AT, updatedAt: AT,
      },
    );
    await saveStore(database, store);
  });
}

test("fixed auth projections authorize every state from memberships and approval cases", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({
      id: "user_no_membership", clerkUserId: "clerk_no_membership",
      email: "nomembership@gridgo.test", name: "No Membership",
      role: "super_admin", createdAt: AT,
    });
    for (const status of ["pending", "rejected", "suspended"]) {
      const userId = `user_supplier_${status}`;
      store.users.push({
        id: userId, clerkUserId: `clerk_supplier_${status}`,
        email: `supplier-${status}@gridgo.test`, name: `Supplier ${status}`,
        role: "supplier", verificationStatus: status, createdAt: AT,
      });
      store.userRoleMemberships.push({ userId, role: "supplier", createdAt: AT });
      store.supplierProfiles.push({
        userId, shopName: `Shop ${status}`, contactName: `Supplier ${status}`,
        shop: { lat: 7.064, lng: 125.6085, label: `Davao ${status}` },
        pickupAvailable: false, updatedAt: AT,
      });
      store.approvalCases.push({
        id: `case_supplier_${status}`, userId, kind: "supplier", status,
        version: 2, applicationRevision: 1, submittedAt: AT,
        ...(status === "rejected" ? { decidedAt: AT, rejectionReason: "Fix the application" } : {}),
        ...(status === "suspended" ? { decidedAt: AT, suspensionReason: "Account review" } : {}),
        createdAt: AT, updatedAt: AT,
      });
    }
    await saveStore(database, store);
  });

  const instance = await startApi();
  try {
    const noMembership = await request(instance.api, "/auth/me", {
      subject: "clerk_no_membership",
      claims: {
        gridgo_role: "super_admin",
        role: "super_admin",
        approvalStatus: "approved",
        public_metadata: { gridgoRole: "super_admin", status: "approved" },
      },
    });
    assert.equal(noMembership.status, 200, JSON.stringify(noMembership.body));
    assert.deepEqual(noMembership.body.memberships, []);
    assert.deepEqual(noMembership.body.approvalCases, []);
    assert.equal((await request(instance.api, "/auth/me/supplier", { subject: "clerk_no_membership" })).body.error, "supplier_account_not_found");
    const noAdmin = await request(instance.api, "/auth/me/admin", {
      subject: "clerk_no_membership", claims: { gridgo_role: "super_admin" },
    });
    assert.equal(noAdmin.status, 403);
    assert.equal(noAdmin.body.error, "membership_required");
    assert.equal(noAdmin.body.requiredRole, "super_admin");
    assert.equal((await request(instance.api, "/users", { subject: "clerk_no_membership" })).status, 403);

    for (const status of ["pending", "approved", "rejected", "suspended"]) {
      const subject = status === "approved" ? "clerk_supplier" : `clerk_supplier_${status}`;
      const projection = await request(instance.api, "/auth/me/supplier", {
        subject,
        ...(status === "pending" ? {
          claims: { approvalStatus: "approved", public_metadata: { status: "approved" } },
        } : {}),
      });
      assert.equal(projection.status, 200, JSON.stringify(projection.body));
      assert.deepEqual(projection.body.membership, { role: "supplier" });
      assert.equal(Object.hasOwn(projection.body.user, "role"), false);
      assert.equal(Object.hasOwn(projection.body.user, "clerkUserId"), false);
      assert.equal(projection.body.supplierProfile.shopName, status === "approved" ? "Print Shop" : `Shop ${status}`);
      assert.equal(projection.body.approvalCase.status, status);
      assert.equal(projection.body.approvalCase.rejectionReason, status === "rejected" ? "Fix the application" : null);
      assert.equal(projection.body.approvalCase.suspensionReason, status === "suspended" ? "Account review" : null);
      assert.equal(projection.body.capabilities.receiveJobOffers, status === "approved");
      assert.equal(projection.body.capabilities.acceptJobs, ["approved", "pending"].includes(status));
      assert.equal(projection.body.capabilities.editCatalogue, status !== "suspended");
      assert.equal(typeof projection.body.readiness.readyForApproval, "boolean");
      assert.ok(Array.isArray(projection.body.readiness.missing));
    }

    const client = await request(instance.api, "/auth/me/client", { subject: "clerk_client" });
    assert.equal(client.status, 200, JSON.stringify(client.body));
    assert.equal(client.body.clientProfile.clientKind, "personal");
    assert.equal(client.body.approvalCase, null);
    assert.equal(client.body.capabilities.placePersonalOrders, true);
    assert.equal(client.body.capabilities.placeBusinessOrders, false);

    const rider = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider" });
    assert.equal(rider.status, 200, JSON.stringify(rider.body));
    assert.equal(rider.body.riderProfile.vehicleType, "motorcycle");
    assert.equal(rider.body.approvalCase.status, "approved");
    assert.equal(rider.body.documents.length, 5);
    assert.ok(rider.body.documents.some(d => d.kind === "drivers_license"));
    assert.equal(rider.body.capabilities.receiveDispatchOffers, true);

    assert.equal((await request(instance.api, "/auth/me/ops", { subject: "clerk_ops" })).status, 200);
    assert.equal((await request(instance.api, "/auth/me/admin", { subject: "clerk_super" })).status, 200);
    assert.equal((await request(instance.api, "/auth/me/ops", { subject: "clerk_super" })).status, 403);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("client account profile routes persist versioned edits and an idempotent business upgrade", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    assert.equal((await request(instance.api, "/me")).status, 401);
    const initial = await request(instance.api, "/me", { subject: "clerk_client" });
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.user.version, 1);
    assert.equal(initial.body.user.accountType, "individual");

    const patched = await request(instance.api, "/me", {
      method: "PATCH",
      subject: "clerk_client",
      body: { expectedVersion: 1, name: "Ana Client", phone: "0918 765 4321" },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.user.name, "Ana Client");
    assert.equal(patched.body.user.phone, "+639187654321");
    assert.equal(patched.body.user.version, 2);

    const stale = await request(instance.api, "/me", {
      method: "PATCH",
      subject: "clerk_client",
      body: { expectedVersion: 1, name: "Stale Client" },
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.error, "account_version_conflict");
    assert.equal(stale.body.currentVersion, 2);

    const missingBusinessName = await request(instance.api, "/me/business-apply", {
      method: "POST",
      subject: "clerk_client",
      body: { accountType: "business" },
    });
    assert.equal(missingBusinessName.status, 400, JSON.stringify(missingBusinessName.body));
    assert.equal(missingBusinessName.body.error, "invalid_account_profile");
    assert.equal(missingBusinessName.body.field, "businessName");

    let checklist;
    await database.transaction(async () => {
      const store = await loadStore(database);
      checklist = businessApplication(store, "user_client");
      await saveStore(database, store);
    });
    const application = {
      ...checklist,
      accountType: "business",
      businessName: "GRIDGO Business Customer",
      address: {
        label: "Office",
        addressLine: "123 Rizal Street",
        point: { lat: 7.0731, lng: 125.6128 },
        isDefault: true,
      },
    };
    const business = await request(instance.api, "/me/business-apply", {
      method: "POST", subject: "clerk_client", body: application,
    });
    const retry = await request(instance.api, "/me/business-apply", {
      method: "POST", subject: "clerk_client", body: application,
    });
    assert.equal(business.status, 200, JSON.stringify(business.body));
    assert.equal(business.body.user.accountType, "individual");
    assert.equal(Object.hasOwn(business.body.user, "orgName"), false);
    assert.equal(business.body.approvalCase.kind, "business_client");
    assert.equal(business.body.approvalCase.status, "pending");
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.approvalCase.id, business.body.approvalCase.id);
    assert.equal(retry.body.user.accountType, "individual");

    const individual = await request(instance.api, "/me", {
      method: "PATCH",
      subject: "clerk_promote",
      body: { expectedVersion: 1, name: "Personal Client" },
    });
    assert.equal(individual.status, 200, JSON.stringify(individual.body));
    assert.equal(individual.body.user.accountType, "individual");
    assert.equal(Object.hasOwn(individual.body.user, "orgName"), false);

    const persisted = await loadStore(database);
    const account = persisted.users.find(({ id }) => id === "user_client");
    assert.equal(account.name, "Ana Client");
    assert.equal(account.accountType, "individual");
    assert.equal(Object.hasOwn(account, "orgName"), false);
    assert.equal(
      persisted.approvalCases.some(
        (approvalCase) => approvalCase.userId === account.id && approvalCase.kind === "business_client",
      ),
      true,
    );
    assert.equal(persisted.clientAddresses.filter(({ clientId }) => clientId === account.id).length, 1);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

// Sign-in timestamps are recorded independently of the verification transaction.
function applicantRecord(store, id) {
  const { lastAuthenticatedAt, ...record } = store.users.find(u => u.id === id);
  return record;
}

async function verificationFixture(t) {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await clearAndFixture(database);
  const clerk = await startMockClerkApi({});
  t.after(() => new Promise(resolve => clerk.server.close(resolve)));
  const { api, child } = await startApi({ CLERK_API_URL: clerk.url });
  t.after(() => { child.kill("SIGTERM"); return new Promise(resolve => child.once("exit", resolve)); });
  const enroll = async (kind, subject = "clerk_client") => {
    const body = kind === "supplier" ? {
      profile: {
        shopName: "Davao Prints", contactName: "Client", phone: "+639171234567",
        location: { lat: 7.0731, lng: 125.6128, label: "Bajada, Davao City" },
      },
      serviceCategories: ["marketing_collateral"],
    } : { profile: { phone: "+639171234567", vehicleType: "motorcycle", plateNumber: "NEW 1234" } };
    const result = await request(api, `/auth/clerk/enroll/${kind}`, {
      method: "POST", subject, body, headers: { "Idempotency-Key": crypto.randomUUID() },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.approvalCase;
  };
  const decide = (body, subject = "clerk_super", userId = "user_client") =>
    request(api, `/users/${userId}/verification`, { method: "POST", subject, body });
  return { database, api, enroll, decide };
}

for (const kind of ["supplier", "rider"]) {
  test(`dashboard verification decides an existing client's ${kind} application`, { skip: !DATABASE_URL }, async t => {
    const { database, api, enroll, decide } = await verificationFixture(t);
    const application = await enroll(kind);
    if (kind === "rider") {
      const premature = await decide({ status: "approved" });
      assert.equal(premature.status, 409);
      assert.equal(premature.body.error, "rider_documents_incomplete");
      await database.transaction(async () => {
        const store = await loadStore(database);
        completeRiderDocuments(store, "user_client");
        await saveStore(database, store);
      });
      const submitted = await request(api, "/me/approval-cases/rider/submit", {
        method: "POST", subject: "clerk_client", headers: { "Idempotency-Key": crypto.randomUUID() },
        body: { expectedVersion: application.version, consent: { accepted: true, version: 1 } },
      });
      assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    }
    const client = () => request(api, "/auth/me/client", { subject: "clerk_client" });
    const before = await client();
    assert.equal(before.status, 200);
    const original = await loadStore(database);
    assert.equal(applicantRecord(original, "user_client").role, "client");
    assert.equal((await decide({ status: "approved" }, "clerk_ops")).status, 403);
    assert.equal((await decide({ status: "approved" }, "clerk_client")).status, 403);
    const other = kind === "supplier" ? "rider" : "supplier";
    const absent = await decide({ kind: other, status: "approved" });
    assert.equal(absent.status, 400);
    assert.equal(absent.body.error, "not_verifiable_role");

    const approved = await decide({ status: "approved" });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.user.role, kind);
    assert.equal(approved.body.user.verificationStatus, "approved");
    assert.equal(approved.body.approvalCase.id, application.id);
    assert.equal(approved.body.approvalCase.version, application.version + 1);
    const projection = await request(api, `/auth/me/${kind}`, { subject: "clerk_client" });
    assert.equal(projection.status, 200);
    assert.equal(projection.body.approvalCase.status, "approved");
    const approvedRow = await verificationDirectoryRow(api, kind, "user_client");
    assert.equal(approvedRow.verifiedAt, approved.body.approvalCase.decidedAt);
    assert.equal(approvedRow.verifiedBy, "user_super");
    assert.equal(approvedRow.verificationNote, null);
    if (kind === "supplier") {
      assert.deepEqual(approved.body.verificationDocuments, []);
      assert.equal(projection.body.verification.verified, true);
    } else {
      assert.equal(projection.body.capabilities.acceptAssignments, true);
    }
    assert.deepEqual(await client(), before);

    const reason = "Please correct the application";
    const stale = await decide({ status: "rejected", reason, expectedVersion: application.version });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "approval_case_stale");
    const refused = await decide({ status: "rejected", reason, note: reason });
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.equal(refused.body.approvalCase.rejectionReason, reason);
    const refusedRow = await verificationDirectoryRow(api, kind, "user_client");
    assert.equal(refusedRow.verificationNote, reason);
    assert.equal(refusedRow.verifiedAt, refused.body.approvalCase.decidedAt);
    const queued = await decide({ status: "pending", note: "Review corrections", expectedVersion: application.version + 2 });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    assert.equal(queued.body.approvalCase.status, "pending");
    assert.equal(queued.body.approvalCase.decidedAt, null);
    assert.equal(queued.body.approvalCase.version, application.version + 3);
    if (kind === "rider") {
      const changes = await request(api, `/approval-cases/${application.id}/needs-reupload`, {
        method: "POST", subject: "clerk_super", body: {
          expectedVersion: queued.body.approvalCase.version, requestId: "request-clear-copy",
          documents: [{ kind: "drivers_license", reason: "Upload a clearer copy" }],
        },
      });
      assert.equal(changes.status, 200, JSON.stringify(changes.body));
      assert.equal((await decide({ status: "approved" })).body.error, "rider_documents_incomplete");
    }
    assert.deepEqual(await client(), before);
    const saved = await loadStore(database);
    assert.deepEqual(applicantRecord(saved, "user_client"), applicantRecord(original, "user_client"));
    assert.deepEqual(saved.clientProfiles, original.clientProfiles);
    assert.deepEqual(saved.userRoleMemberships, original.userRoleMemberships);
    assert.equal(saved.approvalCases.some(c => c.userId === "user_client" && c.kind === other), false);
    const decisions = saved.auditLog.filter(a => a.action === "user.verification" && a.entityId === "user_client");
    assert.equal(decisions.length, 3);
    assert.ok(decisions.every(a => a.actorId === "user_super" && a.detail.approvalCaseId === application.id));
    assert.equal(decisions.find(a => a.detail.to === "approved").detail.from, "pending");
    assert.equal(decisions.find(a => a.detail.to === "rejected").reason, reason);
    const events = saved.approvalCaseEvents.filter(e => e.approvalCaseId === application.id && e.actorKind === "approver");
    assert.ok(events.some(e => e.toStatus === "rejected" && e.reason === reason && e.actorUserId === "user_super"));
    const notices = saved.notifications.filter(n => n.type === "rider_approved" && n.approvalCaseId === application.id);
    assert.deepEqual(notices.map(n => n.appRole).sort(), kind === "rider" ? ["ops_admin", "rider", "super_admin"] : []);
  });
}

test("dashboard verification requires a choice between open applications", { skip: !DATABASE_URL }, async t => {
  const { database, enroll, decide } = await verificationFixture(t);
  const noApplication = await decide({ status: "approved", kind: "supplier" });
  assert.deepEqual(noApplication, { status: 400, body: { error: "not_verifiable_role", role: "client" } });
  // A secondary membership alone cannot be used to manufacture an application.
  await database.query("INSERT INTO user_role_memberships (user_id, role, created_at) VALUES ('user_promote', 'supplier', now())");
  const missingCase = await decide({ status: "approved", kind: "supplier" }, "clerk_super", "user_promote");
  assert.equal(missingCase.status, 400);
  assert.equal(missingCase.body.error, "not_verifiable_role");
  const supplier = await enroll("supplier");
  const rider = await enroll("rider");
  const before = await loadStore(database);
  const ambiguous = await decide({ status: "approved" });
  assert.equal(ambiguous.status, 409);
  assert.equal(ambiguous.body.error, "verification_kind_required");
  assert.deepEqual(ambiguous.body.kinds, ["supplier", "rider"]);
  assert.equal((await decide({ kind: "business_client", status: "approved" })).status, 400);
  assert.equal((await decide({ kind: "supplier", status: "approved", expectedVersion: 0 })).body.error, "expected_version_required");
  assert.equal((await decide({ kind: "rider", status: "approved" })).body.error, "rider_documents_incomplete");
  const unchanged = await loadStore(database);
  assert.deepEqual(unchanged.approvalCases, before.approvalCases);
  assert.deepEqual(unchanged.approvalCaseEvents, before.approvalCaseEvents);
  assert.deepEqual(unchanged.notifications, before.notifications);
  assert.equal(unchanged.auditLog.some(a => a.action === "user.verification"), false);

  const approved = await decide({ kind: "supplier", status: "approved", expectedVersion: supplier.version });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.approvalCase.id, supplier.id);
  const saved = await loadStore(database);
  assert.deepEqual(saved.approvalCases.find(c => c.id === rider.id), before.approvalCases.find(c => c.id === rider.id));
});

for (const [primary, status, pending] of [
  ["rider", "rejected", "supplier"],
  ["rider", "suspended", "supplier"],
  ["rider", "unverified", "supplier"],
  ["supplier", "rejected", "rider"],
]) {
  test(`dashboard verification requires kind for ${status} ${primary} and pending ${pending}`, { skip: !DATABASE_URL }, async t => {
    const { database, api, enroll, decide } = await verificationFixture(t);
    const account = status === "unverified" ? "promote" : primary;
    const userId = `user_${account}`;
    if (status === "unverified") {
      const assigned = await request(api, `/users/${userId}/role`, {
        method: "PATCH", subject: "clerk_super", body: { role: primary },
      });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      assert.equal(assigned.body.user.verificationStatus, "unverified");
    } else {
      const initial = await decide({ status, reason: "Check details" }, "clerk_super", userId);
      assert.equal(initial.status, 200, JSON.stringify(initial.body));
    }
    const application = await enroll(pending, `clerk_${account}`);
    assert.equal(application.status, "pending");
    const before = await loadStore(database);
    if (status === "unverified") assert.ok(!before.approvalCases.some(c => c.userId === userId && c.kind === primary));
    for (const action of ["approved", "rejected"]) {
      const ambiguous = await decide({ status: action, reason: "Review decision" }, "clerk_super", userId);
      assert.equal(ambiguous.status, 409, JSON.stringify(ambiguous.body));
      assert.equal(ambiguous.body.error, "verification_kind_required");
      assert.deepEqual(ambiguous.body.kinds, ["supplier", "rider"]);
    }
    const after = await loadStore(database);
    assert.deepEqual(applicantRecord(after, userId), applicantRecord(before, userId));
    assert.deepEqual(after.approvalCases, before.approvalCases);
    assert.deepEqual(after.approvalCaseEvents, before.approvalCaseEvents);
    assert.deepEqual(after.notifications, before.notifications);
    assert.deepEqual(after.auditLog.filter(a => a.action === "user.verification"), before.auditLog.filter(a => a.action === "user.verification"));
  });
}

test("dashboard verification notifies riders only when the persisted case status changes", { skip: !DATABASE_URL }, async t => {
  const { database, enroll, decide } = await verificationFixture(t);
  const rider = await enroll("rider");
  const notices = store => store.notifications.filter(n => n.approvalCaseId === rider.id && n.type.startsWith("rider_"));
  const before = await loadStore(database);
  for (const status of ["unverified", "unverified", "pending"]) {
    const unchanged = await decide({ status });
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.body.approvalCase.version, rider.version);
  }
  const unchanged = await loadStore(database);
  assert.deepEqual(unchanged.approvalCaseEvents, before.approvalCaseEvents);
  assert.deepEqual(notices(unchanged), notices(before));
  for (const status of ["rejected", "unverified", "unverified"]) {
    assert.equal((await decide({ status, reason: "Check documents" })).status, 200);
  }
  const saved = await loadStore(database);
  const types = notices(saved).filter(n => n.userId === "user_client").map(n => n.type).sort();
  assert.deepEqual(types, ["rider_pending", "rider_rejected"]);
});

async function verificationDirectoryRow(api, role, userId) {
  const directory = await request(api, `/users?role=${role}`, { subject: "clerk_super" });
  assert.equal(directory.status, 200, JSON.stringify(directory.body));
  return directory.body.users.find(u => u.id === userId);
}

test("dashboard verification reloads shop decisions without exposing the business client profile", { skip: !DATABASE_URL }, async t => {
  const { database, api, enroll, decide } = await verificationFixture(t);
  await database.query("UPDATE users SET account_type = 'business', org_name = 'Acme Buyers' WHERE id = 'user_client'");
  await database.query(`UPDATE client_profiles SET client_kind = 'business', business_name = 'Acme Buyers',
    business_nature = 'Retail' WHERE user_id = 'user_client'`);
  await enroll("supplier");
  for (const [status, note] of [["approved", "Shop checked"], ["approved", "Reviewed again"],
    ["suspended", "New address"], ["rejected", "Confirm shop address"]]) {
    const result = await decide({ status, note });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const reloaded = await verificationDirectoryRow(api, "supplier", "user_client");
    for (const row of [result.body.user, reloaded]) {
      assert.equal(row.orgName, undefined);
      assert.equal(row.accountType, undefined);
      assert.equal(row.verificationStatus, status);
      assert.equal(row.verifiedAt, result.body.approvalCase.decidedAt);
      assert.equal(row.verifiedBy, "user_super");
      assert.equal(row.verificationNote, note);
    }
  }
  const client = await verificationDirectoryRow(api, "client", "user_client");
  assert.equal(client.orgName, "Acme Buyers");
  assert.equal(client.verificationNote, undefined);
});

test("dashboard verification selects the pending shop without changing an approved rider", { skip: !DATABASE_URL }, async t => {
  const { database, api, enroll, decide } = await verificationFixture(t);
  await database.query(`UPDATE users SET data = data || $1::jsonb WHERE id = 'user_rider'`,
    [JSON.stringify({ verifiedAt: AT, verifiedBy: "user_ops", verificationNote: "Rider checked" })]);
  const supplier = await enroll("supplier", "clerk_rider");
  const pending = await verificationDirectoryRow(api, "supplier", "user_rider");
  assert.equal(pending.verificationNote, undefined);
  assert.equal(pending.verifiedAt, undefined);
  assert.equal(pending.verifiedBy, undefined);
  const before = await loadStore(database);
  const refused = await decide({ status: "rejected", reason: "Check shop details" }, "clerk_super", "user_rider");
  assert.equal(refused.status, 200, JSON.stringify(refused.body));
  assert.equal(refused.body.approvalCase.id, supplier.id);
  const shop = await verificationDirectoryRow(api, "supplier", "user_rider");
  assert.equal(shop.verifiedAt, refused.body.approvalCase.decidedAt);
  assert.equal(shop.verifiedBy, "user_super");
  assert.equal(shop.verificationNote, "Check shop details");
  const rider = await verificationDirectoryRow(api, "rider", "user_rider");
  assert.equal(rider.verifiedAt, AT);
  assert.equal(rider.verifiedBy, "user_ops");
  assert.equal(rider.verificationNote, "Rider checked");
  const saved = await loadStore(database);
  assert.deepEqual(applicantRecord(saved, "user_rider"), applicantRecord(before, "user_rider"));
  assert.deepEqual(saved.approvalCases.find(c => c.id === "case_rider"), before.approvalCases.find(c => c.id === "case_rider"));
});

test("legacy verification decisions keep approval cases and fixed projections consistent", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({
      id: "user_supplier_applicant", clerkUserId: "clerk_supplier_applicant",
      email: "applicant@gridgo.test", name: "Applicant", role: "supplier",
      verificationStatus: "pending", createdAt: AT,
    });
    store.userRoleMemberships.push({ userId: "user_supplier_applicant", role: "supplier", createdAt: AT });
    store.supplierProfiles.push({
      userId: "user_supplier_applicant", shopName: "Applicant Shop", contactName: "Applicant",
      shop: { lat: 7.064, lng: 125.6085, label: "Davao Applicant" },
      pickupAvailable: false, updatedAt: AT,
    });
    store.approvalCases.push({
      id: "case_supplier_applicant", userId: "user_supplier_applicant", kind: "supplier",
      status: "pending", version: 1, applicationRevision: 1, submittedAt: AT,
      createdAt: AT, updatedAt: AT,
    });
    await saveStore(database, store);
  });

  const instance = await startApi();
  try {
    const before = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier_applicant" });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.approvalCase.status, "pending");
    assert.equal(before.body.capabilities.receiveJobOffers, false);

    const approved = await request(instance.api, "/users/user_supplier_applicant/verification", {
      method: "POST", subject: "clerk_super", body: { status: "approved" },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.user.verificationStatus, "approved");
    assert.ok(Array.isArray(approved.body.verificationDocuments));

    const approvedProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier_applicant" });
    assert.equal(approvedProjection.body.approvalCase.status, "approved");
    assert.equal(approvedProjection.body.capabilities.receiveJobOffers, true);
    assert.equal(approvedProjection.body.capabilities.acceptJobs, true);

    // The original CI failure acknowledged this decision before COMMIT, so the
    // next projection sometimes still read "approved". Hold COMMIT itself to
    // exercise that ordering deterministically, rather than relying on timing.
    const gateDatabaseOptions = {
      connectionString: DATABASE_URL, connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000, query_timeout: 6_000,
    };
    const commitGate = new pg.Client(gateDatabaseOptions);
    let suspension;
    let suspended;
    try {
      await commitGate.connect();
      const { rows: [{ pid }] } = await commitGate.query(`
        SELECT pg_backend_pid() AS pid,
          pg_advisory_lock(hashtext('gridgo-test-verification-commit'))
      `);
      await commitGate.query(`
        CREATE FUNCTION gridgo_test_hold_verification_commit() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN
          PERFORM pg_advisory_xact_lock(hashtext('gridgo-test-verification-commit'));
          RETURN NEW;
        END $$
      `);
      await commitGate.query(`
        CREATE CONSTRAINT TRIGGER gridgo_test_hold_verification_commit
        AFTER UPDATE ON approval_cases DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.id = 'case_supplier' AND NEW.status = 'suspended')
        EXECUTE FUNCTION gridgo_test_hold_verification_commit()
      `);
      suspension = request(instance.api, "/users/user_supplier/verification", {
        method: "POST", subject: "clerk_super", body: { status: "suspended", reason: "Quality hold" },
        signal: AbortSignal.timeout(10_000),
      }).then((response) => { suspended = response; });
      // Observe the database lock, not a guessed delay. Attach a rejection
      // handler immediately; the original promise is awaited during cleanup.
      void suspension.catch(() => {});
      let commitBlocked = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const { rows } = await commitGate.query(`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND query = 'COMMIT'
            AND $1::integer = ANY(pg_blocking_pids(pid))
        `, [pid]);
        if (rows.length) { commitBlocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(commitBlocked, true, "suspension must reach the deferred commit gate");
      const duringCommit = await request(instance.api, "/auth/me/supplier", {
        subject: "clerk_supplier", signal: AbortSignal.timeout(10_000),
      });
      assert.equal(duringCommit.status, 200, JSON.stringify(duringCommit.body));
      assert.equal(duringCommit.body.approvalCase.status, "approved");
      assert.equal(suspended, undefined, "verification response must wait for COMMIT");
    } finally {
      await commitGate.end(); // Release before awaiting even a timed-out POST.
      try {
        await suspension;
      } finally {
        // Use a separate bounded connection: a stalled mutation must not leave
        // DDL cleanup waiting indefinitely on its table or domain lock.
        const cleanup = new pg.Client(gateDatabaseOptions);
        try {
          await cleanup.connect();
          await cleanup.query("DROP TRIGGER IF EXISTS gridgo_test_hold_verification_commit ON approval_cases");
          await cleanup.query("DROP FUNCTION IF EXISTS gridgo_test_hold_verification_commit()");
        } finally {
          await cleanup.end();
        }
      }
    }
    assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
    const suspendedProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(suspendedProjection.body.approvalCase.status, "suspended");
    assert.equal(suspendedProjection.body.approvalCase.suspensionReason, "Quality hold");
    assert.equal(suspendedProjection.body.capabilities.receiveJobOffers, false);
    assert.equal(suspendedProjection.body.capabilities.editCatalogue, false);

    const riderSuspended = await request(instance.api, "/users/user_rider/verification", {
      method: "POST", subject: "clerk_super", body: { status: "suspended", reason: "Documents expired" },
    });
    assert.equal(riderSuspended.status, 200, JSON.stringify(riderSuspended.body));
    const riderProjection = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider" });
    assert.equal(riderProjection.body.approvalCase.status, "suspended");
    assert.equal(riderProjection.body.capabilities.receiveDispatchOffers, false);

    const riderRestored = await request(instance.api, "/users/user_rider/verification", {
      method: "POST", subject: "clerk_super", body: { status: "approved" },
    });
    assert.equal(riderRestored.status, 200, JSON.stringify(riderRestored.body));
    const restoredProjection = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider" });
    assert.equal(restoredProjection.body.approvalCase.status, "approved");
    assert.equal(restoredProjection.body.approvalCase.suspensionReason, null);
    assert.equal(restoredProjection.body.capabilities.receiveDispatchOffers, true);

    const reset = await request(instance.api, "/users/user_supplier_applicant/verification", {
      method: "POST", subject: "clerk_super", body: { status: "unverified" },
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    const resetProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier_applicant" });
    assert.equal(resetProjection.body.approvalCase.status, "pending");
    assert.equal(resetProjection.body.approvalCase.decidedAt, null);
    assert.equal(resetProjection.body.capabilities.receiveJobOffers, false);

    assert.equal((await request(instance.api, "/users/user_promote/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "supplier" },
    })).status, 200);
    const promotedDecision = await request(instance.api, "/users/user_promote/verification", {
      method: "POST", subject: "clerk_super", body: { status: "approved" },
    });
    assert.equal(promotedDecision.status, 200, JSON.stringify(promotedDecision.body));
    const promotedProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_promote" });
    assert.equal(promotedProjection.status, 200, JSON.stringify(promotedProjection.body));
    assert.equal(promotedProjection.body.approvalCase.status, "approved");
    assert.equal(promotedProjection.body.capabilities.receiveJobOffers, false, 'approval alone does not supply a missing shop profile/location');

    const persisted = await loadStore(database);
    const supplierCase = persisted.approvalCases.find((approvalCase) => approvalCase.id === "case_supplier");
    assert.equal(supplierCase.status, "suspended");
    assert.equal(supplierCase.decidedBy, "user_super");
    const supplierEvents = persisted.approvalCaseEvents.filter((event) => event.approvalCaseId === "case_supplier");
    assert.equal(supplierEvents.length, 1);
    assert.equal(supplierEvents[0].fromStatus, "approved");
    assert.equal(supplierEvents[0].toStatus, "suspended");
    assert.equal(supplierEvents[0].actorKind, "approver");
    assert.equal(supplierEvents[0].actorUserId, "user_super");
    const promotedCase = persisted.approvalCases.find(
      (approvalCase) => approvalCase.userId === "user_promote" && approvalCase.kind === "supplier",
    );
    assert.equal(promotedCase.status, "approved");
    assert.equal(promotedCase.decidedBy, "user_super");
    assert.equal(
      persisted.auditLog.some(
        (entry) => entry.action === "user.verification" && entry.entityId === "user_supplier",
      ),
      true,
    );
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("legacy sync bumps case versions and demoted applicants get an explicit 409", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const riderSuspended = await request(instance.api, "/users/user_rider/verification", {
      method: "POST", subject: "clerk_super", body: { status: "suspended", reason: "Documents expired" },
    });
    assert.equal(riderSuspended.status, 200, JSON.stringify(riderSuspended.body));

    const staleRestore = await request(instance.api, "/approval-cases/case_rider/restore", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "restore-stale", note: "Stale restore" },
    });
    assert.equal(staleRestore.status, 409, JSON.stringify(staleRestore.body));
    assert.equal(staleRestore.body.error, "approval_case_stale");

    const freshRestore = await request(instance.api, "/approval-cases/case_rider/restore", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 2, requestId: "restore-fresh", note: "Documents renewed" },
    });
    assert.equal(freshRestore.status, 200, JSON.stringify(freshRestore.body));
    assert.equal(freshRestore.body.approvalCase.version, 3);
    assert.equal(freshRestore.body.approvalCase.status, "approved");

    const demoted = await request(instance.api, "/users/user_supplier/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "client" },
    });
    assert.equal(demoted.status, 200, JSON.stringify(demoted.body));

    const staleMembership = await request(instance.api, "/users/user_supplier/verification", {
      method: "POST", subject: "clerk_super", body: { kind: "supplier", status: "approved" },
    });
    assert.equal(staleMembership.status, 400);
    assert.equal(staleMembership.body.error, "not_verifiable_role");

    const suspendDemoted = await request(instance.api, "/approval-cases/case_supplier/suspend", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "suspend-demoted", reason: "Post-departure review" },
    });
    assert.equal(suspendDemoted.status, 409, JSON.stringify(suspendDemoted.body));
    assert.equal(suspendDemoted.body.error, "approval_case_role_mismatch");

    const repromoted = await request(instance.api, "/users/user_supplier/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "supplier" },
    });
    assert.equal(repromoted.status, 200, JSON.stringify(repromoted.body));
    const repromotedDetail = await request(instance.api, "/approval-cases/case_supplier", { subject: "clerk_super" });
    assert.equal(repromotedDetail.status, 200, JSON.stringify(repromotedDetail.body));
    assert.equal(repromotedDetail.body.approvalCase.status, "pending");
    assert.equal(repromotedDetail.body.approvalCase.version, 2, JSON.stringify(repromotedDetail.body.approvalCase));

    const staleApprove = await request(instance.api, "/approval-cases/case_supplier/approve", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "approve-stale" },
    });
    assert.equal(staleApprove.status, 409, JSON.stringify(staleApprove.body));
    assert.equal(staleApprove.body.error, "approval_case_stale");

    const persisted = await loadStore(database);
    const supplierCase = persisted.approvalCases.find((candidate) => candidate.id === "case_supplier");
    assert.equal(supplierCase.status, "pending");
    assert.equal(supplierCase.version, 2);
    assert.equal(
      persisted.approvalCaseEvents.some((event) => event.requestId === "suspend-demoted"),
      false,
    );
    assert.equal(persisted.supplierServices.find((candidate) => candidate.id === "svc_banner").state, "live");
    const supplierUser = persisted.users.find((candidate) => candidate.id === "user_supplier");
    assert.equal(supplierUser.role, "supplier");
    assert.equal(supplierUser.verificationStatus, "unverified");
    const riderUser = persisted.users.find((candidate) => candidate.id === "user_rider");
    assert.equal(riderUser.verificationStatus, "approved");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("sign-up endpoints retain Super Admin gates except rider review access", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await addApprovalDecisionFixtures(database);
  const instance = await startApi();
  try {
    // Settle the independently audited lifecycle tick before checking refused writes:
    // its last write here is the shop-money sweep, one transaction with its audit rows.
    await request(instance.api, '/settings', { subject: 'clerk_super' });
    const swept = async () => (await database.query("SELECT 1 FROM audit_log WHERE action = 'shop_money.entitlement'")).rowCount > 0;
    for (let n = 0; n < 400 && !await swept(); n++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(await swept(), 'boot shop-money sweep did not write the entitlement');
    const before = await loadStore(database);
    for (const subject of ["clerk_ops", "clerk_client", "clerk_supplier", "clerk_rider"]) {
      const routes = [
        ["GET", "/approval-cases"],
        ...["case_supplier_pending", "case_rider_intake", "case_business_pending"].flatMap((id) => [
          ["GET", `/approval-cases/${id}`],
          ...["approve", "reject", "suspend", "restore"].map((action) => ["POST", `/approval-cases/${id}/${action}`]),
        ]),
        ["POST", "/approval-cases/case_business_pending/request-business-permit"],
        ["POST", "/users/user_supplier/verification"],
        ["POST", "/users/user_rider/verification"],
      ];
      for (const [method, route] of routes) {
        if (subject === 'clerk_ops' && ['/approval-cases/case_rider_intake', '/approval-cases/case_rider_intake/approve'].includes(route)) continue;
        const denied = await request(instance.api, route, {
          method, subject, ...(method === "POST" ? { body: { status: "approved", expectedVersion: 1,
            requestId: "approval-denied", reason: "Review evidence", note: "Review evidence" } } : {}),
        });
        assert.equal(denied.status, 403, `${subject} ${method} ${route}: ${JSON.stringify(denied.body)}`);
        assert.equal(denied.body.error, "forbidden");
      }
    }
    const after = await loadStore(database);
    assert.deepEqual(after.approvalCases, before.approvalCases);
    assert.deepEqual(after.approvalCaseEvents, before.approvalCaseEvents);
    assert.deepEqual(after.auditLog, before.auditLog);
    const ops = await request(instance.api, "/auth/me/ops", { subject: "clerk_ops" });
    const admin = await request(instance.api, "/auth/me/admin", { subject: "clerk_super" });
    assert.equal(ops.body.capabilities.manageApprovalCases, false);
    assert.equal(ops.body.capabilities.manageOperations, true);
    assert.equal(admin.body.capabilities.manageApprovalCases, true);
    for (const route of ["/orders", "/supplier-services", "/ops/organizations"]) {
      assert.equal((await request(instance.api, route, { subject: "clerk_ops" })).status, 200);
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("approval audit authority follows the selected role and implicit Super Admin precedence", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.userRoleMemberships.push({ userId: "user_ops", role: "super_admin", createdAt: AT });
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const denied = await request(instance.api, "/approval-cases/case_rider/suspend", {
      method: "POST", subject: "clerk_ops", headers: { "X-GRIDGO-Role": "ops_admin" },
      body: { expectedVersion: 1, requestId: "selected-ops-denied", reason: "Review evidence" },
    });
    assert.equal(denied.status, 403);
    const decisions = [
      { action: "suspend", role: "super_admin", authority: "super_admin" },
      { action: "restore", role: undefined, authority: "super_admin" },
      { action: "suspend", role: undefined, authority: "super_admin" },
    ];
    for (const [index, decision] of decisions.entries()) {
      const requestId = `selected-authority-${index}`;
      const response = await request(instance.api, `/approval-cases/case_rider/${decision.action}`, {
        method: "POST", subject: "clerk_ops",
        headers: decision.role ? { "X-GRIDGO-Role": decision.role } : {},
        body: { expectedVersion: index + 1, requestId, [decision.action === "restore" ? "note" : "reason"]: "Review evidence" },
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const persisted = await loadStore(database);
      const audit = persisted.auditLog.find((entry) => entry.detail?.requestId === requestId);
      assert.ok(audit);
      assert.equal(audit.actorId, "user_ops");
      assert.equal(audit.actorRole, decision.authority);
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("canonical rider decisions enforce readiness after replay handling", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const suspended = await request(instance.api, "/approval-cases/case_rider/suspend", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "rider-readiness-suspend", reason: "Evidence review" },
    });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.body));

    const restored = await request(instance.api, "/approval-cases/case_rider/restore", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 2, requestId: "rider-readiness-restore", note: "Evidence ready" },
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.approvalCase.status, "approved");
    assert.deepEqual(restored.body.restoredServiceIds, []);
    assert.deepEqual(restored.body.suspendedServiceLines, []);

    await database.transaction(async () => {
      const store = await loadStore(database);
      const file = store.files.find((candidate) => candidate.fileId === "file_rider_license_fixture");
      file.state = "delete_pending";
      invalidateRiderDocumentsForFile(store, file, AT);
      markFileDeleted(file, AT);
      await saveStore(database, store);
    });

    const replayed = await request(instance.api, "/approval-cases/case_rider/restore", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 2, requestId: "rider-readiness-restore", note: "Evidence ready" },
    });
    assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
    assert.equal(replayed.body.replayed, true);

    const resuspended = await request(instance.api, "/approval-cases/case_rider/suspend", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 3, requestId: "rider-readiness-resuspend", reason: "Evidence removed" },
    });
    assert.equal(resuspended.status, 200, JSON.stringify(resuspended.body));

    const blockedRestore = await request(instance.api, "/approval-cases/case_rider/restore", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 4, requestId: "rider-readiness-blocked-restore", note: "Try restore" },
    });
    assert.equal(blockedRestore.status, 409, JSON.stringify(blockedRestore.body));
    assert.equal(blockedRestore.body.error, "rider_documents_incomplete");

    const reset = await request(instance.api, "/users/user_rider/verification", {
      method: "POST", subject: "clerk_super", body: { status: "unverified" },
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));

    const blockedApproval = await request(instance.api, "/approval-cases/case_rider/approve", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 5, requestId: "rider-readiness-blocked-approve" },
    });
    assert.equal(blockedApproval.status, 409, JSON.stringify(blockedApproval.body));
    assert.equal(blockedApproval.body.error, "rider_documents_incomplete");

    const persisted = await loadStore(database);
    const approvalCase = persisted.approvalCases.find((candidate) => candidate.id === "case_rider");
    assert.equal(approvalCase.status, "pending");
    assert.equal(approvalCase.version, 5);
    assert.equal(
      persisted.approvalCaseEvents.some(
        (event) => ["rider-readiness-blocked-restore", "rider-readiness-blocked-approve"].includes(event.requestId),
      ),
      false,
    );
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("approval queue, detail, and supplier decisions follow the settled transactional contract", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await addApprovalDecisionFixtures(database);
  const instance = await startApi();
  try {
    const denied = await request(instance.api, "/approval-cases?status=pending", { subject: "clerk_client" });
    assert.equal(denied.status, 403);

    const queue = await request(instance.api, "/approval-cases?status=pending&kind=supplier", { subject: "clerk_super" });
    assert.equal(queue.status, 200, JSON.stringify(queue.body));
    assert.deepEqual(queue.body.approvalCases.map((approvalCase) => approvalCase.id), [
      "case_supplier_pending",
      "case_supplier_incomplete",
    ]);
    assert.equal(queue.body.nextCursor, null);

    const allPending = await request(instance.api, "/approval-cases?status=pending", { subject: "clerk_super" });
    assert.equal(allPending.status, 200, JSON.stringify(allPending.body));
    assert.equal(allPending.body.approvalCases.some((approvalCase) => approvalCase.id === "case_rider_intake"), false);

    const businessDetail = await request(instance.api, "/approval-cases/case_business_pending", { subject: "clerk_super" });
    assert.equal(businessDetail.status, 200, JSON.stringify(businessDetail.body));
    assert.equal(businessDetail.body.clientProfile.businessName, "GRIDGO Buyer");
    const riderDetail = await request(instance.api, "/approval-cases/case_rider_intake", { subject: "clerk_super" });
    assert.equal(riderDetail.status, 200, JSON.stringify(riderDetail.body));
    assert.equal(riderDetail.body.riderProfile.plateNumber, "INTAKE-1");
    assert.deepEqual(riderDetail.body.riderDocuments, []);

    const detail = await request(instance.api, "/approval-cases/case_supplier_pending", { subject: "clerk_super" });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.applicant.id, "user_supplier_pending");
    assert.equal(detail.body.supplierProfile.shopName, "Ready Prints");
    assert.deepEqual(detail.body.categories, ["marketing_collateral"]);
    assert.deepEqual(detail.body.readiness.publishableServiceIds, ["svc_pending_complete"]);
    assert.equal(JSON.stringify(detail.body).toLowerCase().includes("commission"), false);

    const commissionInput = await request(instance.api, "/approval-cases/case_supplier_pending/approve", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "approval-with-commission", commissionPercent: 10 },
    });
    assert.equal(commissionInput.status, 400);
    assert.equal(commissionInput.body.error, "unexpected_field");

    const incomplete = await request(instance.api, "/approval-cases/case_supplier_incomplete/approve", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "approval-incomplete" },
    });
    assert.equal(incomplete.status, 409, JSON.stringify(incomplete.body));
    assert.equal(incomplete.body.error, "supplier_profile_incomplete");
    assert.deepEqual(incomplete.body.missing, ["review_ready_service_line"]);

    const blankRejection = await request(instance.api, "/approval-cases/case_supplier_incomplete/reject", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "reject-blank", reason: " " },
    });
    assert.equal(blankRejection.status, 400);
    assert.equal(blankRejection.body.error, "reason_required");
    const rejected = await request(instance.api, "/approval-cases/case_supplier_incomplete/reject", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "reject-incomplete", reason: "Add a complete service line" },
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.approvalCase.status, "rejected");

    const approved = await request(instance.api, "/approval-cases/case_supplier_pending/approve", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "approval-winner", note: "Ready for launch" },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.approvalCase.status, "approved");
    assert.equal(approved.body.approvalCase.version, 2);
    assert.deepEqual(approved.body.publishedServiceIds, ["svc_pending_complete"]);
    assert.equal(approved.body.replayed, false);

    const replayed = await request(instance.api, "/approval-cases/case_supplier_pending/approve", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "approval-winner", note: "Ready for launch" },
    });
    assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
    assert.equal(replayed.body.replayed, true);
    assert.deepEqual(replayed.body.publishedServiceIds, ["svc_pending_complete"]);

    const blankSuspension = await request(instance.api, "/approval-cases/case_supplier_pending/suspend", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 2, requestId: "suspend-blank", reason: "   " },
    });
    assert.equal(blankSuspension.status, 400);
    assert.equal(blankSuspension.body.error, "reason_required");

    const suspended = await request(instance.api, "/approval-cases/case_supplier_pending/suspend", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 2, requestId: "suspend-account", reason: "Safety review" },
    });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
    assert.equal(suspended.body.approvalCase.status, "suspended");
    assert.deepEqual(suspended.body.suspendedServiceIds, ["svc_pending_complete"]);

    const restored = await request(instance.api, "/approval-cases/case_supplier_pending/restore", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 3, requestId: "restore-account", note: "Account review cleared" },
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.approvalCase.status, "approved");

    const beforeLineReview = (await request(instance.api, "/supplier-services/svc_pending_complete", {
      subject: "clerk_ops",
    })).body.service;
    assert.equal(beforeLineReview.state, "suspended");
    const lineRestored = await request(instance.api, "/supplier-services/svc_pending_complete/verify", {
      method: "POST", subject: "clerk_ops", body: { reason: "Line reviewed" },
    });
    assert.equal(lineRestored.status, 200, JSON.stringify(lineRestored.body));
    assert.equal(lineRestored.body.service.state, "live");

    const persisted = await loadStore(database);
    const caseEvents = persisted.approvalCaseEvents.filter((event) => event.approvalCaseId === "case_supplier_pending");
    const caseNotices = persisted.notifications.filter((notice) => notice.approvalCaseId === "case_supplier_pending");
    const caseAudits = persisted.auditLog.filter((entry) => entry.entityId === "case_supplier_pending");
    assert.equal(caseEvents.length, 3);
    assert.deepEqual(caseNotices.map((notice) => `${notice.userId}:${notice.type}`).sort(), [
      "user_ops:ops_approval_decision",
      "user_ops:ops_approval_decision",
      "user_ops:ops_approval_decision",
      "user_super:ops_approval_decision",
      "user_super:ops_approval_decision",
      "user_super:ops_approval_decision",
      "user_supplier_pending:approval_approved",
      "user_supplier_pending:approval_restored",
      "user_supplier_pending:approval_suspended",
    ]);
    assert.equal(caseAudits.length, 3);
    assert.deepEqual(caseEvents.map((event) => event.requestId), [
      "approval-winner",
      "suspend-account",
      "restore-account",
    ]);
    const service = persisted.supplierServices.find((candidate) => candidate.id === "svc_pending_complete");
    assert.equal(service.state, "live");
    assert.equal(service.approvalSuspensionPreviousState, undefined);
    assert.equal(persisted.supplierServices.find((candidate) => candidate.id === "svc_pending_incomplete").state, "pending_verification");
    assert.equal(persisted.users.find((candidate) => candidate.id === "user_supplier_pending").verificationStatus, "approved");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("a suspended shop is reinstated with the lines that went down with it in one decision", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const banner = store.supplierServices.find((service) => service.id === "svc_banner");
    store.supplierServices.push(
      { ...banner, id: "svc_signage" },
      {
        ...banner, id: "svc_individual", state: "suspended", suspendedAt: "2026-09-10T00:00:00.000Z",
        suspendedBy: "user_ops", suspendReason: "Blurry sample photos",
      },
      // Suspended through the legacy route before it tagged lines with the case.
      {
        ...banner, id: "svc_historic", state: "suspended", suspendedAt: "2026-09-01T00:00:00.000Z",
        suspendedBy: "user_ops", suspendReason: "supplier_verification_suspended",
      },
    );
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    // How Dara Blueprint was suspended on 18 Sep.
    const legacy = await request(instance.api, "/users/user_supplier/verification", {
      method: "POST", subject: "clerk_super", body: { status: "suspended", reason: "Unpaid penalty" },
    });
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));

    const queue = await request(instance.api, "/approval-cases?status=suspended&kind=supplier", { subject: "clerk_super" });
    assert.equal(queue.status, 200, JSON.stringify(queue.body));
    const listed = queue.body.approvalCases.find((approvalCase) => approvalCase.id === "case_supplier");
    assert.equal(listed.status, "suspended");
    assert.equal(listed.suspensionReason, "Unpaid penalty");
    assert.equal(listed.decidedBy, "user_super");
    assert.equal(listed.decidedByName, "Super");
    assert.ok(Date.parse(listed.decidedAt) > Date.parse(AT));

    const detail = await request(instance.api, "/approval-cases/case_supplier", { subject: "clerk_super" });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const lines = Object.fromEntries(detail.body.suspendedServiceLines.map((line) => [line.id, line]));
    assert.deepEqual(Object.keys(lines).sort(), ["svc_banner", "svc_historic", "svc_individual", "svc_signage"]);
    assert.equal(lines.svc_banner.suspendedWithAccount, true);
    assert.equal(lines.svc_banner.suspendReason, "Unpaid penalty");
    assert.equal(lines.svc_banner.name, "Marketing & Promotional Collateral");
    assert.ok(lines.svc_banner.suspendedAt);
    assert.equal(lines.svc_signage.suspendedWithAccount, true);
    assert.equal(lines.svc_historic.suspendedWithAccount, true);
    assert.equal(lines.svc_individual.suspendedWithAccount, false);
    const version = detail.body.approvalCase.version;

    const refused = await request(instance.api, "/approval-cases/case_supplier/restore", {
      method: "POST", subject: "clerk_super",
      body: {
        expectedVersion: version, requestId: "reinstate-refused", note: "Penalty settled",
        restoreServiceIds: ["svc_banner", "svc_individual", "svc_nowhere"],
      },
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, "service_not_restorable");
    assert.deepEqual(refused.body.serviceIds, ["svc_individual", "svc_nowhere"]);

    const beforeRestore = await loadStore(database);
    assert.equal(beforeRestore.approvalCases.find((candidate) => candidate.id === "case_supplier").status, "suspended");
    assert.equal(beforeRestore.supplierServices.find((service) => service.id === "svc_banner").state, "suspended");
    const noticeIds = new Set(beforeRestore.notifications.map((notice) => notice.id));

    const restored = await request(instance.api, "/approval-cases/case_supplier/restore", {
      method: "POST", subject: "clerk_super",
      body: {
        expectedVersion: version, requestId: "reinstate", note: "Penalty settled",
        restoreServiceIds: ["svc_banner", "svc_historic"],
      },
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.approvalCase.status, "approved");
    assert.deepEqual(restored.body.restoredServiceIds, ["svc_banner", "svc_historic"]);
    assert.deepEqual(restored.body.suspendedServiceLines.map((line) => line.id).sort(), ["svc_individual", "svc_signage"]);

    const persisted = await loadStoreEventually(
      database,
      (store) => store.notifications.some((notice) => !noticeIds.has(notice.id) && notice.userId === "user_supplier"),
    );
    const state = (id) => persisted.supplierServices.find((service) => service.id === id);
    for (const id of ["svc_banner", "svc_historic"]) {
      assert.equal(state(id).state, "live");
      assert.equal(state(id).suspendReason, null);
      assert.equal(state(id).suspendedAt, null);
      assert.equal(state(id).suspendedBy, null);
    }
    assert.equal(state("svc_signage").state, "suspended");
    assert.equal(state("svc_individual").state, "suspended");

    const lineAudits = persisted.auditLog.filter((entry) => entry.action === "service.restore");
    assert.deepEqual(lineAudits.map((entry) => entry.entityId).sort(), ["svc_banner", "svc_historic"]);
    for (const entry of lineAudits) {
      assert.equal(entry.actorId, "user_super");
      assert.equal(entry.reason, "Penalty settled");
      assert.equal(entry.detail.approvalCaseId, "case_supplier");
    }

    const supplierNotices = persisted.notifications.filter(
      (notice) => !noticeIds.has(notice.id) && notice.userId === "user_supplier",
    );
    assert.deepEqual(
      supplierNotices.map((notice) => `${notice.type}:${notice.title}`),
      ["approval_restored:Your shop is back on GRIDGO"],
    );
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("racing approval decisions have one PostgreSQL winner and one set of side effects", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const rider = store.users.find((user) => user.id === "user_rider");
    rider.verificationStatus = "pending";
    const approvalCase = store.approvalCases.find((candidate) => candidate.id === "case_rider");
    approvalCase.status = "pending";
    approvalCase.version = 1;
    delete approvalCase.decidedAt;
    delete approvalCase.decidedBy;
    await saveStore(database, store);
  });
  const firstApi = await startApi();
  const secondApi = await startApi();
  try {
    const [approve, reject] = await Promise.all([
      request(firstApi.api, "/approval-cases/case_rider/approve", {
        method: "POST", subject: "clerk_super",
        body: { expectedVersion: 1, requestId: "race-approve" },
      }),
      request(secondApi.api, "/approval-cases/case_rider/reject", {
        method: "POST", subject: "clerk_super",
        body: { expectedVersion: 1, requestId: "race-reject", reason: "Race rejection" },
      }),
    ]);
    assert.deepEqual([approve.status, reject.status].sort(), [200, 409]);
    const loser = approve.status === 409 ? approve : reject;
    assert.equal(loser.body.error, "approval_already_decided", JSON.stringify(loser.body));

    const persisted = await loadStore(database);
    const events = persisted.approvalCaseEvents.filter((event) => event.approvalCaseId === "case_rider");
    const notices = persisted.notifications.filter((notice) => notice.approvalCaseId === "case_rider");
    const audits = persisted.auditLog.filter((entry) => entry.entityId === "case_rider");
    assert.equal(events.length, 1);
    assert.deepEqual(notices.map((notice) => `${notice.userId}:${notice.type}`).sort(), [
      "user_ops:ops_approval_decision",
      `user_ops:rider_${approve.status === 200 ? "approved" : "rejected"}`,
      `user_rider:rider_${approve.status === 200 ? "approved" : "rejected"}`,
      "user_super:ops_approval_decision",
      `user_super:rider_${approve.status === 200 ? "approved" : "rejected"}`,
    ]);
    assert.equal(audits.length, 1);
    assert.equal(persisted.approvalCases.find((candidate) => candidate.id === "case_rider").version, 2);
  } finally {
    for (const instance of [firstApi, secondApi]) instance.child.kill("SIGTERM");
    await Promise.all([firstApi, secondApi].map(
      (instance) => new Promise((resolve) => instance.child.once("exit", resolve)),
    ));
    await database.close();
  }
});

test("role demotion and re-promotion reset the approval case so a returnee re-earns approval", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const demoted = await request(instance.api, "/users/user_supplier/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "client", reason: "offboarding" },
    });
    assert.equal(demoted.status, 200, JSON.stringify(demoted.body));
    assert.equal(demoted.body.user.role, "client");
    const demotedProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(demotedProjection.status, 403);
    assert.equal(demotedProjection.body.error, "supplier_account_not_found");

    const repromoted = await request(instance.api, "/users/user_supplier/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "supplier", reason: "returning" },
    });
    assert.equal(repromoted.status, 200, JSON.stringify(repromoted.body));
    assert.equal(repromoted.body.user.verificationStatus, "unverified");
    const repromotedProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(repromotedProjection.status, 200, JSON.stringify(repromotedProjection.body));
    assert.equal(repromotedProjection.body.approvalCase.status, "pending");
    assert.equal(repromotedProjection.body.approvalCase.decidedAt, null);
    assert.equal(repromotedProjection.body.capabilities.receiveJobOffers, false);
    assert.equal(repromotedProjection.body.capabilities.acceptJobs, true, 'a pending supplier can finish existing work');

    assert.equal((await request(instance.api, "/users/user_rider/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "client" },
    })).status, 200);
    const riderBack = await request(instance.api, "/users/user_rider/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "rider" },
    });
    assert.equal(riderBack.status, 200, JSON.stringify(riderBack.body));
    assert.equal(riderBack.body.user.verificationStatus, "unverified");
    const riderProjection = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider" });
    assert.equal(riderProjection.status, 200, JSON.stringify(riderProjection.body));
    assert.equal(riderProjection.body.approvalCase.status, "pending");
    assert.equal(riderProjection.body.capabilities.receiveDispatchOffers, false);

    const blankSuspend = await request(instance.api, "/users/user_supplier/verification", {
      method: "POST", subject: "clerk_super", body: { status: "suspended", reason: "   " },
    });
    assert.equal(blankSuspend.status, 200, JSON.stringify(blankSuspend.body));
    const suspendedProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(suspendedProjection.body.approvalCase.status, "suspended");
    assert.equal(suspendedProjection.body.approvalCase.suspensionReason, "Verification suspended");

    const blankReject = await request(instance.api, "/users/user_rider/verification", {
      method: "POST", subject: "clerk_super", body: { status: "rejected", reason: "   " },
    });
    assert.equal(blankReject.status, 200, JSON.stringify(blankReject.body));
    const rejectedProjection = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider" });
    assert.equal(rejectedProjection.body.approvalCase.status, "rejected");
    assert.equal(rejectedProjection.body.approvalCase.rejectionReason, "Verification rejected");

    const persisted = await loadStore(database);
    const supplierCase = persisted.approvalCases.find((approvalCase) => approvalCase.id === "case_supplier");
    assert.equal(supplierCase.status, "suspended");
    const supplierEvents = persisted.approvalCaseEvents.filter((event) => event.approvalCaseId === "case_supplier");
    assert.equal(supplierEvents.length, 2);
    assert.ok(supplierEvents.some((event) => event.fromStatus === "approved" && event.toStatus === "pending"));
    assert.ok(supplierEvents.some((event) => event.fromStatus === "pending" && event.toStatus === "suspended"));
    assert.equal(supplierEvents.every((event) => event.reason == null), true);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("direct supplier and rider role switches never transfer approval across kinds", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const switched = await request(instance.api, "/users/user_supplier/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "rider", reason: "kind switch" },
    });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    assert.equal(switched.body.user.role, "rider");
    assert.equal(switched.body.user.verificationStatus, "unverified");
    assert.equal(Object.hasOwn(switched.body.user, "verifiedAt"), false);
    const supplierGone = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(supplierGone.status, 403);
    assert.equal(supplierGone.body.error, "supplier_account_not_found");
    const asRider = await request(instance.api, "/auth/me/rider", { subject: "clerk_supplier" });
    assert.equal(asRider.status, 200, JSON.stringify(asRider.body));
    assert.deepEqual(asRider.body.membership, { role: "rider" });
    assert.equal(asRider.body.approvalCase, null);
    assert.equal(asRider.body.capabilities.receiveDispatchOffers, false);
    assert.equal(asRider.body.capabilities.acceptAssignments, false);

    const switchedBack = await request(instance.api, "/users/user_supplier/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "supplier", reason: "switch back" },
    });
    assert.equal(switchedBack.status, 200, JSON.stringify(switchedBack.body));
    assert.equal(switchedBack.body.user.verificationStatus, "unverified");
    const backProjection = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(backProjection.status, 200, JSON.stringify(backProjection.body));
    assert.equal(backProjection.body.approvalCase.status, "pending");
    assert.equal(backProjection.body.approvalCase.decidedAt, null);
    assert.equal(backProjection.body.capabilities.receiveJobOffers, false);
    assert.equal(backProjection.body.capabilities.acceptJobs, true, 'pending supplier work no longer requires identity approval');

    const riderSwitch = await request(instance.api, "/users/user_rider/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "supplier" },
    });
    assert.equal(riderSwitch.status, 200, JSON.stringify(riderSwitch.body));
    assert.equal(riderSwitch.body.user.verificationStatus, "unverified");
    const riderAsSupplier = await request(instance.api, "/auth/me/supplier", { subject: "clerk_rider" });
    assert.equal(riderAsSupplier.status, 200, JSON.stringify(riderAsSupplier.body));
    assert.equal(riderAsSupplier.body.approvalCase, null);
    assert.equal(riderAsSupplier.body.capabilities.receiveJobOffers, false);
    assert.equal((await request(instance.api, "/users/user_rider/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "rider" },
    })).status, 200);
    const riderBackProjection = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider" });
    assert.equal(riderBackProjection.status, 200, JSON.stringify(riderBackProjection.body));
    assert.equal(riderBackProjection.body.approvalCase.status, "pending");
    assert.equal(riderBackProjection.body.capabilities.receiveDispatchOffers, false);

    const persisted = await loadStore(database);
    const supplierCase = persisted.approvalCases.find((approvalCase) => approvalCase.id === "case_supplier");
    assert.equal(supplierCase.status, "pending");
    assert.equal(supplierCase.decidedAt, undefined);
    assert.equal(supplierCase.decidedBy, undefined);
    const riderCase = persisted.approvalCases.find((approvalCase) => approvalCase.id === "case_rider");
    assert.equal(riderCase.status, "pending");
    const resetEvents = persisted.approvalCaseEvents.filter(
      (event) => event.fromStatus === "approved" && event.toStatus === "pending",
    );
    assert.deepEqual(
      resetEvents.map((event) => event.approvalCaseId).sort(),
      ["case_rider", "case_supplier"],
    );
    const finalUsers = persisted.users.filter((candidate) => ["user_supplier", "user_rider"].includes(candidate.id));
    for (const candidate of finalUsers) {
      assert.equal(candidate.verificationStatus, "unverified");
      assert.equal(candidate.verifiedAt, undefined);
      assert.equal(candidate.verifiedBy, undefined);
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("PostgreSQL-backed order, payment, role, and payout behavior survives API restart", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  let instance = await startApi();
  try {
    const health = await request(instance.api, "/health");
    assert.equal(health.body.database.status, "available");
    assert.equal(health.body.commit, "api-postgres-test");
    assert.equal((await request(instance.api, "/orders")).status, 401);
    assert.equal((await request(instance.api, "/orders", { method: "POST", subject: "clerk_supplier", body: { productId: "prod_tarpaulin" } })).status, 403);
    assert.equal((await request(instance.api, "/auth/login", { method: "POST", body: { email: "client@gridgo.test", password: "anything" } })).status, 404);
    assert.equal((await request(instance.api, "/auth/signup", { method: "POST", body: {} })).status, 404);

    const promoted = await request(instance.api, "/users/user_promote/role", { method: "PATCH", subject: "clerk_super", body: { role: "supplier", reason: "approved onboarding" } });
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    assert.equal(promoted.body.user.role, "supplier");
    assert.equal(promoted.body.user.verificationStatus, "unverified");
    assert.equal(Object.hasOwn(promoted.body.user, "accountType"), false);
    const promotedIdentity = await request(instance.api, "/auth/me", { subject: "clerk_promote" });
    assert.equal(promotedIdentity.body.user.role, "supplier");
    assert.deepEqual(promotedIdentity.body.memberships, [{ role: "supplier" }]);
    const promotedStore = await loadStoreEventually(
      database,
      (store) => store.userRoleMemberships.some(
        (membership) => membership.userId === "user_promote" && membership.role === "supplier",
      ),
    );
    assert.deepEqual(
      promotedStore.userRoleMemberships
        .filter((membership) => membership.userId === "user_promote")
        .map((membership) => membership.role),
      ["supplier"],
    );
    assert.equal(
      promotedStore.auditLog.some(
        (entry) => entry.action === "user.role_change" && entry.entityId === "user_promote",
      ),
      true,
    );

    const demoted = await request(instance.api, "/users/user_super/role", { method: "PATCH", subject: "clerk_super", body: { role: "client" } });
    assert.equal(demoted.status, 409, JSON.stringify(demoted.body));
    assert.equal(demoted.body.error, "last_super_admin");
    assert.equal((await request(instance.api, "/auth/me", { subject: "clerk_super" })).body.user.role, "super_admin");

    const movedShopPoint = { lat: 7.065, lng: 125.609, label: "Updated Davao Shop" };
    const movedShop = await request(instance.api, "/users/user_supplier/shop", {
      method: "PATCH", subject: "clerk_supplier", body: { shop: movedShopPoint },
    });
    assert.equal(movedShop.status, 200, JSON.stringify(movedShop.body));
    assert.deepEqual(movedShop.body.user.shop, movedShopPoint);
    const movedShopStore = await loadStoreEventually(
      database,
      (store) => store.supplierProfiles.some(
        (profile) => profile.userId === "user_supplier" && profile.shop.label === movedShopPoint.label,
      ),
    );
    assert.deepEqual(
      movedShopStore.supplierProfiles.find((profile) => profile.userId === "user_supplier").shop,
      movedShopPoint,
    );
    assert.deepEqual(movedShopStore.orders.find((order) => order.id === "ord_payout").pickup, {
      lat: 7.064, lng: 125.6085, label: "Davao Shop",
    });

    const created = await request(instance.api, "/orders", {
      method: "POST",
      subject: "clerk_client",
      body: {
        productId: "prod_tarpaulin", title: "API banner", quantity: 1,
        size: "2m x 3m", material: "13oz tarpaulin", finish: "hemmed",
        address: "Bajada", zone: "davao_central", submit: true,
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const orderId = created.body.order.id;
    for (const state of ["needs_qa", "approved_for_matching"]) {
      const transitioned = await request(instance.api, `/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state } });
      assert.equal(transitioned.status, 200, JSON.stringify(transitioned.body));
    }
    assert.equal((await request(instance.api, `/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned", supplierId: "user_supplier" } })).status, 200);
    const payoutTerms = await request(instance.api, "/supplier-payment-terms", {
      method: "PATCH",
      subject: "clerk_supplier",
      body: { deliveryDownpaymentRateBps: 2500 },
    });
    assert.equal(payoutTerms.status, 200, JSON.stringify(payoutTerms.body));
    for (const supplierSubtotalMinor of [null, "", "100000"]) {
      const invalidSubtotal = await request(instance.api, `/orders/${orderId}/transition`, {
        method: "POST", subject: "clerk_supplier", body: { state: "supplier_accepted", supplierSubtotalMinor },
      });
      assert.equal(invalidSubtotal.status, 400);
      assert.equal(invalidSubtotal.body.error, "invalid_supplier_subtotal");
    }
    const accepted = await request(instance.api, `/orders/${orderId}/transition`, { method: "POST", subject: "clerk_supplier", body: { state: "supplier_accepted", supplierSubtotalMinor: 100000 } });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.order.state, "awaiting_checkout");
    assert.deepEqual(accepted.body.order.pendingQuote.supplierShop, movedShopPoint);
    assert.deepEqual(
      {
        size: accepted.body.order.pendingQuote.orderLines[0].size,
        material: accepted.body.order.pendingQuote.orderLines[0].material,
        finish: accepted.body.order.pendingQuote.orderLines[0].finish,
      },
      { size: "2m x 3m", material: "13oz tarpaulin", finish: "hemmed" },
    );
    const pendingWithoutReason = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST",
      subject: "clerk_supplier",
      body: { state: "supplier_accepted", supplierSubtotalMinor: 100000 },
    });
    assert.equal(pendingWithoutReason.status, 400);
    assert.equal(pendingWithoutReason.body.error, "quote_supersession_reason_required");
    const pendingSuperseded = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST",
      subject: "clerk_supplier",
      body: { state: "supplier_accepted", supplierSubtotalMinor: 100000, reason: "Corrected quote details" },
    });
    assert.equal(pendingSuperseded.status, 200, JSON.stringify(pendingSuperseded.body));
    assert.equal(pendingSuperseded.body.order.pendingQuote.version, 2);
    const quoteInbox = (await loadStore(database)).notifications;
    for (const [userId, appRole] of [["user_ops", "ops_admin"], ["user_super", "super_admin"]]) {
      const quoteRows = quoteInbox.filter((n) => n.orderId === orderId && n.userId === userId && n.appRole === appRole && n.type === "ops_order_progress" && n.title === `Quote ready · ${orderId}`);
      assert.equal(quoteRows.length, 2);
      assert.notEqual(quoteRows[0].occurrenceKey, quoteRows[1].occurrenceKey);
    }
    const pendingSupersessionStore = await loadStoreEventually(
      database,
      (store) => store.auditLog.some(
        (entry) => entry.action === "order.quote_superseded" && entry.orderId === orderId,
      ),
    );
    assert.equal(
      pendingSupersessionStore.auditLog.some(
        (entry) => entry.action === "order.quote_superseded"
          && entry.orderId === orderId
          && entry.reason === "Corrected quote details"
          && entry.detail.priorQuoteVersion === 1,
      ),
      true,
    );
    const pickupContained = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST",
      subject: "clerk_client",
      body: { state: "awaiting_initial_payment", quoteVersion: 2, fulfillmentMode: "pickup", paymentPlan: "pickup_full_online" },
    });
    assert.equal(pickupContained.status, 409);
    assert.equal(pickupContained.body.error, "pickup_fulfillment_not_available");
    const committed = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST",
      subject: "clerk_client",
      body: { state: "awaiting_initial_payment", quoteVersion: 2, fulfillmentMode: "delivery", paymentPlan: "delivery_online" },
    });
    assert.equal(committed.status, 200, JSON.stringify(committed.body));
    assert.equal(committed.body.order.state, "awaiting_initial_payment");
    assert.equal(committed.body.order.serviceFeeMinor, 10000);
    assert.deepEqual(committed.body.order.acceptedQuote.supplierShop, movedShopPoint);
    assert.equal(committed.body.order.acceptedQuote.orderLines[0].material, "13oz tarpaulin");

    const superseded = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST",
      subject: "clerk_supplier",
      body: { state: "supplier_accepted", supplierSubtotalMinor: 120000, reason: "Client requested a revised specification" },
    });
    assert.equal(superseded.status, 200, JSON.stringify(superseded.body));
    assert.equal(superseded.body.order.state, "awaiting_checkout");
    assert.equal(superseded.body.order.pendingQuote.version, 3);
    const staleQuote = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST",
      subject: "clerk_client",
      body: { state: "awaiting_initial_payment", quoteVersion: 2, fulfillmentMode: "delivery", paymentPlan: "delivery_online" },
    });
    assert.equal(staleQuote.status, 409);
    assert.equal(staleQuote.body.error, "quote_stale");
    const recommitted = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST",
      subject: "clerk_client",
      body: { state: "awaiting_initial_payment", quoteVersion: 3, fulfillmentMode: "delivery", paymentPlan: "delivery_online" },
    });
    assert.equal(recommitted.status, 200, JSON.stringify(recommitted.body));
    assert.equal(recommitted.body.order.serviceFeeMinor, 12000);

    // Legacy route names remain compatibility aliases for the canonical codes.
    assert.equal((await request(instance.api, `/orders/${orderId}/payments/downpayment/submit`, { method: "POST", subject: "clerk_client", body: { method: "qr_manual", reference: "DP-API" } })).status, 200);
    assert.equal((await request(instance.api, `/orders/${orderId}/payments/downpayment/confirm`, { method: "POST", subject: "clerk_supplier", body: {} })).status, 403);
    const confirmed = await request(instance.api, `/orders/${orderId}/payments/downpayment/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.order.state, "payment_authorized");

    assert.equal((await request(instance.api, `/orders/${orderId}/payments/balance/submit`, { method: "POST", subject: "clerk_client", body: { method: "qr_manual", reference: "BAL-API" } })).status, 200);
    assert.equal((await request(instance.api, `/orders/${orderId}/payments/balance/confirm`, { method: "POST", subject: "clerk_ops", body: {} })).status, 200);
    for (const state of ["production", "ready_for_dispatch"]) {
      const transitioned = await request(instance.api, `/orders/${orderId}/transition`, { method: "POST", subject: "clerk_supplier", body: { state } });
      assert.equal(transitioned.status, 200, `${JSON.stringify(transitioned.body)}\n${instance.output()}`);
      if (state === "production") {
        await database.transaction(async () => {
          const store = await loadStore(database);
          store.files.push({ fileId: "file_start_progress", ownerId: "user_supplier", purpose: "fulfilment_proof",
            originalFilename: "start.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg",
            size: 100, state: "ready", objectKey: "proof/start.jpg", createdAt: AT, readyAt: AT,
            references: [{ type: "order", id: orderId, field: "fulfilmentProofFileIds", milestoneCode: "production_started" }] });
          store.files.push({ ...structuredClone(store.files.at(-1)), fileId: "file_start_packing", purpose: "finished_product_photo", objectKey: "packing/start.jpg", references: [{ type: "order", id: orderId, field: "packingPhotoFileIds" }] });
          await saveStore(database, store);
        });
        assert.equal((await request(instance.api, `/orders/${orderId}/production-finished`, { method: 'POST', subject: 'clerk_supplier', body: {} })).status, 200);
        assert.equal((await request(instance.api, `/orders/${orderId}/production-review`, { method: 'POST', subject: 'clerk_ops', body: { decision: 'approved' } })).status, 200);
        // The escrow split of the shop's own price, snapshotted when the quote
        // was accepted, and starting the press pays nobody: every stage waits
        // for its proof and a person.
        assert.equal(transitioned.body.order.payoutPlanVersion, 2);
        assert.deepEqual(
          transitioned.body.order.payoutMilestones.map(({ code, amountMinor, status }) => ({ code, amountMinor, status })),
          [
            { code: "production_started", amountMinor: 48000, status: "pending_pof" },
            { code: "delivered", amountMinor: 42000, status: "pending_pof" },
            { code: "issue_window", amountMinor: 30000, status: "pending_pof" },
          ],
        );
      }
    }
    assert.equal((await request(instance.api, `/dispatch/${orderId}/accept`, { method: "POST", subject: "clerk_rider", body: {} })).status, 200);
    const checks = ["quantity_match", "specification_match", "visible_defects", "packaging_integrity", "documentation", "supplier_sign_off"]
      .map((code) => ({ code, passed: true }));
    const inspected = await request(instance.api, `/dispatch/${orderId}/pickup-checklist`, { method: 'POST', subject: 'clerk_rider', body: { checks, counts: [{ lineItemId: null, countedQuantity: 1 }] } });
    assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
    assert.equal(inspected.body.order.state, 'rider_assigned');
    // The supplier's signature on the rider's phone, written straight into the
    // store: the transition is what is under test here, not the pad.
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.files.push({ fileId: "file_sign", ownerId: "user_rider", purpose: "handoff_signature", originalFilename: "pickup-signature.png", declaredContentType: "image/png", detectedContentType: "image/png", size: 10, state: "ready", objectKey: "rider/pickup-signature.png", references: [{ type: "order", id: orderId, field: "handoffSignatureFileIds", inspectionId: inspected.body.order.pickupChecklist.inspectionId }], createdAt: AT });
      store.files.push({ ...structuredClone(store.files.at(-1)), fileId: 'file_rider_packed', purpose: 'packing_photo', objectKey: 'rider/packed.png',
        references: [{ type: 'order', id: orderId, field: 'packingPhotoFileIds', inspectionId: inspected.body.order.pickupChecklist.inspectionId }] });
      await saveStore(database, store);
    });
    assert.equal((await request(instance.api, `/dispatch/${orderId}/pickup-confirm`, { method: "POST", subject: "clerk_rider", body: { signature: { fileId: "file_sign", signerName: "Ana Reyes" } } })).status, 200);
    assert.equal((await request(instance.api, `/orders/${orderId}/transition`, { method: "POST", subject: "clerk_rider", body: { state: "out_for_delivery" } })).status, 200);

    const released = await request(instance.api, "/orders/ord_payout/milestones/printing/release", { method: "POST", subject: "clerk_ops", body: {} });
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.equal(released.body.milestone.status, "released");
    const payout = await request(instance.api, "/orders/ord_payout/transition", { method: "POST", subject: "clerk_ops", body: { state: "payout_released" } });
    assert.equal(payout.status, 200, JSON.stringify(payout.body));
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
  }

  instance = await startApi();
  try {
    const persistedPayment = await request(instance.api, "/orders", { subject: "clerk_ops" });
    const lifecycleOrder = persistedPayment.body.orders.find((order) => order.title === "API banner");
    assert.equal(lifecycleOrder.payments.initial.status, "confirmed");
    assert.equal(lifecycleOrder.payments.final_online.status, "confirmed");
    assert.equal(lifecycleOrder.state, "out_for_delivery");
    assert.equal(persistedPayment.body.orders.find((order) => order.id === "ord_payout").state, "payout_released");
    assert.equal(persistedPayment.body.orders.find((order) => order.id === "ord_expired").state, "completed");
    const evidence = { scenario: "Order, revised quote, confirmed payments and inboxes survive API restart", inboxes: {}, riderMaps: {} };
    for (const [subject, role] of [["clerk_ops", "ops_admin"], ["clerk_super", "super_admin"]]) {
      const inbox = await request(instance.api, "/notifications?limit=100", {
        subject, headers: { "X-GRIDGO-Role": role },
      });
      assert.equal(inbox.status, 200);
      const rows = inbox.body.notifications.filter((n) => n.orderId === lifecycleOrder.id);
      assert.equal(rows.filter((n) => n.type === "ops_payment_confirmed").length, 2);
      assert.equal(rows.filter((n) => n.title === `Quote ready · ${lifecycleOrder.id}`).length, 3);
      assert.ok(rows.every((n) => !Object.hasOwn(n, "occurrenceKey")));
      evidence.inboxes[role] = { status: inbox.status, notifications: rows };
    }
    const recordedAt = new Date().toISOString();
    const ping = await request(instance.api, `/dispatch/${lifecycleOrder.id}/location`, {
      method: "POST", subject: "clerk_rider",
      body: { lat: 7.07, lng: 125.61, accuracy: 5, recordedAt },
    });
    assert.equal(ping.status, 201, JSON.stringify(ping.body));
    evidence.locationSubmission = ping;
    for (const subject of ["clerk_ops", "clerk_super"]) {
      const map = await request(instance.api, "/ops/riders/locations", { subject });
      assert.equal(map.status, 200);
      assert.deepEqual(map.body.riders, [{ riderId: "user_rider", name: "Rider", vehicleType: "motorcycle", plateNumber: "GRIDGO-1",
        orderId: lifecycleOrder.id, orderTitle: "API banner", state: "out_for_delivery", lat: 7.07, lng: 125.61,
        accuracy: 5, at: recordedAt, receivedAt: ping.body.ping.receivedAt,
        lastUpdatedAt: recordedAt, ageSeconds: map.body.riders[0].ageSeconds, stale: false,
        pickup: lifecycleOrder.pickup ?? null, dropoff: lifecycleOrder.dropoff ?? null }]);
      assert.ok(map.body.riders[0].ageSeconds >= 0 && map.body.riders[0].ageSeconds < 120);
      evidence.riderMaps[subject] = map;
    }
    const denied = await request(instance.api, "/ops/riders/locations", { subject: "clerk_client" });
    assert.equal(denied.status, 403);
    evidence.clientMapAccess = denied;
    evidence.persistedInboxRows = (await database.query(
      "SELECT user_id, data->>'appRole' AS app_role, type, data->>'title' AS title FROM notifications WHERE order_id=$1 AND user_id IN ('user_ops','user_super') ORDER BY user_id, type, title",
      [lifecycleOrder.id],
    )).rows;
    if (process.env.GRIDGO_TEST_EVIDENCE_DIR) {
      await writeFile(path.join(process.env.GRIDGO_TEST_EVIDENCE_DIR, "order-inboxes-rider-map.json"), JSON.stringify(evidence, null, 2) + "\n");
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("settings use audited compare-and-swap and suppliers govern supported payment terms", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const current = await request(instance.api, "/settings", { subject: "clerk_ops" });
    assert.equal(current.status, 200);
    const clientRead = await request(instance.api, "/settings", { subject: "clerk_client" });
    assert.equal(clientRead.status, 200);
    assert.equal(clientRead.body.settings.serviceFeeRateBps, current.body.settings.serviceFeeRateBps);
    assert.equal(current.body.settings.serviceFeeRateBps, 1000);
    assert.equal(current.body.settings.serviceFeeVisibleToClient, true);
    assert.equal(current.body.settings.physicalInvoiceRequestsEnabled, false);
    assert.equal(clientRead.body.settings.physicalInvoiceRequestsEnabled, false);
    assert.deepEqual(current.body.settings.paymentQr, {
      method: "qr_manual",
      caption: "QR Ph",
      gatewayDisplayName: "Payment gateway",
    });
    assert.equal(current.body.settings.productionNudge.enabled, true);
    assert.equal(current.body.settings.productionNudge.afterValue, 4);
    assert.equal(current.body.settings.productionNudge.afterUnit, "hours");

    assert.equal(current.body.settings.riderCommissionBps, 8000);
    for (const riderCommissionBps of [null, "8500", 8500.5, -1, 10001]) {
      const invalid = await request(instance.api, "/settings", {
        method: "PATCH", subject: "clerk_super",
        body: { expectedVersion: current.body.version, riderCommissionBps, reason: "Invalid rider rate" },
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error, "invalid_rider_commission_rate");
    }
    for (const subject of ["clerk_ops", "clerk_rider", "clerk_client", "clerk_supplier"]) {
      const denied = await request(instance.api, "/settings", {
        method: "PATCH", subject,
        body: { expectedVersion: current.body.version, riderCommissionBps: 7000, reason: "Forbidden rate" },
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error, "forbidden");
    }
    const badNudge = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: {
        expectedVersion: current.body.version,
        productionNudge: { ...current.body.settings.productionNudge, afterValue: "4" },
        reason: "String wait",
      },
    });
    assert.equal(badNudge.status, 400);
    assert.equal(badNudge.body.error, "invalid_production_nudge");
    assert.equal(badNudge.body.field, "productionNudge.afterValue");

    const noReason = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: { expectedVersion: current.body.version, serviceFeeRateBps: 1250 },
    });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error, "settings_reason_required");

    const stale = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: { expectedVersion: current.body.version - 1, serviceFeeRateBps: 1250, reason: "Pilot fee update" },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "settings_version_conflict");

    const stringRate = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: { expectedVersion: current.body.version, serviceFeeRateBps: "1000", reason: "Invalid string rate" },
    });
    assert.equal(stringRate.status, 400);
    assert.equal(stringRate.body.error, "invalid_service_fee_rate");

    const stringDeliveryFee = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: {
        expectedVersion: current.body.version,
        deliveryFeeBands: current.body.settings.deliveryFeeBands.map((band, i) => i === 0 ? { ...band, feeMinor: "2500" } : band),
        reason: "Invalid string delivery fee",
      },
    });
    assert.equal(stringDeliveryFee.status, 400);
    assert.equal(stringDeliveryFee.body.error, "invalid_money");

    const updated = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: {
        expectedVersion: current.body.version, serviceFeeRateBps: 1250, reason: "Pilot fee update",
        deliveryFeeBands: current.body.settings.deliveryFeeBands.map((band, i) => i === 3
          ? { ...band, baseFeeMinor: 8000, perKmMinor: 1200 } : band),
      },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.version, current.body.version + 1);
    assert.equal(updated.body.settings.serviceFeeRateBps, 1250);
    const persistedSettings = (await request(instance.api, "/settings", { subject: "clerk_ops" })).body.settings;
    assert.deepEqual(persistedSettings.deliveryFeeBands, [
      { zone: "nearby", label: "Nearby", maxDistanceMeters: 5000, feeMinor: 8900 },
      { zone: "away", label: "Away", maxDistanceMeters: 10000, feeMinor: 14900 },
      { zone: "long_distance", label: "Long Distance", maxDistanceMeters: 15000, feeMinor: 22900 },
      { zone: "out_of_zone", label: "Out of Zone", maxDistanceMeters: null, baseFeeMinor: 8000, perKmMinor: 1200 },
    ]);
    assert.equal(updated.body.settings.serviceFeeVisibleToClient, true);

    const opsAudit = await request(instance.api, "/audit", { subject: "clerk_ops" });
    assert.equal(opsAudit.status, 403);
    assert.equal(opsAudit.body.error, "forbidden");
    const superAudit = await request(instance.api, "/audit", { subject: "clerk_super" });
    assert.equal(superAudit.status, 200);
    assert.equal(
      superAudit.body.audit.some((entry) =>
        entry.action === "settings.operational_update" && entry.reason === "Pilot fee update"),
      true,
    );

    const hidden = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: {
        expectedVersion: updated.body.version,
        serviceFeeVisibleToClient: false,
        reason: "Hide the client service-fee row",
      },
    });
    assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
    assert.equal(hidden.body.settings.serviceFeeVisibleToClient, false);
    assert.equal(hidden.body.settings.serviceFeeRateBps, 1250);
    assert.equal(hidden.body.settings.physicalInvoiceRequestsEnabled, false);

    const badPaper = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: {
        expectedVersion: hidden.body.version,
        physicalInvoiceRequestsEnabled: "yes",
        reason: "Bad printed-invoice switch",
      },
    });
    assert.equal(badPaper.status, 400);
    assert.equal(badPaper.body.error, "invalid_physical_invoice_requests");

    const paper = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: {
        expectedVersion: hidden.body.version,
        physicalInvoiceRequestsEnabled: true,
        reason: "Accept printed-invoice requests",
      },
    });
    assert.equal(paper.status, 200, JSON.stringify(paper.body));
    assert.equal(paper.body.settings.physicalInvoiceRequestsEnabled, true);
    const clientSeesPaper = await request(instance.api, "/settings", { subject: "clerk_client" });
    assert.equal(clientSeesPaper.body.settings.physicalInvoiceRequestsEnabled, true);

    let version = paper.body.version;
    for (const [subject, riderCommissionBps] of [["clerk_super", 7000], ["clerk_super", 8500]]) {
      const changed = await request(instance.api, "/settings", {
        method: "PATCH", subject,
        body: { expectedVersion: version, riderCommissionBps, reason: "Rider rate update" },
      });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert.equal(changed.body.settings.riderCommissionBps, riderCommissionBps);
      assert.equal(changed.body.version, version + 1);
      const staleRate = await request(instance.api, "/settings", {
        method: "PATCH", subject,
        body: { expectedVersion: version, riderCommissionBps: 6000, reason: "Stale rate" },
      });
      assert.equal(staleRate.status, 409);
      assert.equal(staleRate.body.error, "settings_version_conflict");
      version = changed.body.version;
    }


    const defaults = await request(instance.api, "/supplier-payment-terms", { subject: "clerk_supplier" });
    assert.equal(defaults.status, 200, JSON.stringify(defaults.body));
    assert.equal(defaults.body.terms.deliveryDownpaymentRateBps, 0);

    const terms = await request(instance.api, "/supplier-payment-terms", {
      method: "PATCH",
      subject: "clerk_supplier",
      body: {
        deliveryDownpaymentRateBps: 2500,
        pickupFullOnlineEnabled: false,
        pickupDownpaymentStoreEnabled: true,
        pickupDownpaymentRateBps: 2500,
      },
    });
    assert.equal(terms.status, 200, JSON.stringify(terms.body));
    assert.equal(terms.body.terms.pickupDownpaymentRateBps, 2500);

    const invalid = await request(instance.api, "/supplier-payment-terms", {
      method: "PATCH",
      subject: "clerk_supplier",
      body: { pickupDownpaymentStoreEnabled: true, pickupDownpaymentRateBps: 0 },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_pickup_downpayment_rate");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test('delivery zone limit updates persist with the settings handshake and preserve order/job snapshots', { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.query(`INSERT INTO order_jobs (id, order_id, supplier_id, state, fulfillment_mode,
    pickup_lat, pickup_lng, pickup_label, dropoff_lat, dropoff_lng, dropoff_label,
    supplier_subtotal_minor, delivery_distance_meters, delivery_fee_minor, estimated_hours, created_at, updated_at)
    VALUES ('job_snapshot', 'ord_payout', 'user_supplier', 'needs_qa', 'delivery',
      7, 125, 'Pickup', 8, 125, 'Dropoff', 100000, 111195, 2500, 24, now(), now())`);
  const instance = await startApi();
  try {
    const current = (await request(instance.api, '/settings', { subject: 'clerk_ops' })).body;
    const before = (await database.query("SELECT * FROM orders WHERE id = 'ord_payout'")).rows;
    const jobsBefore = (await database.query("SELECT * FROM order_jobs WHERE id = 'job_snapshot'")).rows;
    const patch = (body, subject = 'clerk_super') => request(instance.api, '/settings', { method: 'PATCH', subject, body });
    const limits = [1200, 6500, 23000];
    const deliveryFeeBands = current.settings.deliveryFeeBands.map((band, index) => ({
      ...band, maxDistanceMeters: limits[index] ?? null,
    }));
    const input = { expectedVersion: current.version, reason: 'Update delivery zone limits', deliveryFeeBands };
    assert.equal((await patch(input, 'clerk_client')).status, 403);
    assert.equal((await patch(input, 'clerk_supplier')).status, 403);
    assert.equal((await patch(input, 'clerk_rider')).status, 403);
    assert.equal((await patch(input, 'clerk_ops')).status, 403);
    assert.equal((await patch({ ...input, reason: '' })).body.error, 'settings_reason_required');
    assert.equal((await patch({ ...input, expectedVersion: current.version - 1 })).body.error, 'settings_version_conflict');
    for (const [index, limit, error] of [
      [0, 0, 'invalid_delivery_zone_limit'], [0, '1200', 'invalid_delivery_zone_limit'],
      [0, null, 'invalid_delivery_zone_limit'], [1, 1.5, 'invalid_delivery_zone_limit'],
      [2, 100001, 'invalid_delivery_zone_limit'], [1, 1200, 'delivery_zone_limits_not_increasing'],
      [1, 1199, 'delivery_zone_limits_not_increasing'], [2, 6500, 'delivery_zone_limits_not_increasing'],
      [3, 100000, 'invalid_delivery_fee_bands'],
    ]) {
      const invalidBands = structuredClone(deliveryFeeBands);
      invalidBands[index].maxDistanceMeters = limit;
      const invalid = await patch({ ...input, deliveryFeeBands: invalidBands });
      assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
      assert.equal(invalid.body.error, error);
      if (error !== 'invalid_delivery_fee_bands') assert.equal(invalid.body.field, `deliveryFeeBands[${index}].maxDistanceMeters`);
      assert.deepEqual((await request(instance.api, '/settings', { subject: 'clerk_ops' })).body.settings, current.settings);
    }
    const updated = await patch(input);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.version, current.version + 1);
    assert.deepEqual(updated.body.settings.deliveryFeeBands, deliveryFeeBands);
    const { expressRates, expressCheckout, shopLeaderboard, supplierOnboarding, ...clientSettings } = updated.body.settings;
    assert.deepEqual(supplierOnboarding, { autoApproveDocuments: false, unverifiedShopsEnabled: false });
    assert.equal(shopLeaderboard.minimumOrders, 5);
    assert.deepEqual(expressRates, { bwMinor: 300, colourMinor: 500 });
    assert.equal(expressCheckout.paymentConfirmation, 'manual');
    assert.deepEqual((await request(instance.api, '/settings', { subject: 'clerk_client' })).body.settings, clientSettings);
    assert.equal((await patch(input)).body.error, 'settings_version_conflict');
    const store = await loadStoreEventually(database, store => store.settings.deliveryFeeBands[0].maxDistanceMeters === 1200);
    const audit = store.auditLog.find(entry => entry.action === 'settings.operational_update');
    assert.deepEqual(audit.detail.previous.deliveryFeeBands, current.settings.deliveryFeeBands);
    assert.deepEqual(audit.detail.current.deliveryFeeBands, deliveryFeeBands);
    assert.deepEqual((await database.query("SELECT * FROM orders WHERE id = 'ord_payout'")).rows, before);
    assert.deepEqual((await database.query("SELECT * FROM order_jobs WHERE id = 'job_snapshot'")).rows, jobsBefore);
    const existingOrder = await request(instance.api, '/orders/ord_payout', { subject: 'clerk_client' });
    assert.equal(existingOrder.body.order.deliveryFeeMinor, 2500);
    assert.equal(existingOrder.body.order.totalMinor, 112500);
    const unrelated = await patch({ expectedVersion: updated.body.version, reason: 'Adjust issue window', issueWindowHours: 48 }, 'clerk_super');
    assert.equal(unrelated.status, 200);
    assert.deepEqual(unrelated.body.settings.deliveryFeeBands, deliveryFeeBands);
  } finally {
    instance.child.kill('SIGTERM');
    await new Promise(resolve => instance.child.once('exit', resolve));
    await database.close();
  }
});

test("a Super Admin can replace the public payment QR without changing method or caption", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x01, 0x02, 0x03]);
  const instance = await startApi();
  try {
    const missing = await fetch(`${instance.api}/public/payment-qr`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, "payment_qr_not_found");

    const clientUpload = new FormData();
    clientUpload.set("purpose", "payment_qr");
    clientUpload.set("file", new Blob([jpeg], { type: "image/jpeg" }), "gcash-qr.jpg");
    const clientDenied = await fetch(`${instance.api}/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token("clerk_client")}` },
      body: clientUpload,
    });
    const clientDeniedBody = await clientDenied.json();
    assert.equal(clientDenied.status, 403, JSON.stringify(clientDeniedBody));
    assert.equal(clientDeniedBody.error, "forbidden");

    const current = await request(instance.api, "/settings", { subject: "clerk_ops" });
    assert.equal(current.status, 200);
    assert.equal(Object.hasOwn(current.body.settings.paymentQr, "imageUrl"), false);
    assert.deepEqual(current.body.settings.paymentQr, { method: "qr_manual", caption: "QR Ph", gatewayDisplayName: "Payment gateway" });

    const opsActivate = await request(instance.api, "/settings/payment-qr", {
      method: "POST",
      subject: "clerk_ops",
      body: { fileId: "file_missing", reason: "Operations cannot set the plate" },
    });
    assert.equal(opsActivate.status, 403);
    assert.equal(opsActivate.body.error, "forbidden");

    let health = await request(instance.api, "/health");
    for (let attempt = 0; attempt < 50 && health.body.storage?.status === "checking"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      health = await request(instance.api, "/health");
    }
    if (health.body.storage?.status !== "available") {
      const patched = await request(instance.api, "/settings", {
        method: "PATCH",
        subject: "clerk_super",
        body: { expectedVersion: current.body.version, reason: "Confirm paymentQr survives a band-free patch" },
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      assert.deepEqual(patched.body.settings.paymentQr, { method: "qr_manual", caption: "QR Ph", gatewayDisplayName: "Payment gateway" });
      return;
    }

    const form = new FormData();
    form.set("purpose", "payment_qr");
    form.set("file", new Blob([jpeg], { type: "image/jpeg" }), "gcash-qr.jpg");
    const uploaded = await fetch(`${instance.api}/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token("clerk_ops")}` },
      body: form,
    });
    const uploadedBody = await uploaded.json();
    assert.equal(uploaded.status, 201, JSON.stringify(uploadedBody));
    assert.equal(uploadedBody.file.purpose, "payment_qr");
    assert.equal(uploadedBody.file.state, "ready");

    const activated = await request(instance.api, "/settings/payment-qr", {
      method: "POST",
      subject: "clerk_super",
      body: { fileId: uploadedBody.file.fileId, reason: "Set the GCash plate" },
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(activated.body.settings.paymentQr.method, "qr_manual");
    assert.equal(activated.body.settings.paymentQr.caption, "QR Ph");
    assert.match(activated.body.settings.paymentQr.imageUrl, /^\/public\/payment-qr\?v=/);
    assert.equal(Object.hasOwn(activated.body.settings, "paymentQrFileId"), false);

    const again = await request(instance.api, "/settings/payment-qr", {
      method: "POST",
      subject: "clerk_super",
      body: { fileId: uploadedBody.file.fileId, reason: "Same plate again" },
    });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.version, activated.body.version);

    const publicQr = await fetch(`${instance.api}/public/payment-qr`);
    assert.equal(publicQr.status, 200);
    assert.match(publicQr.headers.get("content-type") || "", /image\/jpeg/);
    const bytes = Buffer.from(await publicQr.arrayBuffer());
    assert.deepEqual(bytes, jpeg);

    const patched = await request(instance.api, "/settings", {
      method: "PATCH",
      subject: "clerk_super",
      body: {
        expectedVersion: activated.body.version,
        serviceFeeRateBps: 1000,
        reason: "Confirm paymentQr survives compare-and-swap",
      },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.settings.paymentQr.method, "qr_manual");
    assert.equal(patched.body.settings.paymentQr.caption, "QR Ph");
    assert.equal(patched.body.settings.paymentQr.imageUrl, activated.body.settings.paymentQr.imageUrl);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

/** Serves the Clerk Backend API surface `users.getUser` calls: GET /v1/users/:id. */
function clerkUserJson(subject, email, extras = {}) {
  return {
    object: "user",
    id: subject,
    first_name: extras.firstName ?? "Acti",
    last_name: extras.lastName ?? "Vator",
    username: null,
    image_url: "",
    has_image: false,
    password_enabled: false,
    totp_enabled: false,
    backup_code_enabled: false,
    two_factor_enabled: false,
    banned: false,
    locked: false,
    primary_email_address_id: `idn_${subject}`,
    primary_phone_number_id: null,
    primary_web3_wallet_id: null,
    email_addresses: [{
      object: "email_address",
      id: `idn_${subject}`,
      email_address: email,
      verification: { object: "verification", status: "verified", strategy: "from_oauth_google" },
      linked_to: [],
    }],
    phone_numbers: [],
    web3_wallets: [],
    external_accounts: [],
    public_metadata: { gridgoRole: "super_admin" },
    private_metadata: {},
    unsafe_metadata: {},
    created_at: 0,
    updated_at: 0,
    last_sign_in_at: null,
  };
}

async function startMockClerkApi(usersBySubject) {
  const server = http.createServer((req, res) => {
    const match = /^\/v1\/users\/([^/?]+)/.exec(req.url || "");
    const user = match ? usersBySubject[decodeURIComponent(match[1])] : null;
    if (!user) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "not found", code: "resource_not_found" }] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(user));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function startMockObjectStorage({ size, bytes } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (bytes && (/\/(missing-object|unavailable)$/.test(req.url)
      || (req.method === "GET" && req.url.endsWith("/missing-on-get")))) {
      res.writeHead(req.url.endsWith("/unavailable") ? 503 : 404);
      res.end();
      return;
    }
    if (req.method === "HEAD") {
      res.writeHead(200, size == null ? {} : { "Content-Length": size });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && bytes) {
      res.writeHead(200, { "Content-Length": bytes.length });
      res.end(bytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, requests, url: `http://127.0.0.1:${server.address().port}` };
}

for (const scope of ["line", "legacy", "no_jobs", "other_job"]) {
  test(`Operations reassignment transfers artwork access (${scope})`, { skip: !DATABASE_URL }, async (t) => {
    const database = createDatabase({ DATABASE_URL });
    t.after(() => database.close());
    await clearAndFixture(database);
    await database.transaction(async () => {
      const store = await loadStore(database);
      for (const suffix of ["replacement", "other"]) {
        const supplierId = `user_${suffix}`;
        store.users.push({ ...store.users.find((row) => row.id === "user_supplier"),
          id: supplierId, clerkUserId: `clerk_${suffix}`, email: `${suffix}@example.invalid` });
        store.userRoleMemberships.push({ userId: supplierId, role: "supplier", createdAt: AT });
        store.supplierProfiles.push({ ...structuredClone(store.supplierProfiles[0]), userId: supplierId });
        store.approvalCases.push({ ...store.approvalCases.find((row) => row.id === "case_supplier"), id: `case_${suffix}`, userId: supplierId });
        store.supplierServices.push({ ...structuredClone(store.supplierServices[0]), id: `svc_${suffix}`, supplierId });
      }
      const order = store.orders.find((row) => row.id === "ord_payout");
      Object.assign(order, { state: "approved_for_matching", quantity: 1, payoutMilestones: [],
        artworkFileIds: ["file_artwork"], mockupFileIds: ["file_mockup"] });
      const job = { id: "job_original", orderId: order.id, supplierId: "user_supplier", riderId: null,
        state: "needs_qa", fulfillmentMode: "delivery", pickup: structuredClone(order.pickup),
        dropoff: structuredClone(order.dropoff), supplierSubtotalMinor: 100000, deliveryFeeMinor: 2500,
        estimatedHours: 24, createdAt: AT, updatedAt: AT };
      if (scope !== "no_jobs") store.orderJobs.push(job);
      for (const purpose of ["artwork", "mockup"]) {
        store.files.push({ ...structuredClone(store.files[0]), fileId: `file_${purpose}`,
          ownerId: "user_client", purpose, originalFilename: `${purpose}.pdf`, objectKey: `${purpose}/source.pdf`,
          references: [{ type: "order", id: order.id,
            field: ["line", "other_job"].includes(scope) ? `line:line_original:${purpose}` : `${purpose}FileIds` }] });
      }
      if (["line", "other_job"].includes(scope)) {
        store.orderLineItems.push({ id: "line_original", orderId: order.id, jobId: job.id,
          itemNameSnapshot: "Print item", pricingBasisSnapshot: "per_unit", quantity: 1,
          baseUnitPriceMinor: 100000, effectiveUnitPriceMinor: 100000, lineSubtotalMinor: 100000,
          acceptedFormatCodesSnapshot: ["pdf"], sortOrder: 0,
          artworkFileId: "file_artwork", mockupFileId: "file_mockup",
          artworkLinks: [{ label: "Design", formatCode: "google_drive", url: "https://drive.google.com/file/d/example/view" }],
          createdAt: AT });
      }
      if (scope === "other_job") {
        store.orderJobs.push({ ...structuredClone(job), id: "job_other", supplierId: "user_other" });
        store.orderLineItems.push({ ...structuredClone(store.orderLineItems[0]), id: "line_other",
          jobId: "job_other", artworkFileId: "file_other", mockupFileId: null, sortOrder: 1 });
        store.files.push({ ...structuredClone(store.files.find((file) => file.fileId === "file_artwork")),
          fileId: "file_other", objectKey: "artwork/other.pdf", references: [{ type: "order", id: order.id, field: "line:line_other:artwork" }] });
        order.artworkFileIds.push("file_other");
      }
      await saveStore(database, store);
    });
    const before = await loadStore(database);
    const bytes = Buffer.alloc(100, 65);
    const storage = await startMockObjectStorage({ size: bytes.length, bytes });
    t.after(() => new Promise((resolve) => storage.server.close(resolve)));
    const instance = await startApi({ MINIO_ENDPOINT: storage.url, MINIO_PUBLIC_URL: storage.url });
    t.after(async () => {
      instance.child.kill("SIGTERM");
      await new Promise((resolve) => instance.child.once("exit", resolve));
    });
    for (const fileId of ["file_artwork", "file_mockup"]) {
      assert.equal((await request(instance.api, `/files/${fileId}/download-url`, { subject: "clerk_supplier" })).status, 200);
      assert.equal((await request(instance.api, `/files/${fileId}/download-url`, { subject: "clerk_replacement" })).status, 403);
    }
    const assigned = await request(instance.api, "/orders/ord_payout/transition", {
      method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned", supplierId: "user_replacement" },
    });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    const view = await request(instance.api, "/orders/ord_payout", { subject: "clerk_replacement" });
    assert.equal(view.status, 200);
    assert.deepEqual(view.body.order.artworkFileIds, ["file_artwork"]);
    assert.deepEqual(view.body.order.mockupFileIds, ["file_mockup"]);
    const jobs = await request(instance.api, "/jobs", { subject: "clerk_replacement" });
    assert.deepEqual(jobs.body.jobs.find((order) => order.id === "ord_payout").artworkFileIds, ["file_artwork"]);
    const previousJobs = await request(instance.api, "/jobs", { subject: "clerk_supplier" });
    assert.equal(previousJobs.body.jobs.some((order) => order.id === "ord_payout"), false);
    if (["line", "other_job"].includes(scope)) {
      assert.deepEqual(view.body.order.productionItems.map((line) => line.id), ["line_original"]);
      assert.deepEqual(view.body.order.productionItems[0].artworkLinks, before.orderLineItems[0].artworkLinks);
    }
    assert.equal((await request(instance.api, "/orders/ord_payout", { subject: "clerk_supplier" })).status, 403);
    for (const fileId of ["file_artwork", "file_mockup"]) {
      for (const suffix of ["", "/download-url"]) {
        assert.equal((await request(instance.api, `/files/${fileId}${suffix}`, { subject: "clerk_supplier" })).status, 403);
        for (const subject of ["clerk_replacement", "clerk_client", "clerk_ops", "clerk_super"]) {
          const response = await request(instance.api, `/files/${fileId}${suffix}`, { subject });
          assert.equal(response.status, 200, JSON.stringify(response.body));
          if (suffix) {
            assert.match(response.body.url, /X-Amz-Signature=/);
            assert.deepEqual(Buffer.from(await (await fetch(response.body.url)).arrayBuffer()), bytes);
          }
        }
      }
    }
    const after = await loadStore(database);
    assert.deepEqual(after.orderLineItems, before.orderLineItems);
    assert.deepEqual(after.files, before.files);
    assert.deepEqual(after.orders.find((row) => row.id === "ord_payout").payments,
      before.orders.find((row) => row.id === "ord_payout").payments);
    if (scope !== "no_jobs") assert.equal(after.orderJobs.find((row) => row.id === "job_original").supplierId, "user_replacement");
    if (scope === "other_job") {
      assert.deepEqual(after.orderJobs.find((row) => row.id === "job_other"), before.orderJobs.find((row) => row.id === "job_other"));
      assert.equal((await request(instance.api, "/files/file_other/download-url", { subject: "clerk_replacement" })).status, 403);
      assert.equal((await request(instance.api, "/files/file_other/download-url", { subject: "clerk_other" })).status, 200);
    }
  });
}

test("private payment content streams exact bytes with signed-read authorization and no caching", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await clearAndFixture(database);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 10]);
  const storage = await startMockObjectStorage({ size: bytes.length, bytes });
  t.after(() => new Promise((resolve) => storage.server.close(resolve)));
  await database.transaction(async () => {
    const store = await loadStore(database);
    const ready = (fileId, purpose, ownerId, extra = {}) => ({
      fileId, purpose, ownerId, state: "ready", originalFilename: "receipt.png",
      declaredContentType: "image/png", detectedContentType: "image/png", size: bytes.length,
      objectKey: `private/${fileId}`, references: [], createdAt: AT, readyAt: AT, ...extra,
    });
    store.files.push(
      ready("file_payment", "payment_proof", "user_client"),
      ready("file_payout", "payout_receipt", "user_ops", {
        references: [{ type: "order", id: "ord_payout", field: "payoutReceiptFileIds" }],
      }),
      ready("file_unbound_payout", "payout_receipt", "user_ops"),
      ready("file_mismatch", "payment_proof", "user_client", { size: bytes.length + 1 }),
      ready("file_missing", "payment_proof", "user_client", { objectKey: "private/missing-object" }),
      ready("file_missing_on_get", "payment_proof", "user_client", { objectKey: "private/missing-on-get" }),
      ready("file_outage", "payment_proof", "user_client", { objectKey: "private/unavailable" }),
      ready("file_pending", "payment_proof", "user_client", { state: "pending_upload", readyAt: null }),
      ready("file_deleted", "payment_proof", "user_client", { state: "deleted", objectKey: null, deletedAt: AT }),
    );
    await saveStore(database, store);
  });
  const instance = await startApi({ MINIO_ENDPOINT: storage.url, MINIO_PUBLIC_URL: storage.url,
    CORS_ALLOWED_ORIGINS: AUTHORIZED_PARTY, GRIDGO_LIFECYCLE_INTERVAL_MS: "3600000" });
  t.after(async () => {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
  });
  for (const [fileId, allowed] of [
    ["file_payment", ["clerk_client", "clerk_ops", "clerk_super"]],
    ["file_payout", ["clerk_supplier", "clerk_ops", "clerk_super"]],
    ["file_unbound_payout", ["clerk_ops", "clerk_super"]],
  ]) {
    for (const subject of [undefined, "clerk_client", "clerk_supplier", "clerk_rider", "clerk_promote", "clerk_ops", "clerk_super"]) {
      const signed = await request(instance.api, `/files/${fileId}/download-url`, { subject });
      const before = storage.requests.length;
      const response = await fetch(`${instance.api}/files/${fileId}/content`, {
        headers: { Origin: AUTHORIZED_PARTY, ...(subject ? { Authorization: `Bearer ${token(subject)}` } : {}) },
      });
      assert.equal(response.status, signed.status);
      if (allowed.includes(subject)) {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "image/png");
        assert.equal(response.headers.get("content-length"), String(bytes.length));
        assert.equal(response.headers.get("cache-control"), "private, no-store, max-age=0");
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.equal(response.headers.get("access-control-allow-origin"), AUTHORIZED_PARTY);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      } else {
        assert.equal(response.status, subject ? 403 : 401);
        assert.equal((await response.json()).error, subject ? "forbidden" : "unauthorized");
        assert.equal(storage.requests.length, before, "refused reads must not touch storage");
      }
    }
  }
  for (const [fileId, status, error] of [
    ["unknown", 404, "file_not_found"], ["file_pending", 404, "file_not_found"],
    ["file_deleted", 404, "file_not_found"], ["file_pof", 400, "file_content_not_supported"],
    ["file_mismatch", 409, "storage_object_mismatch"], ["file_missing", 409, "storage_object_missing"],
    ["file_missing_on_get", 409, "storage_object_missing"],
    ["file_outage", 503, "minio_unavailable"],
  ]) {
    const result = await request(instance.api, `/files/${fileId}/content`, { subject: "clerk_ops" });
    assert.equal(result.status, status, fileId);
    assert.equal(result.body.error, error, fileId);
  }
  const spoofed = await request(instance.api, "/files/file_payment/content", {
    subject: "clerk_promote", claims: { role: "super_admin" }, headers: { "X-GRIDGO-Role": "super_admin" },
  });
  assert.equal(spoofed.status, 403);
  await database.transaction(async () => {
    const store = await loadStore(database);
    Object.assign(store.approvalCases.find((row) => row.id === "case_supplier"), {
      status: "suspended", suspensionReason: "Approval review",
    });
    await saveStore(database, store);
  });
  for (const suffix of ["download-url", "content"]) {
    assert.equal((await request(instance.api, `/files/file_payout/${suffix}`, { subject: "clerk_supplier" })).status, 403);
  }
});

test("Clerk activation provisions only a client through the live API and PostgreSQL", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const clerk = await startMockClerkApi({
    clerk_activate: clerkUserJson("clerk_activate", "Activate@Gridgo.test"),
    clerk_ops: clerkUserJson("clerk_ops", "ops@gridgo.test"),
  });
  let instance = null;
  try {
    instance = await startApi({ CLERK_API_URL: clerk.url });

    assert.equal((await request(instance.api, "/auth/clerk/activate", { method: "POST", body: {} })).status, 401);

    const activated = await request(instance.api, "/auth/clerk/activate", { method: "POST", subject: "clerk_activate", body: {} });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(activated.body.user.role, "client");
    assert.equal(activated.body.user.accountType, "individual");
    assert.equal(activated.body.user.email, "activate@gridgo.test");
    assert.equal(Object.hasOwn(activated.body.user, "clerkUserId"), false);

    const again = await request(instance.api, "/auth/clerk/activate", { method: "POST", subject: "clerk_activate", body: {} });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.user.id, activated.body.user.id);

    const dotted = await rawRequest(instance.api, "/auth/clerk/x/../activate", { subject: "clerk_activate", body: {} });
    assert.equal(dotted.status, 200, JSON.stringify(dotted.body));
    assert.equal(dotted.body.user.id, activated.body.user.id);

    const me = await request(instance.api, "/auth/me", { subject: "clerk_activate" });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.id, activated.body.user.id);
    assert.equal(me.body.user.role, "client");
    assert.deepEqual(me.body.memberships, [{ role: "client" }]);

    const privileged = await request(instance.api, "/auth/clerk/activate", { method: "POST", subject: "clerk_ops", body: {} });
    assert.equal(privileged.status, 200, JSON.stringify(privileged.body));
    assert.equal(privileged.body.user.role, "ops_admin");
    const privilegedClient = await request(instance.api, "/auth/me/client", { subject: "clerk_ops" });
    assert.equal(privilegedClient.status, 200, JSON.stringify(privilegedClient.body));
    assert.equal(privilegedClient.body.membership.role, "client");
    assert.equal(privilegedClient.body.clientProfile.clientKind, "personal");
    assert.equal((await request(instance.api, "/auth/me/ops", { subject: "clerk_ops" })).status, 200);
  } finally {
    if (instance) {
      instance.child.kill("SIGTERM");
      await new Promise((resolve) => instance.child.once("exit", resolve));
    }
    await new Promise((resolve) => clerk.server.close(resolve));
    await database.close();
  }
});

test("only first client activation can bind an invite, and a retry cannot replace it", { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await clearAndFixture(database);
  const subjects = ["clerk_invited", "clerk_plain", "clerk_invalid"];
  const clerk = await startMockClerkApi(Object.fromEntries(subjects.map(subject =>
    [subject, clerkUserJson(subject, [subject, "example.invalid"].join("@"))])));
  t.after(() => new Promise(resolve => clerk.server.close(resolve)));
  const { api, child } = await startApi({ CLERK_API_URL: clerk.url });
  t.after(() => { child.kill("SIGTERM"); return new Promise(resolve => child.once("exit", resolve)); });
  const post = (subject, path, body) => request(api, path, { subject, method: "POST", body });
  const activate = (subject, inviteCode) => post(subject, "/auth/clerk/activate", { inviteCode });
  const claim = (subject, code) => post(subject, "/me/invite-friend/claim", {
    code, installationId: "00000000-0000-4000-8000-00000000000b",
  });
  const settings = await request(api, "/settings", { subject: "clerk_super" });
  const patch = await request(api, "/settings", { method: "PATCH", subject: "clerk_super", body: {
    reason: "Test signup attribution", expectedVersion: settings.body.version,
    inviteFriend: { enabled: true }, inviteFriendSignupOnly: { enabled: true },
    inviteLinkBaseUrl: "https://gridgo.talasora.com/invite",
  } });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  const { code, link } = (await post("clerk_client", "/me/invite-friend/code", {})).body;
  assert.match(code, /^[0-9A-F]{24}$/);
  assert.equal(link, `https://gridgo.talasora.com/invite?code=${code}`);
  const second = (await post("clerk_promote", "/me/invite-friend/code", {})).body.code;

  // Both accounts are minutes old and newer than the code, but neither
  // presented a valid code at signup. Adding a client role is not signup.
  assert.equal((await activate("clerk_plain")).status, 200);
  assert.equal((await activate("clerk_invalid", "invalid")).status, 200);
  for (const subject of ["clerk_plain", "clerk_invalid", "clerk_ops"]) {
    assert.equal((await activate(subject, code)).status, 200);
    assert.equal((await claim(subject, code)).body.error, "referral_account_not_new");
  }
  const friend = await activate("clerk_invited", ` ${code.toLowerCase()} `);
  assert.equal(friend.status, 200);
  assert.equal((await activate("clerk_invited", second)).status, 200);
  const me = await request(api, "/auth/me/client", { subject: "clerk_invited" });
  assert.equal(me.status, 200);
  assert.doesNotMatch(JSON.stringify([friend.body, me.body]), /signupInviterId|user_client/);
  assert.equal((await claim("clerk_invited", second)).body.error, "referral_already_claimed");
  assert.equal((await database.query("SELECT 1 FROM client_referrals")).rowCount, 0);
  const result = await claim("clerk_invited", code);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.invitedBy.status, "counted");
  assert.equal((await claim("clerk_invited", code)).status, 200);
  assert.equal((await database.query("SELECT 1 FROM notifications WHERE type='invite_friend_joined'")).rowCount, 1);
  assert.equal((await database.query("SELECT 1 FROM client_referrals r JOIN users u ON u.id=r.client_id WHERE u.created_at=r.created_at")).rowCount, 1);
  await assert.rejects(database.query("UPDATE client_profiles SET signup_inviter_id=NULL WHERE user_id=$1", [friend.body.user.id]), /signup inviter is immutable/);
});

test("fixed enrollment and reapplication persist exact role-safe workflows in PostgreSQL", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const clerk = await startMockClerkApi({
    clerk_supplier_new: clerkUserJson("clerk_supplier_new", "supplier-new@gridgo.test"),
    clerk_rider_new: clerkUserJson("clerk_rider_new", "rider-new@gridgo.test"),
    clerk_injected: clerkUserJson("clerk_injected", "injected@gridgo.test"),
  });
  const storage = await startMockObjectStorage();
  let instance = null;
  const supplierBody = {
    profile: {
      shopName: "New Print House",
      contactName: "Acti Vator",
      phone: "+639171234567",
      location: { lat: 7.0731, lng: 125.6128, label: "Bajada, Davao City" },
    },
    serviceCategories: ["marketing_collateral", "apparel_sublimation"],
  };
  const riderBody = {
    profile: {
      phone: "+639181234567",
      vehicleType: "motorcycle",
      plateNumber: "NEW 1234",
      licenseNumber: "N01-23-456789",
    },
  };
  try {
    instance = await startApi({
      CLERK_API_URL: clerk.url,
      CORS_ALLOWED_ORIGINS: "https://app.gridgo.test",
      MINIO_ENDPOINT: storage.url,
      MINIO_BUCKET: "gridgo-enrollment-test",
    });

    const preflight = await fetch(`${instance.api}/auth/clerk/enroll/supplier`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.gridgo.test",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,idempotency-key,if-match",
      },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-headers") || "", /(?:^|,\s*)Idempotency-Key(?:,|$)/i);
    assert.match(preflight.headers.get("access-control-allow-headers") || "", /(?:^|,\s*)If-Match(?:,|$)/i);

    const missingKey = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_supplier_new", body: supplierBody,
    });
    assert.equal(missingKey.status, 400, JSON.stringify(missingKey.body));
    assert.equal(missingKey.body.error, "idempotency_key_required");

    const supplierKey = "11111111-1111-4111-8111-111111111111";
    const supplier = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_supplier_new", body: supplierBody,
      headers: { "Idempotency-Key": supplierKey },
    });
    assert.equal(supplier.status, 201, JSON.stringify(supplier.body));
    assert.deepEqual(supplier.body.membership, { role: "supplier" });
    assert.equal(supplier.body.supplierProfile.shopName, "New Print House");
    assert.equal(supplier.body.approvalCase.status, "pending");
    assert.notEqual(supplier.body.approvalCase.submittedAt, null);
    assert.equal(supplier.body.supplierServices.length, 2);
    assert.deepEqual(
      supplier.body.supplierServices.map((service) => service.categoryCode),
      ["marketing_collateral", "corporate_event_merch"],
    );
    assert.equal(supplier.body.supplierServices.every((service) => service.state === "draft"), true);
    assert.equal(supplier.body.capabilities.receiveJobOffers, false);

    const supplierRetry = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_supplier_new", body: supplierBody,
      headers: { "Idempotency-Key": supplierKey },
    });
    assert.equal(supplierRetry.status, 200, JSON.stringify(supplierRetry.body));
    assert.equal(supplierRetry.body.approvalCase.id, supplier.body.approvalCase.id);
    assert.deepEqual(
      supplierRetry.body.supplierServices.map((service) => service.id),
      supplier.body.supplierServices.map((service) => service.id),
    );
    const invalidSupplierRetries = [
      [{ ...supplierBody, profile: null }, "profile.shopName"],
      [{ ...supplierBody, profile: { ...supplierBody.profile, phone: "" } }, "profile.phone"],
      [{
        ...supplierBody,
        profile: {
          ...supplierBody.profile,
          location: { ...supplierBody.profile.location, lat: 91 },
        },
      }, "profile.location.lat"],
      [{ ...supplierBody, serviceCategories: [] }, "serviceCategories"],
    ];
    for (const [invalidBody, field] of invalidSupplierRetries) {
      const invalidRetry = await request(instance.api, "/auth/clerk/enroll/supplier", {
        method: "POST", subject: "clerk_supplier_new", body: invalidBody,
        headers: { "Idempotency-Key": supplierKey },
      });
      assert.equal(invalidRetry.status, 400, JSON.stringify(invalidRetry.body));
      assert.equal(invalidRetry.body.error, "invalid_application");
      assert.equal(typeof invalidRetry.body.fields[field], "string");
    }
    const supplierInjectedRetry = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_supplier_new",
      body: { ...supplierBody, role: "super_admin", status: "approved", live: true },
      headers: { "Idempotency-Key": supplierKey },
    });
    assert.equal(supplierInjectedRetry.status, 400, JSON.stringify(supplierInjectedRetry.body));
    assert.equal(supplierInjectedRetry.body.error, "unexpected_field");
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.taxonomy.categories.find(({ code }) => code === "corporate_event_merch").active = false;
      await saveStore(database, store);
    });
    const supplierRetryAfterTaxonomyChange = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_supplier_new", body: supplierBody,
      headers: { "Idempotency-Key": supplierKey },
    });
    assert.equal(supplierRetryAfterTaxonomyChange.status, 200, JSON.stringify(supplierRetryAfterTaxonomyChange.body));
    assert.equal(supplierRetryAfterTaxonomyChange.body.approvalCase.id, supplier.body.approvalCase.id);
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.taxonomy.categories.find(({ code }) => code === "corporate_event_merch").active = true;
      await saveStore(database, store);
    });
    const supplierDuplicate = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_supplier_new", body: supplierBody,
      headers: { "Idempotency-Key": "11111111-1111-4111-8111-111111111112" },
    });
    assert.equal(supplierDuplicate.status, 409, JSON.stringify(supplierDuplicate.body));
    assert.equal(supplierDuplicate.body.error, "application_already_exists");

    const supplierInjection = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_injected",
      headers: { "Idempotency-Key": "22222222-2222-4222-8222-222222222222" },
      body: { ...supplierBody, role: "super_admin", status: "approved", live: true },
    });
    assert.equal(supplierInjection.status, 400, JSON.stringify(supplierInjection.body));
    assert.equal(supplierInjection.body.error, "unexpected_field");

    const sameIdentity = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_client", body: {
        ...supplierBody,
        profile: { ...supplierBody.profile, shopName: "Client's Second Hat" },
        serviceCategories: ["marketing_collateral"],
      },
      headers: { "Idempotency-Key": "33333333-3333-4333-8333-333333333333" },
    });
    assert.equal(sameIdentity.status, 201, JSON.stringify(sameIdentity.body));
    assert.equal(sameIdentity.body.user.id, "user_client");
    const sameIdentityMe = await request(instance.api, "/auth/me", { subject: "clerk_client" });
    assert.deepEqual(sameIdentityMe.body.memberships, [{ role: "client" }, { role: "supplier" }]);
    const sameIdentityPersisted = await loadStore(database);
    const legacySupplier = sameIdentityPersisted.users.find(({ id }) => id === "user_client");
    assert.equal(legacySupplier.supplierName, "Client's Second Hat");
    assert.deepEqual(legacySupplier.shop, supplierBody.profile.location);

    const multiRoleSuppliers = [
      { subject: "clerk_rider", userId: "user_rider", label: "Rider" },
      { subject: "clerk_ops", userId: "user_ops", label: "Operations" },
      { subject: "clerk_super", userId: "user_super", label: "Administrator" },
    ];
    const multiRoleSupplierBody = (entry) => ({
      ...supplierBody,
      profile: {
        ...supplierBody.profile,
        shopName: `${entry.label} Supplier Shop`,
        location: { ...supplierBody.profile.location, label: `${entry.label} shop` },
      },
      serviceCategories: ["marketing_collateral"],
    });
    for (const entry of multiRoleSuppliers) {
      const enrolled = await request(instance.api, "/auth/clerk/enroll/supplier", {
        method: "POST",
        subject: entry.subject,
        headers: { "Idempotency-Key": `multi-role-supplier-${entry.userId}` },
        body: multiRoleSupplierBody(entry),
      });
      assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
      assert.equal(enrolled.body.user.id, entry.userId);
      assert.deepEqual(enrolled.body.membership, { role: "supplier" });
    }
    const finalMultiRoleSupplier = multiRoleSuppliers.at(-1);
    const finalMultiRoleRetry = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST",
      subject: finalMultiRoleSupplier.subject,
      headers: { "Idempotency-Key": `multi-role-supplier-${finalMultiRoleSupplier.userId}` },
      body: multiRoleSupplierBody(finalMultiRoleSupplier),
    });
    assert.equal(finalMultiRoleRetry.status, 200, JSON.stringify(finalMultiRoleRetry.body));
    const multiRolePersisted = await loadStore(database);
    for (const entry of multiRoleSuppliers) {
      const legacyUser = multiRolePersisted.users.find(({ id }) => id === entry.userId);
      assert.equal(legacyUser.supplierName, `${entry.label} Supplier Shop`);
      assert.equal(legacyUser.shop.label, `${entry.label} shop`);
      assert.equal(
        multiRolePersisted.userRoleMemberships.some(
          ({ userId, role }) => userId === entry.userId && role === "supplier",
        ),
        true,
      );
    }

    let checklist;
    await database.transaction(async () => {
      const store = await loadStore(database);
      checklist = businessApplication(store, "user_promote");
      await saveStore(database, store);
    });
    const businessBody = {
      ...checklist,
      businessName: "Test business",
      businessNature: "Events and corporate merchandise",
    };
    const businessKey = "44444444-4444-4444-8444-444444444444";
    const business = await request(instance.api, "/me/business-application", {
      method: "POST", subject: "clerk_promote", body: businessBody,
      headers: { "Idempotency-Key": businessKey },
    });
    assert.equal(business.status, 201, JSON.stringify(business.body));
    assert.deepEqual(business.body.membership, { role: "client" });
    assert.equal(business.body.clientProfile.clientKind, "personal");
    // The requested name lives on the application until Operations approves it;
    // a personal profile still carries no business fields.
    assert.equal(business.body.clientProfile.businessName ?? null, null);
    assert.equal(business.body.approvalCase.kind, "business_client");
    assert.equal(business.body.approvalCase.status, "pending");
    assert.equal(business.body.capabilities.placePersonalOrders, true);
    assert.equal(business.body.capabilities.placeBusinessOrders, false);
    const pendingAccount = await request(instance.api, "/me", { subject: "clerk_promote" });
    assert.equal(pendingAccount.status, 200, JSON.stringify(pendingAccount.body));
    assert.equal(pendingAccount.body.user.accountType, "individual");
    assert.equal(pendingAccount.body.approvalCase.id, business.body.approvalCase.id);
    assert.equal(pendingAccount.body.approvalCase.status, "pending");
    const businessRetry = await request(instance.api, "/me/business-application", {
      method: "POST", subject: "clerk_promote", body: businessBody,
      headers: { "Idempotency-Key": businessKey },
    });
    assert.equal(businessRetry.status, 200, JSON.stringify(businessRetry.body));
    assert.equal(businessRetry.body.approvalCase.id, business.body.approvalCase.id);
    const businessInjection = await request(instance.api, "/me/business-application", {
      method: "POST", subject: "clerk_promote", body: { ...businessBody, status: "approved" },
      headers: { "Idempotency-Key": "44444444-4444-4444-8444-444444444445" },
    });
    assert.equal(businessInjection.status, 400, JSON.stringify(businessInjection.body));
    assert.equal(businessInjection.body.error, "unexpected_field");

    const approvedBusiness = await request(
      instance.api,
      `/approval-cases/${business.body.approvalCase.id}/approve`,
      {
        method: "POST",
        subject: "clerk_super",
        body: {
          expectedVersion: business.body.approvalCase.version,
          requestId: "approve-promote-business",
        },
      },
    );
    assert.equal(approvedBusiness.status, 200, JSON.stringify(approvedBusiness.body));
    const converted = await request(instance.api, "/me", { subject: "clerk_promote" });
    assert.equal(converted.status, 200, JSON.stringify(converted.body));
    assert.equal(converted.body.user.accountType, "business");
    assert.equal(converted.body.user.orgName, "Test business");
    assert.equal(converted.body.approvalCase.status, "approved");

    const riderKey = "55555555-5555-4555-8555-555555555555";
    const rider = await request(instance.api, "/auth/clerk/enroll/rider", {
      method: "POST", subject: "clerk_rider_new", body: riderBody,
      headers: { "Idempotency-Key": riderKey },
    });
    assert.equal(rider.status, 201, JSON.stringify(rider.body));
    assert.deepEqual(rider.body.membership, { role: "rider" });
    assert.equal(rider.body.approvalCase.status, "pending");
    assert.equal(rider.body.approvalCase.submittedAt, null);
    assert.equal(rider.body.onboardingIncomplete, true);
    assert.equal(rider.body.riderProfile.vehicleType, "motorcycle");

    const riderRetry = await request(instance.api, "/auth/clerk/enroll/rider", {
      method: "POST", subject: "clerk_rider_new", body: riderBody,
      headers: { "Idempotency-Key": riderKey },
    });
    assert.equal(riderRetry.status, 200, JSON.stringify(riderRetry.body));
    assert.equal(riderRetry.body.approvalCase.id, rider.body.approvalCase.id);
    assert.equal(riderRetry.body.onboardingIncomplete, true);

    const riderInjection = await request(instance.api, "/auth/clerk/enroll/rider", {
      method: "POST", subject: "clerk_rider_new",
      headers: { "Idempotency-Key": "66666666-6666-4666-8666-666666666666" },
      body: { profile: { ...riderBody.profile, approvalStatus: "approved" } },
    });
    assert.equal(riderInjection.status, 400, JSON.stringify(riderInjection.body));
    assert.equal(riderInjection.body.error, "unexpected_field");

    const nullSubmitResponse = await fetch(`${instance.api}/me/approval-cases/rider/submit`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token("clerk_rider_new")}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "77777777-7777-4777-8777-777777777774",
      },
      body: "null",
    });
    const nullSubmit = await nullSubmitResponse.json();
    assert.equal(nullSubmitResponse.status, 400, JSON.stringify(nullSubmit));
    assert.equal(nullSubmit.error, "invalid_application");
    assert.equal(nullSubmit.fields.body, "must be a JSON object");

    const missingVersionSubmit = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: {},
      headers: { "Idempotency-Key": "77777777-7777-4777-8777-777777777775" },
    });
    assert.equal(missingVersionSubmit.status, 400, JSON.stringify(missingVersionSubmit.body));
    assert.equal(missingVersionSubmit.body.error, "invalid_application");
    assert.equal(missingVersionSubmit.body.fields.expectedVersion, "must be a positive integer");

    const incompleteSubmit = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: { expectedVersion: 1, consent: {accepted: true, version: 1} },
      headers: { "Idempotency-Key": "77777777-7777-4777-8777-777777777776" },
    });
    assert.equal(incompleteSubmit.status, 409, JSON.stringify(incompleteSubmit.body));
    assert.equal(incompleteSubmit.body.error, "rider_documents_incomplete");

    await database.transaction(async () => {
      const store = await loadStore(database);
      const enrolledRider = store.users.find((candidate) => candidate.clerkUserId === "clerk_rider_new");
      const approvalCase = store.approvalCases.find(
        (candidate) => candidate.userId === enrolledRider.id && candidate.kind === "rider",
      );
      const file = {
        fileId: "file_rider_license_new",
        ownerId: enrolledRider.id,
        purpose: "rider_verification_document",
        originalFilename: "license.png",
        declaredContentType: "image/png",
        detectedContentType: "image/png",
        size: 128,
        state: "ready",
        objectKey: "rider_verification_document/license.png",
        references: [],
        createdAt: AT,
        readyAt: AT,
      };
      store.files.push(file);
      const attached = attachRiderDocument(store, file, {
        type: "rider_document",
        record: enrolledRider,
        kind: "drivers_license",
        expiresOn: LICENSE_EXPIRY,
        replacedDocuments: [],
      }, { documentId: "rdoc_new_license", at: "2026-08-16T02:00:00.000Z" });
      assert.equal(attached.approvalCase.id, approvalCase.id);
      assert.equal(attached.approvalCase.submittedAt, undefined);
      completeRiderDocuments(store, enrolledRider.id);
      store.riderProfiles.find((profile) => profile.userId === enrolledRider.id).plateNumber =
        "PROFILE-COMPLETION-REQUIRED";
      await saveStore(database, store);
    });

    const resumed = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider_new" });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.onboardingIncomplete, true);
    assert.equal(resumed.body.approvalCase.submittedAt, null);
    assert.ok(resumed.body.documents.some(d => d.kind === "drivers_license"));
    const incompleteProfileSubmit = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: { expectedVersion: 1, consent: {accepted: true, version: 1} },
      headers: { "Idempotency-Key": "rider-submit-incomplete-profile" },
    });
    assert.equal(incompleteProfileSubmit.status, 400, JSON.stringify(incompleteProfileSubmit.body));
    assert.equal(incompleteProfileSubmit.body.error, "invalid_application");
    assert.equal(incompleteProfileSubmit.body.fields["profile.plateNumber"], "is required");
    const incompleteProfileApproval = await request(
      instance.api,
      `/users/${rider.body.user.id}/verification`,
      { method: "POST", subject: "clerk_super", body: { status: "approved" } },
    );
    assert.equal(incompleteProfileApproval.status, 400, JSON.stringify(incompleteProfileApproval.body));
    assert.equal(incompleteProfileApproval.body.error, "invalid_application");
    assert.equal(incompleteProfileApproval.body.fields["profile.plateNumber"], "is required");
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.riderProfiles.find((profile) => profile.userId === rider.body.user.id).plateNumber = "NEW 1234";
      await saveStore(database, store);
    });
    const unsubmittedApproval = await request(
      instance.api,
      `/users/${rider.body.user.id}/verification`,
      { method: "POST", subject: "clerk_super", body: { status: "approved" } },
    );
    assert.equal(unsubmittedApproval.status, 409, JSON.stringify(unsubmittedApproval.body));
    assert.equal(unsubmittedApproval.body.error, "approval_state_conflict");
    const afterUnsubmittedApproval = await loadStore(database);
    assert.equal(
      afterUnsubmittedApproval.approvalCases.find(({ id }) => id === rider.body.approvalCase.id).submittedAt,
      undefined,
    );
    assert.equal(
      afterUnsubmittedApproval.users.find(({ id }) => id === rider.body.user.id).verificationStatus,
      "pending",
    );
    const submitted = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: { expectedVersion: 1, consent: {accepted: true, version: 1} },
      headers: { "Idempotency-Key": "77777777-7777-4777-8777-777777777777" },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.notEqual(submitted.body.approvalCase.submittedAt, null);
    const completed = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider_new" });
    assert.equal(completed.body.onboardingIncomplete, false);
    assert.equal(completed.body.approvalCase.submittedAt, submitted.body.approvalCase.submittedAt);
    const duplicateSubmit = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: { expectedVersion: 1, consent: {accepted: true, version: 1} },
      headers: { "Idempotency-Key": "rider-submit-second-key" },
    });
    assert.equal(duplicateSubmit.status, 409, JSON.stringify(duplicateSubmit.body));
    assert.equal(duplicateSubmit.body.error, "approval_state_conflict");

    const riderDelete = await request(instance.api, "/files/file_rider_license_new", {
      method: "DELETE", subject: "clerk_rider_new",
    });
    assert.equal(riderDelete.status, 403);
    const licenseDeleted = await request(instance.api, "/files/file_rider_license_new", {
      method: "DELETE", subject: "clerk_super", body: { reason: "Invalid verification evidence" },
    });
    assert.equal(licenseDeleted.status, 200, JSON.stringify(licenseDeleted.body));
    assert.equal(licenseDeleted.body.file.state, "deleted");
    const afterDeletion = await loadStore(database);
    const invalidatedDocument = afterDeletion.riderDocuments.find(
      (document) => document.id === "rdoc_new_license",
    );
    assert.equal(invalidatedDocument.isCurrent, false);
    const incompleteAgain = await request(instance.api, "/auth/me/rider", { subject: "clerk_rider_new" });
    assert.equal(incompleteAgain.status, 200, JSON.stringify(incompleteAgain.body));
    assert.equal(incompleteAgain.body.onboardingIncomplete, true);
    assert.equal(incompleteAgain.body.approvalCase.submittedAt, null);
    assert.equal(incompleteAgain.body.documents.length, 4);
    assert.ok(incompleteAgain.body.documents.every(d => d.kind !== "drivers_license"));
    const deletedResubmit = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: { expectedVersion: 1, consent: {accepted: true, version: 1} },
      headers: { "Idempotency-Key": "77777777-7777-4777-8777-777777777778" },
    });
    assert.equal(deletedResubmit.status, 409, JSON.stringify(deletedResubmit.body));
    assert.equal(deletedResubmit.body.error, "rider_documents_incomplete");

    const approvalWithoutLicense = await request(
      instance.api,
      `/users/${invalidatedDocument.riderId}/verification`,
      { method: "POST", subject: "clerk_super", body: { status: "approved" } },
    );
    assert.equal(approvalWithoutLicense.status, 409, JSON.stringify(approvalWithoutLicense.body));
    assert.equal(approvalWithoutLicense.body.error, "rider_documents_incomplete");
    const afterFailedApproval = await loadStore(database);
    assert.equal(
      afterFailedApproval.users.find(({ id }) => id === invalidatedDocument.riderId).verificationStatus,
      "pending",
    );
    assert.equal(
      afterFailedApproval.approvalCases.find(({ id }) => id === rider.body.approvalCase.id).submittedAt,
      undefined,
    );

    const riderRejected = await request(instance.api, `/users/${invalidatedDocument.riderId}/verification`, {
      method: "POST", subject: "clerk_super",
      body: { status: "rejected", reason: "Licence evidence missing" },
    });
    assert.equal(riderRejected.status, 200, JSON.stringify(riderRejected.body));
    assert.equal(riderRejected.body.user.verificationStatus, "rejected");
    const submittedRetryAfterRejection = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: { expectedVersion: 1, consent: {accepted: true, version: 1} },
      headers: { "Idempotency-Key": "77777777-7777-4777-8777-777777777777" },
    });
    assert.equal(submittedRetryAfterRejection.status, 200, JSON.stringify(submittedRetryAfterRejection.body));
    assert.deepEqual(submittedRetryAfterRejection.body, submitted.body);
    const changedSubmitRetry = await request(instance.api, "/me/approval-cases/rider/submit", {
      method: "POST", subject: "clerk_rider_new", body: { expectedVersion: 2 },
      headers: { "Idempotency-Key": "77777777-7777-4777-8777-777777777777" },
    });
    assert.equal(changedSubmitRetry.status, 409, JSON.stringify(changedSubmitRetry.body));
    assert.equal(changedSubmitRetry.body.error, "approval_state_conflict");
    const riderReapplyBody = {
      expectedVersion: 2,
      correctionSummary: "Re-uploaded the driver's licence photo.",
      consent: {accepted: true, version: 1},
    };
    const reapplyWithoutLicense = await request(instance.api, "/me/approval-cases/rider/reapply", {
      method: "POST", subject: "clerk_rider_new", body: riderReapplyBody,
      headers: { "Idempotency-Key": "99999999-9999-4999-8999-999999999999" },
    });
    assert.equal(reapplyWithoutLicense.status, 409, JSON.stringify(reapplyWithoutLicense.body));
    assert.equal(reapplyWithoutLicense.body.error, "rider_documents_incomplete");

    await database.transaction(async () => {
      const store = await loadStore(database);
      const enrolledRider = store.users.find((candidate) => candidate.clerkUserId === "clerk_rider_new");
      const file = {
        fileId: "file_rider_license_replacement",
        ownerId: enrolledRider.id,
        purpose: "rider_verification_document",
        originalFilename: "license-2.png",
        declaredContentType: "image/png",
        detectedContentType: "image/png",
        size: 128,
        state: "ready",
        objectKey: "rider_verification_document/license-2.png",
        references: [],
        createdAt: AT,
        readyAt: AT,
      };
      store.files.push(file);
      attachRiderDocument(store, file, {
        type: "rider_document",
        record: enrolledRider,
        kind: "drivers_license",
        expiresOn: REPLACEMENT_LICENSE_EXPIRY,
        replacedDocuments: [],
      }, { documentId: "rdoc_replacement_license", at: "2026-08-16T05:00:00.000Z" });
      await saveStore(database, store);
    });
    const riderReapplied = await request(instance.api, "/me/approval-cases/rider/reapply", {
      method: "POST", subject: "clerk_rider_new", body: riderReapplyBody,
      headers: { "Idempotency-Key": "99999999-9999-4999-8999-99999999999a" },
    });
    assert.equal(riderReapplied.status, 200, JSON.stringify(riderReapplied.body));
    assert.equal(riderReapplied.body.approvalCase.status, "pending");
    assert.equal(riderReapplied.body.approvalCase.version, 3);
    assert.equal(riderReapplied.body.approvalCase.applicationRevision, 2);
    assert.notEqual(riderReapplied.body.approvalCase.submittedAt, null);
    const riderReappliedRetry = await request(instance.api, "/me/approval-cases/rider/reapply", {
      method: "POST", subject: "clerk_rider_new", body: riderReapplyBody,
      headers: { "Idempotency-Key": "99999999-9999-4999-8999-99999999999a" },
    });
    assert.equal(riderReappliedRetry.status, 200, JSON.stringify(riderReappliedRetry.body));
    const afterRiderReapply = await loadStore(database);
    const legacyRider = afterRiderReapply.users.find(({ id }) => id === invalidatedDocument.riderId);
    assert.equal(legacyRider.verificationStatus, "pending");
    assert.equal(Object.hasOwn(legacyRider, "verificationNote"), false);
    assert.deepEqual(
      afterRiderReapply.riderDocuments
        .filter((document) => document.riderId === invalidatedDocument.riderId && document.kind === "drivers_license")
        .map((document) => [document.id, document.isCurrent !== false]),
      [["rdoc_new_license", false], ["rdoc_replacement_license", true]],
    );

    const supplierApproved = await request(instance.api, `/users/${supplier.body.user.id}/verification`, {
      method: "POST", subject: "clerk_super", body: { status: "approved" },
    });
    assert.equal(supplierApproved.status, 200, JSON.stringify(supplierApproved.body));
    const supplierRejected = await request(instance.api, `/users/${supplier.body.user.id}/verification`, {
      method: "POST", subject: "clerk_super",
      body: { status: "rejected", reason: "Complete the category setup" },
    });
    assert.equal(supplierRejected.status, 200, JSON.stringify(supplierRejected.body));
    assert.equal(supplierRejected.body.user.verificationStatus, "rejected");
    const supplierEnrollmentCommitBarrier = await request(instance.api, "/auth/clerk/enroll/supplier", {
      method: "POST", subject: "clerk_supplier_new", body: supplierBody,
      headers: { "Idempotency-Key": supplierKey },
    });
    assert.equal(supplierEnrollmentCommitBarrier.status, 200, JSON.stringify(supplierEnrollmentCommitBarrier.body));
    const rejectedSupplierState = await loadStore(database);
    const rejectedLegacySupplier = rejectedSupplierState.users.find(({ id }) => id === supplier.body.user.id);
    assert.equal(rejectedLegacySupplier.verificationNote, "Complete the category setup");
    assert.equal(rejectedLegacySupplier.verifiedBy, "user_super");
    const retainedServiceIds = rejectedSupplierState.supplierServices
      .filter((service) => service.supplierId === supplier.body.user.id)
      .map((service) => service.id);

    const reapplyBody = {
      expectedVersion: 3,
      correctionSummary: "Completed the category setup and reviewed the shop profile.",
    };
    const reapplyKey = "88888888-8888-4888-8888-888888888888";
    const reapplied = await request(instance.api, "/me/approval-cases/supplier/reapply", {
      method: "POST", subject: "clerk_supplier_new", body: reapplyBody,
      headers: { "Idempotency-Key": reapplyKey },
    });
    assert.equal(reapplied.status, 200, JSON.stringify(reapplied.body));
    assert.equal(reapplied.body.approvalCase.status, "pending");
    assert.equal(reapplied.body.approvalCase.version, 4);
    assert.equal(reapplied.body.approvalCase.applicationRevision, 2);
    assert.equal(reapplied.body.approvalCase.rejectionReason, null);
    const reappliedRetry = await request(instance.api, "/me/approval-cases/supplier/reapply", {
      method: "POST", subject: "clerk_supplier_new", body: reapplyBody,
      headers: { "Idempotency-Key": reapplyKey },
    });
    assert.equal(reappliedRetry.status, 200, JSON.stringify(reappliedRetry.body));
    assert.equal(reappliedRetry.body.approvalCase.applicationRevision, 2);

    const persisted = await loadStore(database);
    const enrolledSupplier = persisted.users.find((candidate) => candidate.clerkUserId === "clerk_supplier_new");
    assert.equal(enrolledSupplier.verificationStatus, "pending");
    assert.equal(Object.hasOwn(enrolledSupplier, "verificationNote"), false);
    assert.equal(Object.hasOwn(enrolledSupplier, "verifiedAt"), false);
    assert.equal(Object.hasOwn(enrolledSupplier, "verifiedBy"), false);
    assert.deepEqual(
      persisted.supplierServices
        .filter((service) => service.supplierId === enrolledSupplier.id)
        .map((service) => service.id),
      retainedServiceIds,
    );
    const supplierCase = persisted.approvalCases.find(
      (candidate) => candidate.userId === enrolledSupplier.id && candidate.kind === "supplier",
    );
    const events = persisted.approvalCaseEvents.filter((event) => event.approvalCaseId === supplierCase.id);
    assert.equal(events.length, 4);
    assert.equal(events.at(-1).reason, reapplyBody.correctionSummary);
    assert.equal(events.at(-1).applicationRevision, 2);
    assert.equal(
      persisted.auditLog.some(
        (entry) => entry.action === "approval_case.reapply" && entry.entityId === supplierCase.id,
      ),
      true,
    );
    assert.equal(
      persisted.users.filter((candidate) => candidate.clerkUserId === "clerk_client").length,
      1,
    );
  } finally {
    if (instance) {
      instance.child.kill("SIGTERM");
      await new Promise((resolve) => instance.child.once("exit", resolve));
    }
    await new Promise((resolve) => clerk.server.close(resolve));
    await new Promise((resolve) => storage.server.close(resolve));
    await database.close();
  }
});

test("anonymous device routes stay off the global mutation lock", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  const deviceToken = `anon-lock-proof-${"x".repeat(64)}`;
  const post = (pathname, body, headers = {}) =>
    fetch(`${instance.api}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
  try {
    await request(instance.api, "/catalog");
    await database.transaction(async () => {
      const registered = await post("/devices", { token: deviceToken, platform: "android" });
      assert.equal(registered.status, 200);
      assert.deepEqual(await registered.json(), { ok: true });
      const row = await database.query("SELECT user_id FROM device_tokens WHERE token = $1", [deviceToken]);
      assert.equal(row.rowCount, 1);
      assert.equal(row.rows[0].user_id, null);

      const staleBearer = await post("/devices", { token: deviceToken, platform: "android" }, { Authorization: "Bearer not-a-clerk-token" });
      assert.equal(staleBearer.status, 401);

      const unregistered = await post("/devices/unregister", { token: deviceToken });
      assert.equal(unregistered.status, 200);
      assert.deepEqual(await unregistered.json(), { ok: true });
      assert.equal((await database.query("SELECT 1 FROM device_tokens WHERE token = $1", [deviceToken])).rowCount, 0);
    });
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("file upload reaches the storage boundary instead of crashing in request setup", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi({ MINIO_ENDPOINT: "http://127.0.0.1:1" });
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const health = await request(instance.api, "/health");
      if (health.body.storage.status === "unavailable") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const form = new FormData();
    form.set("purpose", "artwork");
    form.set("file", new Blob([Buffer.from("%PDF-1.7\n")], { type: "application/pdf" }), "artwork.pdf");
    const response = await fetch(`${instance.api}/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token("clerk_client")}` },
      body: form,
    });
    const body = await response.json();
    assert.equal(response.status, 503, JSON.stringify(body));
    assert.equal(body.error, "minio_unavailable");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("money and reference inputs rejected by PostgreSQL are client errors at HTTP boundaries", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const fractionalGrant = await request(instance.api, "/credits/grant", {
      method: "POST",
      subject: "clerk_super",
      body: { clientId: "user_client", amountMinor: 100.5 },
    });
    assert.equal(fractionalGrant.status, 400, JSON.stringify(fractionalGrant.body));
    assert.equal(fractionalGrant.body.error, "invalid_grant");

    const fractionalService = await request(instance.api, "/supplier-services", {
      method: "POST",
      subject: "clerk_supplier",
      body: { categoryCode: "marketing_collateral", referenceRateMinor: 12.5 },
    });
    assert.equal(fractionalService.status, 400, JSON.stringify(fractionalService.body));
    assert.equal(fractionalService.body.error, "invalid_service");

    const invalidTurnaround = await request(instance.api, "/supplier-services/svc_banner", {
      method: "PATCH",
      subject: "clerk_supplier",
      body: { turnaroundHours: 0 },
    });
    assert.equal(invalidTurnaround.status, 400, JSON.stringify(invalidTurnaround.body));
    assert.equal(invalidTurnaround.body.error, "invalid_service");

    const invalidZone = await request(instance.api, "/orders", {
      method: "POST",
      subject: "clerk_client",
      body: { productId: "prod_tarpaulin", quantity: 1, address: "Davao", zone: "not_a_zone" },
    });
    assert.equal(invalidZone.status, 400, JSON.stringify(invalidZone.body));
    assert.equal(invalidZone.body.error, "invalid_zone");

    for (const quantity of [0, -3, 2.5, "lots", Number.MAX_SAFE_INTEGER + 1]) {
      const invalidQuantity = await request(instance.api, "/orders", {
        method: "POST",
        subject: "clerk_client",
        body: { productId: "prod_tarpaulin", quantity, address: "Davao", zone: "davao_central" },
      });
      assert.equal(invalidQuantity.status, 400, JSON.stringify({ quantity, response: invalidQuantity.body }));
      assert.equal(invalidQuantity.body.error, "invalid_quantity");
    }

    const defaultQuantity = await request(instance.api, "/orders", {
      method: "POST",
      subject: "clerk_client",
      body: { productId: "prod_tarpaulin", address: "Davao", zone: "davao_central" },
    });
    assert.equal(defaultQuantity.status, 201, JSON.stringify(defaultQuantity.body));
    assert.equal(defaultQuantity.body.order.quantity, 1);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("order creation reports an unseeded catalog explicitly", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.query("DELETE FROM orders");
  await database.query("DELETE FROM catalog_products");
  const instance = await startApi();
  try {
    const response = await request(instance.api, "/orders", {
      method: "POST",
      subject: "clerk_client",
      body: { quantity: 1, address: "Davao", zone: "davao_central" },
    });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.error, "catalog_not_seeded");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("a deferred commit failure cannot crash the API by sending a second response", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.query(`
    CREATE OR REPLACE FUNCTION gridgo_test_fail_audit_commit() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced deferred commit failure'; END $$
  `);
  await database.query(`
    CREATE CONSTRAINT TRIGGER gridgo_test_fail_audit_commit
    AFTER INSERT ON audit_log DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION gridgo_test_fail_audit_commit()
  `);
  const instance = await startApi();
  try {
    await request(instance.api, "/credits/grant", {
      method: "POST",
      subject: "clerk_super",
      body: { clientId: "user_client", amountMinor: 100 },
    }).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const health = await request(instance.api, "/health");
    assert.equal(health.status, 200, instance.output());
    assert.equal(health.body.database.status, "available");
  } finally {
    instance.child.kill("SIGTERM");
    if (instance.child.exitCode == null) await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.query("DROP TRIGGER IF EXISTS gridgo_test_fail_audit_commit ON audit_log");
    await database.query("DROP FUNCTION IF EXISTS gridgo_test_fail_audit_commit()");
    await database.close();
  }
});

function signClerkWebhook(secretBytes, payload) {
  const id = "msg_clerk_identity_test";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", secretBytes).update(`${id}.${timestamp}.${body}`).digest("base64");
  return {
    body,
    headers: {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": `v1,${signature}`,
      "Content-Type": "application/json",
    },
  };
}

test("GET /auth/me and the Clerk webhook refresh the person copy only", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const clerk = await startMockClerkApi({
    clerk_supplier: clerkUserJson("clerk_supplier", "supplier-renamed@gridgo.test", {
      firstName: "Quinn",
      lastName: "",
    }),
  });
  const webhookSecretBytes = Buffer.from("gridgo-test-webhook-secret");
  const webhookSecret = `whsec_${webhookSecretBytes.toString("base64")}`;
  let instance = null;
  try {
    instance = await startApi({
      CLERK_API_URL: clerk.url,
      CLERK_WEBHOOK_SIGNING_SECRET: webhookSecret,
    });

    const me = await request(instance.api, "/auth/me", { subject: "clerk_supplier" });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.user.name, "Quinn");
    assert.equal(me.body.user.email, "supplier-renamed@gridgo.test");
    assert.equal(me.body.user.supplierName, "Print Shop");

    const profile = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(profile.body.supplierProfile.contactName, "Supplier");
    assert.equal(profile.body.supplierProfile.shopName, "Print Shop");

    const unsigned = await fetch(`${instance.api}/webhooks/clerk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "user.updated", data: { id: "clerk_supplier" } }),
    });
    assert.equal(unsigned.status, 400);
    assert.equal((await unsigned.json()).error, "invalid_webhook");

    const signed = signClerkWebhook(webhookSecretBytes, {
      type: "user.updated",
      data: {
        id: "clerk_supplier",
        first_name: "Quinn",
        last_name: "Reyes",
        primary_email_address_id: "idn_clerk_supplier",
        email_addresses: [{ id: "idn_clerk_supplier", email_address: "quinn@gridgo.test" }],
      },
    });
    const hook = await fetch(`${instance.api}/webhooks/clerk`, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
    });
    assert.equal(hook.status, 200, await hook.text());
    const afterHook = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(afterHook.body.user.name, "Quinn Reyes");
    assert.equal(afterHook.body.supplierProfile.contactName, "Supplier");
  } finally {
    if (instance) {
      instance.child.kill("SIGTERM");
      await new Promise((resolve) => instance.child.once("exit", resolve));
    }
    await new Promise((resolve) => clerk.server.close(resolve));
    await database.close();
  }
});

test("legacy verification refuses typed-license-only rider approval", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({
      id: "user_pending_rider",
      clerkUserId: "clerk_pending_rider",
      email: "pending-rider@example.invalid",
      name: "Pending Rider",
      role: "rider",
      verificationStatus: "pending",
      createdAt: AT,
    });
    store.userRoleMemberships.push({ userId: "user_pending_rider", role: "rider", createdAt: AT });
    store.riderProfiles.push({
      userId: "user_pending_rider",
      vehicleType: "motorcycle",
      plateNumber: "ABC 1234",
      licenseNumber: "N01-1234",
      updatedAt: AT,
    });
    store.approvalCases.push({
      id: "apc_pending_rider",
      userId: "user_pending_rider",
      kind: "rider",
      status: "pending",
      version: 1,
      applicationRevision: 1,
      createdAt: AT,
      updatedAt: AT,
    });
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const approved = await request(instance.api, "/users/user_pending_rider/verification", {
      method: "POST",
      subject: "clerk_super",
      body: { status: "approved", note: "Pilot accreditation complete" },
    });
    assert.equal(approved.status, 409, JSON.stringify(approved.body));
    assert.equal(approved.body.error, 'rider_documents_incomplete');
    const persisted = await loadStore(database);
    assert.equal(persisted.approvalCases.find(c => c.id === 'apc_pending_rider').status, 'pending');
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test(
  "event role actor uses database membership and role approval, not legacy primary role",
  { skip: !DATABASE_URL },
  async () => {
    const database = createDatabase({ DATABASE_URL });
    await clearAndFixture(database);
    await database.transaction(async () => {
      const s = await loadStore(database);
      const u = s.users.find((u) => u.id === "user_rider");
      u.role = "client";
      u.accountType = "individual";
      u.verificationStatus = null;
      const supplier = s.users.find((u) => u.id === "user_supplier");
      supplier.role = "client";
      supplier.accountType = "individual";
      supplier.verificationStatus = null;
      s.userRoleMemberships.push({
        userId: supplier.id,
        role: "client",
        createdAt: AT,
      });
      s.clientProfiles.push({
        userId: supplier.id,
        clientKind: "personal",
        updatedAt: AT,
      });
      s.orders.find((o) => o.id === "ord_payout").state = "delivered";
      s.userRoleMemberships.push({
        userId: u.id,
        role: "client",
        createdAt: AT,
      });
      s.clientProfiles.push({
        userId: u.id,
        clientKind: "personal",
        updatedAt: AT,
      });
      await saveStore(database, s);
    });
    const instance = await startApi();
    try {
      const offers = await request(instance.api, "/dispatch/offers", {
        subject: "clerk_rider",
        headers: { "X-GRIDGO-Role": "rider" },
      });
      assert.equal(offers.status, 200, JSON.stringify(offers.body));
      const jobs = await request(instance.api, "/jobs", {
        subject: "clerk_supplier",
        headers: { "X-GRIDGO-Role": "supplier" },
      });
      assert.equal(jobs.status, 200);
      assert.ok(jobs.body.jobs.some((o) => o.id === "ord_payout"));
      const clientJobs = await request(instance.api, "/jobs", {
        subject: "clerk_supplier",
        headers: { "X-GRIDGO-Role": "client" },
      });
      assert.equal(clientJobs.status, 403);
      assert.deepEqual(clientJobs.body, { error: "forbidden" });
      const inferredJobs = await request(instance.api, "/jobs", { subject: "clerk_supplier" });
      assert.equal(inferredJobs.status, 200);
      assert.ok(inferredJobs.body.jobs.some((o) => o.id === "ord_payout"));
      const bypass = await request(
        instance.api,
        "/orders/ord_payout/transition",
        {
          method: "POST",
          subject: "clerk_supplier",
          headers: { "X-GRIDGO-Role": "supplier" },
          body: { state: "issue_window_open" },
        },
      );
      assert.equal(bypass.status, 409);
      assert.equal(bypass.body.error, "transition_not_allowed");
      const forged = await request(instance.api, "/orders", {
        subject: "clerk_client",
        headers: { "X-GRIDGO-Role": "super_admin" },
      });
      assert.equal(forged.status, 403);
      const me = await request(instance.api, "/auth/me", {
        subject: "clerk_rider",
        headers: { "X-GRIDGO-Role": "rider" },
      });
      assert.equal(me.status, 200);
      assert.equal(me.body.user.role, "rider");
      assert.equal(me.body.user.verificationStatus, "approved");
      const original = await loadStore(database);
      assert.equal(
        original.users.find((u) => u.id === "user_rider").role,
        "client",
      );
    } finally {
      instance.child.kill("SIGTERM");
      await new Promise((r) => instance.child.once("exit", r));
      await database.close();
    }
  },
);

test(
  "notification mutations enforce role context and revoked assignment with public responses",
  { skip: !DATABASE_URL },
  async () => {
    const database = createDatabase({ DATABASE_URL });
    await clearAndFixture(database);
    await database.transaction(async () => {
      const s = await loadStore(database);
      s.userRoleMemberships.push({
        userId: "user_rider",
        role: "client",
        createdAt: AT,
      });
      s.clientProfiles.push({
        userId: "user_rider",
        clientKind: "personal",
        updatedAt: AT,
      });
      s.orders.find((o) => o.id === "ord_payout").riderId = "user_rider";
      s.notifications.push({
        id: "scoped_rider_n",
        userId: "user_rider",
        appRole: "rider",
        type: "order_rider_assigned",
        orderId: "ord_payout",
        title: "Assigned trip",
        body: "Safe",
        read: false,
        at: AT,
        occurrenceKey: "internal_occurrence",
      });
      await saveStore(database, s);
    });
    const instance = await startApi();
    try {
      for (const method of ["PATCH", "DELETE"]) {
        const response = await request(
          instance.api,
          "/notifications/scoped_rider_n",
          {
            method,
            subject: "clerk_rider",
            headers: { "X-GRIDGO-Role": "client" },
            ...(method === "PATCH" ? { body: { read: true } } : {}),
          },
        );
        assert.equal(response.status, 403, JSON.stringify(response.body));
      }
      await database.transaction(async () => {
        const s = await loadStore(database);
        s.notifications.push({
          id: "silent_replay_n",
          userId: "user_rider",
          appRole: "rider",
          type: "general",
          title: "Silent own action",
          body: "Safe",
          read: false,
          at: AT,
          push: false,
        });
        await saveStore(database, s);
      });
      const controller = new AbortController();
      const stream = await fetch(
        `${instance.api}/notifications/stream?role=rider`,
        {
          headers: { Authorization: `Bearer ${token("clerk_rider")}` },
          signal: controller.signal,
        },
      );
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader();
      let received = "";
      const stop = setTimeout(() => controller.abort(), 300);
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          received += new TextDecoder().decode(chunk.value);
        }
      } catch (error) {
        if (error.name !== "AbortError") throw error;
      } finally {
        clearTimeout(stop);
        controller.abort();
      }
      assert.match(received, /scoped_rider_n/);
      assert.doesNotMatch(received, /silent_replay_n/);
      const permitted = await request(
        instance.api,
        "/notifications/scoped_rider_n",
        {
          method: "PATCH",
          subject: "clerk_rider",
          headers: { "X-GRIDGO-Role": "rider" },
          body: { read: true },
        },
      );
      assert.equal(permitted.status, 200);
      assert.equal(permitted.body.notification.occurrenceKey, undefined);
      assert.equal(permitted.body.notification.appRole, undefined);
      assert.equal(permitted.body.notification.orderState, "completed");
      await database.transaction(async () => {
        const s = await loadStore(database);
        s.orders.find((o) => o.id === "ord_payout").riderId = null;
        await saveStore(database, s);
      });
      for (const method of ["PATCH", "DELETE"]) {
        const response = await request(
          instance.api,
          "/notifications/scoped_rider_n",
          {
            method,
            subject: "clerk_rider",
            headers: { "X-GRIDGO-Role": "rider" },
            ...(method === "PATCH" ? { body: { read: false } } : {}),
          },
        );
        assert.equal(response.status, 403, JSON.stringify(response.body));
      }
    } finally {
      instance.child.kill("SIGTERM");
      await new Promise((r) => instance.child.once("exit", r));
      await database.close();
    }
  },
);

 test(
   "directory role filters remain distinct from authenticated app context",
   { skip: !DATABASE_URL },
   async () => {
     const database = createDatabase({ DATABASE_URL });
     await clearAndFixture(database);
     const instance = await startApi();
     try {
       for (const [subject, role] of [
         ["clerk_ops", "ops_admin"],
         ["clerk_super", "super_admin"],
       ]) {
         for (const filter of ["supplier", "rider", "client"]) {
           const response = await request(
             instance.api,
             `/users?role=${filter}`,
             { subject, headers: { "X-GRIDGO-Role": role } },
           );
           assert.equal(response.status, 200, JSON.stringify(response.body));
           assert.ok(response.body.users.length > 0);
           assert.ok(response.body.users.every((u) => u.role === filter));
         }
         const response = await request(
           instance.api,
           "/notifications?role=rider",
           { subject, headers: { "X-GRIDGO-Role": role } },
         );
         assert.equal(response.status, 403);
       }
     } finally {
       instance.child.kill("SIGTERM");
       await new Promise((r) => instance.child.once("exit", r));
       await database.close();
     }
   },
 );

test("supplier directory exposes the saved shop contact only to staff", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.userRoleMemberships.push({ userId: "user_promote", role: "supplier", createdAt: AT });
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const updated = await request(instance.api, "/me/supplier-profile", {
      method: "PATCH", subject: "clerk_supplier",
      body: { expectedVersion: 1, contactName: "New Shop Contact" },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    for (const subject of ["clerk_ops", "clerk_super"]) {
      const directory = await request(instance.api, "/users?role=supplier", { subject });
      assert.equal(directory.status, 200);
      const supplier = directory.body.users.find((u) => u.id === "user_supplier");
      assert.equal(supplier.contactName, "New Shop Contact");
      assert.equal(supplier.name, "Supplier");
      assert.equal(supplier.supplierName, "Print Shop");
      assert.equal(directory.body.users.find((u) => u.id === "user_promote").contactName, null);
      for (const role of ["client", "rider", "ops_admin", "super_admin"]) {
        const other = await request(instance.api, `/users?role=${role}`, { subject });
        assert.equal(other.status, 200);
        assert.ok(other.body.users.length > 0);
        assert.ok(other.body.users.every((u) => !Object.hasOwn(u, "contactName")));
      }
    }
    for (const subject of [undefined, "clerk_client", "clerk_supplier", "clerk_rider"]) {
      const denied = await request(instance.api, "/users?role=supplier", { subject });
      assert.equal(denied.status, subject ? 403 : 401);
    }
    const matching = await request(instance.api, "/orders/ord_payout/eligible-suppliers", { subject: "clerk_ops" });
    assert.equal(matching.status, 200);
    assert.ok(matching.body.candidates.length > 0);
    assert.ok(matching.body.candidates.every((c) => !Object.hasOwn(c.supplier, "contactName")));
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test(
  "supplier service verification and assignment use current membership approval",
  { skip: !DATABASE_URL },
  async () => {
    const database = createDatabase({ DATABASE_URL });
    await clearAndFixture(database);
    await database.transaction(async () => {
      const s = await loadStore(database);
      const rider = s.users.find((u) => u.id === "user_rider");
      rider.role = "client";
      delete rider.verificationStatus;
      s.userRoleMemberships.push({
        userId: rider.id,
        role: "client",
        createdAt: AT,
      });
      s.clientProfiles.push({
        userId: rider.id,
        clientKind: "personal",
        updatedAt: AT,
      });
      const u = s.users.find((u) => u.id === "user_supplier");
      u.role = "client";
      delete u.verificationStatus;
      delete u.shop;
      s.userRoleMemberships.push({
        userId: u.id,
        role: "client",
        createdAt: AT,
      });
      s.clientProfiles.push({
        userId: u.id,
        clientKind: "personal",
        updatedAt: AT,
      });
      s.supplierServices.find((v) => v.id === "svc_banner").state =
        "pending_verification";
      await saveStore(database, s);
    });
    const instance = await startApi();
    try {
      const directory = await request(instance.api, "/users?role=supplier", {
        subject: "clerk_ops",
        headers: { "X-GRIDGO-Role": "ops_admin" },
      });
      assert.equal(directory.status, 200);
      const member = directory.body.users.find((u) => u.id === "user_supplier");
      assert.equal(member?.role, "supplier");
      assert.equal(member.verificationStatus, "approved");
      assert.ok(member.shop);
      const riderDirectory = await request(instance.api, "/users?role=rider", {
        subject: "clerk_ops",
        headers: { "X-GRIDGO-Role": "ops_admin" },
      });
      assert.equal(riderDirectory.status, 200);
      const riderMember = riderDirectory.body.users.find(
        (u) => u.id === "user_rider",
      );
      assert.equal(riderMember?.role, "rider");
      assert.equal(riderMember.verificationStatus, "approved");
      assert.ok(riderMember.riderProfile);
      const verify = await request(
        instance.api,
        "/supplier-services/svc_banner/verify",
        {
          method: "POST",
          subject: "clerk_ops",
          headers: { "X-GRIDGO-Role": "ops_admin" },
          body: {},
        },
      );
      assert.equal(verify.status, 200, JSON.stringify(verify.body));
      assert.equal(verify.body.service.state, "live");
      const created = await request(instance.api, "/orders", {
        method: "POST",
        subject: "clerk_client",
        body: {
          productId: "prod_tarpaulin",
          title: "Membership assignment",
          quantity: 1,
          size: "2m x 3m",
          material: "13oz tarpaulin",
          finish: "hemmed",
          address: "Bajada",
          zone: "davao_central",
          submit: true,
        },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = created.body.order.id;
      for (const state of ["needs_qa", "approved_for_matching"]) {
        const result = await request(instance.api, `/orders/${id}/transition`, {
          method: "POST",
          subject: "clerk_ops",
          body: { state },
        });
        assert.equal(result.status, 200, JSON.stringify(result.body));
      }
      const candidates = await request(
        instance.api,
        `/orders/${id}/eligible-suppliers`,
        { subject: "clerk_ops" },
      );
      assert.equal(candidates.status, 200);
      assert.equal(
        candidates.body.candidates.find(
          (c) => c.supplier.id === "user_supplier",
        )?.eligible,
        true,
      );
      const assigned = await request(instance.api, `/orders/${id}/transition`, {
        method: "POST",
        subject: "clerk_ops",
        body: { state: "supplier_assigned", supplierId: "user_supplier" },
      });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      await database.transaction(async () => {
        const s = await loadStore(database);
        s.approvalCases.find((c) => c.id === "case_supplier").status =
          "suspended";
        s.approvalCases.find((c) => c.id === "case_supplier").suspensionReason =
          "Approval hold";
        s.orders.find((o) => o.id === id).state = "approved_for_matching";
        await saveStore(database, s);
      });
      const denied = await request(
        instance.api,
        "/supplier-services/svc_banner/verify",
        { method: "POST", subject: "clerk_ops", body: {} },
      );
      assert.equal(denied.status, 409);
      assert.equal(denied.body.verificationStatus, "suspended");
      const ineligible = await request(
        instance.api,
        `/orders/${id}/eligible-suppliers`,
        { subject: "clerk_ops" },
      );
      assert.equal(
        ineligible.body.candidates.find(
          (c) => c.supplier.id === "user_supplier",
        )?.eligible,
        false,
      );
      const refused = await request(instance.api, `/orders/${id}/transition`, {
        method: "POST",
        subject: "clerk_ops",
        body: { state: "supplier_assigned", supplierId: "user_supplier" },
      });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, "supplier_not_approved");
      const matchedRefused = await request(instance.api, `/orders/${id}/transition`, {
        method: "POST",
        subject: "clerk_ops",
        body: { state: "supplier_assigned" },
      });
      assert.equal(matchedRefused.status, 409);
      assert.equal(matchedRefused.body.error, "supplier_not_approved");
      assert.equal((await loadStore(database)).orders.find((o) => o.id === id).state, "approved_for_matching");
      await database.transaction(async () => {
        const s = await loadStore(database);
        s.userRoleMemberships = s.userRoleMemberships.filter((m) => m.userId !== "user_supplier" || m.role !== "supplier");
        await saveStore(database, s);
      });
      const revoked = await request(instance.api, `/orders/${id}/transition`, {
        method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" },
      });
      assert.equal(revoked.status, 404);
      assert.equal(revoked.body.error, "supplier_not_found");
      await database.transaction(async () => {
        const s = await loadStore(database);
        s.userRoleMemberships.push({ userId: "user_supplier", role: "supplier", createdAt: AT });
        s.approvalCases.find((c) => c.id === "case_supplier").status = "approved";
        await saveStore(database, s);
      });
      const matched = await request(instance.api, `/orders/${id}/transition`, {
        method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" },
      });
      assert.equal(matched.status, 200, JSON.stringify(matched.body));

    } finally {
      instance.child.kill("SIGTERM");
      await new Promise((r) => instance.child.once("exit", r));
      await database.close();
    }
  },
);

test("device HTTP registration preserves legacy FCM and honors explicit anonymous APNs", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    for (const subject of [undefined, "clerk_client"]) {
      const prefix = subject || "anonymous";
      const fcmToken = `${prefix}:` + "x".repeat(150);
      const nativeToken = (subject ? "a" : "b").repeat(64);
      for (const [deviceToken, tokenProvider] of [[fcmToken, undefined], [nativeToken, "apns"]]) {
        const response = await request(instance.api, "/devices", {
          method: "POST", subject, body: { platform: "ios", token: deviceToken, ...(tokenProvider ? { tokenProvider } : {}) },
        });
        assert.equal(response.status, subject ? 201 : 200, JSON.stringify(response.body));
        if (!subject) assert.deepEqual(response.body, { ok: true });
        const s = await loadStore(database);
        assert.equal(s.deviceTokens.find((d) => d.token === deviceToken).tokenProvider, tokenProvider || "fcm");
      }
    }
    const invalid = await request(instance.api, "/devices", {
      method: "POST", body: { platform: "android", token: "a".repeat(64), tokenProvider: "apns" },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_token_provider");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("payment HTTP confirmation emits one QA transition and no repeated delivery lifecycle", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database, { moneyModelVersion: 3 });
  await database.transaction(async () => {
    const s = await loadStore(database);
    const order = s.orders.find((o) => o.id === "ord_payout");
    order.state = "initial_payment_review";
    order.payments.initial.status = "pending_confirmation";
    order.payoutMilestones = [];
    order.timeline = [{ state: "initial_payment_review", at: AT, by: "user_client" }];
    await saveStore(database, s);
  });
  const instance = await startApi();
  try {
    const initial = await request(instance.api, "/orders/ord_payout/payments/initial/confirm", {
      method: "POST", subject: "clerk_ops", body: {},
    });
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.order.state, "needs_qa");
    const qaStore = await loadStore(database);
    assert.equal(qaStore.notifications.filter((n) => n.orderId === "ord_payout" && n.type === "order_needs_qa").length, 1);
    await database.transaction(async () => {
      const s = await loadStore(database);
      const order = s.orders.find((o) => o.id === "ord_payout");
      order.state = "out_for_delivery";
      order.riderId = "user_rider";
      order.payments.final_online.status = "pending_confirmation";
      order.timeline.push({ state: "out_for_delivery", at: AT, by: "user_rider" });
      await saveStore(database, s);
    });
    const final = await request(instance.api, "/orders/ord_payout/payments/final_online/confirm", {
      method: "POST", subject: "clerk_ops", body: {},
    });
    assert.equal(final.status, 200, JSON.stringify(final.body));
    const s = await loadStore(database);
    assert.equal(s.notifications.some((n) => n.orderId === "ord_payout" && n.type === "order_out_for_delivery"), false);
    for (const [userId, appRole] of [["user_ops", "ops_admin"], ["user_super", "super_admin"]]) {
      assert.equal(s.notifications.filter((n) => n.orderId === "ord_payout" && n.type === "ops_payment_confirmed" && n.userId === userId && n.appRole === appRole).length, 2);
    }
    assert.equal(s.notifications.filter((n) => n.type === "rider_delivery_payment_cleared").length, 1);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("rider dispatch earnings and Ops finance keep their rate across a settings edit", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = structuredClone(store.orders.find((row) => row.id === "ord_payout"));
    Object.assign(order, { id: "ord_rider_split", state: "ready_for_dispatch", riderId: null,
      riderCommissionBps: 8500, riderPayoutMinor: 2125, platformDeliveryShareMinor: 375 });
    store.orders.push(order);
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const settings = await request(instance.api, "/settings", { subject: "clerk_ops" });
    const updated = await request(instance.api, "/settings", {
      method: "PATCH", subject: "clerk_super",
      body: { expectedVersion: settings.body.version, riderCommissionBps: 7000, reason: "Future rider jobs" },
    });
    assert.equal(updated.status, 200);
    const offers = await request(instance.api, "/dispatch/offers", { subject: "clerk_rider" });
    const offer = offers.body.offers.find((row) => row.id === "ord_rider_split");
    assert.equal(offer.riderCommissionBps, 8500);
    assert.equal(offer.riderPayoutMinor, 2125);
    assert.equal(offer.platformDeliveryShareMinor, 375);
    const accepted = await request(instance.api, "/dispatch/ord_rider_split/accept", {
      method: "POST", subject: "clerk_rider", body: {},
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.order.riderPayoutMinor, 2125);
    const earnings = await request(instance.api, "/orders", { subject: "clerk_rider" });
    assert.equal(earnings.body.orders.find((row) => row.id === offer.id).riderPayoutMinor, 2125);
    for (const subject of ["clerk_ops", "clerk_super"]) {
      const finance = await request(instance.api, `/orders/${offer.id}`, { subject });
      assert.equal(finance.body.order.deliverySettlement.riderPayoutMinor, 2125);
      assert.equal(finance.body.order.platformRevenue.billedMinor, 10375);
    }
    for (const subject of ["clerk_client", "clerk_supplier"]) {
      const response = await request(instance.api, `/orders/${offer.id}`, { subject });
      assert.equal(response.status, 200);
      assert.equal(response.body.order.riderCommissionBps, undefined);
      assert.equal(response.body.order.riderPayoutMinor, undefined);
      assert.equal(response.body.order.platformDeliveryShareMinor, undefined);
      assert.equal(response.body.order.deliverySettlement, undefined);
      assert.equal(response.body.order.deliveryFeeMinor, 2500);
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

/** Stands in for both Google endpoints push uses: OAuth token mint and FCM v1 send. */
async function startMockFcm() {
  const sends = [];
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/token") return res.end(JSON.stringify({ access_token: "ya29.mock", expires_in: 3600 }));
      if (req.url === "/v1/projects/gridgo-test/messages:send") {
        sends.push({ at: Date.now(), body: JSON.parse(text) });
        return res.end(JSON.stringify({ name: "projects/gridgo-test/messages/mock" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), "gridgo-fcm-"));
  const file = path.join(dir, "fcm-service-account.json");
  await writeFile(file, JSON.stringify({
    project_id: "gridgo-test",
    client_email: "push-test@gridgo-test.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: `${origin}/token`,
  }));
  return {
    sends,
    env: { GRIDGO_FCM_SERVICE_ACCOUNT_FILE: file, GRIDGO_FCM_BASE_URL: origin },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a committed notification is pushed right after commit, not on the next lifecycle tick", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const fcm = await startMockFcm();
  // A one-hour tick: only the post-commit kick can deliver inside this test.
  const instance = await startApi({
    ...fcm.env,
    GRIDGO_LIFECYCLE_INTERVAL_MS: "3600000",
    GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS: "0",
  });
  try {
    const before = (await request(instance.api, "/health")).body.push;
    assert.equal(before.status, "configured");
    assert.equal(before.sentSinceBoot, false);
    assert.deepEqual(before.sinceBoot, { accepted: 0, pruned: 0, failed: 0 });

    const deviceToken = "client-phone:" + "x".repeat(120);
    const registered = await request(instance.api, "/devices", {
      method: "POST", subject: "clerk_client", body: { platform: "android", token: deviceToken, appRole: "client" },
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));

    const sentAt = Date.now();
    const announced = await request(instance.api, "/announcements", {
      method: "POST", subject: "clerk_ops", body: { audience: "clients", title: "Hello", body: "Pilot news" },
    });
    assert.equal(announced.status, 201, JSON.stringify(announced.body));

    for (let attempt = 0; attempt < 200 && !fcm.sends.length; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fcm.sends.length, 1, instance.output());
    const [sent] = fcm.sends;
    assert.ok(sent.at - sentAt < 5000, `push left ${sent.at - sentAt} ms after the request`);
    assert.equal(sent.body.message.token, deviceToken);
    assert.equal(sent.body.validate_only, undefined);
    assert.equal(sent.body.message.data.type, "announcement");
    assert.ok(sent.body.message.data.notificationId);

    let row;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      row = (await database.query("SELECT status, attempts FROM notification_push_outbox")).rows[0];
      if (row?.status === "delivered") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(row, { status: "delivered", attempts: 1 });

    const after = (await request(instance.api, "/health")).body.push;
    assert.equal(after.status, "available");
    assert.equal(after.sentSinceBoot, true);
    assert.deepEqual(after.sinceBoot, { accepted: 1, pruned: 0, failed: 0 });

    const stats = await request(instance.api, "/ops/push/stats", { subject: "clerk_ops" });
    assert.equal(stats.status, 200);
    assert.equal(stats.body.outbox.last24h.byStatus.delivered, 1);
    assert.equal(typeof stats.body.outbox.lastDeliveredAt, "string");
    assert.equal(stats.body.provider.sentSinceBoot, true);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await fcm.close();
    await database.close();
  }
});

test("push stats are Operations/Super Admin aggregates of reach and outbox outcomes", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const s = await loadStore(database);
    const device = (id, userId, appRole, updatedAt) => ({
      id, userId, token: `${id}:` + "t".repeat(80), platform: "android",
      ...(appRole ? { appRole } : {}), tokenProvider: "fcm", createdAt: updatedAt, updatedAt,
    });
    const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
    s.deviceTokens.push(
      device("dev_client_new", "user_client", "client", daysAgo(1)),
      device("dev_client_old", "user_promote", "client", daysAgo(20)),
      device("dev_rider", "user_rider", "rider", daysAgo(3)),
      device("dev_supplier_stale", "user_supplier", "supplier", daysAgo(45)),
      device("dev_unclaimed", null, null, daysAgo(2)),
    );
    for (const n of ["n1", "n2", "n3", "n4"])
      s.notifications.push({ id: `ntf_${n}`, userId: "user_client", type: "general", title: "T", body: "B", at: AT, read: false });
    await saveStore(database, s);
  });
  const instance = await startApi();
  try {
    // The fixture's elapsed issue window closes on the first request and queues
    // real outbox rows; settle that, then keep only the rows this test states.
    assert.equal((await request(instance.api, "/ops/push/stats")).status, 401);
    assert.equal((await request(instance.api, "/orders", { subject: "clerk_client" })).status, 200);
    await database.query("DELETE FROM notification_push_outbox");
    const outbox = [
      ["ntf_n1", "delivered", null, "1 hour"],
      ["ntf_n2", "failed", "UNAVAILABLE", "2 hours"],
      ["ntf_n3", "pending", "QUOTA_EXCEEDED", "3 days"],
      ["ntf_n4", "suppressed", "UNREGISTERED", "10 days"],
    ];
    for (const [notificationId, status, code, age] of outbox) {
      await database.query(
        `INSERT INTO notification_push_outbox(notification_id, device_id, user_id, status, last_code, updated_at)
         VALUES ($1, 'dev_client_new', 'user_client', $2, $3, now() - $4::interval)`,
        [notificationId, status, code, age],
      );
    }
    await database.query(
      "INSERT INTO device_token_checks(device_id, checked_at, last_code) VALUES ('dev_rider', now() - interval '1 hour', NULL), ('dev_client_old', now() - interval '3 days', 'UNAVAILABLE')",
    );
    for (const subject of ["clerk_client", "clerk_supplier", "clerk_rider"]) {
      const refused = await request(instance.api, "/ops/push/stats", { subject });
      assert.deepEqual([refused.status, refused.body], [403, { error: "forbidden" }], subject);
    }
    for (const subject of ["clerk_ops", "clerk_super"]) {
      const { status, body } = await request(instance.api, "/ops/push/stats", { subject });
      assert.equal(status, 200, subject);
      assert.deepEqual(Object.keys(body).sort(), ["devices", "generatedAt", "outbox", "provider"]);
      const { byAppRole, validation, ...totals } = body.devices;
      assert.deepEqual(totals, { total: 5, claimed: 4, unclaimed: 1, seenLast7Days: 3, seenLast30Days: 4 });
      assert.deepEqual(byAppRole, [
        { appRole: "client", total: 2, claimed: 2, unclaimed: 0, seenLast7Days: 1, seenLast30Days: 2 },
        { appRole: "rider", total: 1, claimed: 1, unclaimed: 0, seenLast7Days: 1, seenLast30Days: 1 },
        { appRole: "supplier", total: 1, claimed: 1, unclaimed: 0, seenLast7Days: 0, seenLast30Days: 0 },
        { appRole: null, total: 1, claimed: 0, unclaimed: 1, seenLast7Days: 1, seenLast30Days: 1 },
      ]);
      assert.equal(validation.checkedLast24h, 1);
      assert.equal(validation.neverChecked, 3);
      assert.equal(validation.lastCheckFailed, 1);
      assert.equal(typeof validation.lastCheckedAt, "string");
      assert.deepEqual(body.outbox.last24h, {
        total: 2,
        byStatus: { pending: 0, sending: 0, delivered: 1, suppressed: 0, expired: 0, failed: 1 },
        byLastCode: [{ status: "failed", code: "UNAVAILABLE", count: 1 }],
      });
      assert.deepEqual(body.outbox.last7d, {
        total: 3,
        byStatus: { pending: 1, sending: 0, delivered: 1, suppressed: 0, expired: 0, failed: 1 },
        byLastCode: [
          { status: "pending", code: "QUOTA_EXCEEDED", count: 1 },
          { status: "failed", code: "UNAVAILABLE", count: 1 },
        ],
      });
      assert.equal(typeof body.outbox.lastDeliveredAt, "string");
      assert.equal(body.provider.status, "disabled");
      assert.equal(body.provider.sentSinceBoot, false);
      // Aggregates only: no registration, person, or token material.
      const text = JSON.stringify(body);
      for (const secret of ["dev_", "user_", "tttt", "ntf_"]) assert.equal(text.includes(secret), false, secret);
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("a suspended shop is not an assignment candidate until restored", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const created = await request(instance.api, "/orders", {
      method: "POST", subject: "clerk_client",
      body: { productId: "prod_tarpaulin", title: "Account standing assignment", quantity: 1,
        size: "2m x 3m", material: "13oz tarpaulin", finish: "hemmed",
        address: "Bajada", zone: "davao_central", submit: true },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const orderId = created.body.order.id;
    for (const state of ["needs_qa", "approved_for_matching"]) {
      const result = await request(instance.api, `/orders/${orderId}/transition`, {
        method: "POST", subject: "clerk_ops", body: { state },
      });
      assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    const candidates = async () => {
      const result = await request(instance.api, `/orders/${orderId}/eligible-suppliers`, { subject: "clerk_ops" });
      assert.equal(result.status, 200);
      return result.body.candidates.filter((row) => row.eligible).map((row) => row.supplier.id);
    };
    assert.ok((await candidates()).includes("user_supplier"));
    const held = await request(instance.api, "/users/user_supplier/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "suspended", reason: "Account review" },
    });
    assert.equal(held.status, 200);
    assert.ok(!(await candidates()).includes("user_supplier"));
    const assigned = await request(instance.api, `/orders/${orderId}/transition`, {
      method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned", supplierId: "user_supplier" },
    });
    assert.equal(assigned.status, 409);
    assert.equal(assigned.body.error, "supplier_not_approved");
    const restored = await request(instance.api, "/users/user_supplier/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "active", reason: "Review complete" },
    });
    assert.equal(restored.status, 200);
    assert.ok((await candidates()).includes("user_supplier"));
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("a suspended rider gets no dispatch offer while active riders do", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders.find((row) => row.id === "ord_payout").state = "supplier_self_qc";
    store.users.push({ id: "rider_active", clerkUserId: "clerk_rider_active", email: "active@gridgo.test",
      name: "Active Rider", role: "rider", accountStatus: "active", verificationStatus: "approved", createdAt: AT });
    store.userRoleMemberships.push({ userId: "rider_active", role: "rider", createdAt: AT });
    store.approvalCases.push({ id: "case_rider_active", userId: "rider_active", kind: "rider",
      status: "approved", version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const held = await request(instance.api, "/users/user_rider/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "suspended", reason: "Account review" },
    });
    assert.equal(held.status, 200);
    const ready = await request(instance.api, "/orders/ord_payout/transition", {
      method: "POST", subject: "clerk_supplier", body: { state: "ready_for_dispatch" },
    });
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    const stored = await loadStoreEventually(database, (store) => store.orders.some(
      (row) => row.id === "ord_payout" && row.state === "ready_for_dispatch",
    ));
    const offers = stored.notifications.filter((row) => row.orderId === "ord_payout" && row.type === "dispatch_available");
    assert.deepEqual(offers.map((row) => row.userId), ["rider_active"]);
    const assigned = await request(instance.api, "/orders/ord_payout/transition", {
      method: "POST", subject: "clerk_ops", body: { state: "rider_assigned", riderId: "user_rider" },
    });
    assert.equal(assigned.status, 409);
    assert.equal(assigned.body.error, "rider_not_approved");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("account suspend, remove, and restore are audited and separate from accreditation", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  try {
    const ordersBefore = await request(instance.api, "/orders", { subject: "clerk_client" });
    assert.equal(ordersBefore.status, 200, JSON.stringify(ordersBefore.body));

    const opsRemove = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_ops", body: { status: "removed", reason: "Not allowed" },
    });
    assert.equal(opsRemove.status, 403);
    assert.equal(opsRemove.body.error, "forbidden");

    const superRemoved = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "removed", reason: "Closed for the check" },
    });
    assert.equal(superRemoved.status, 200, JSON.stringify(superRemoved.body));
    const opsRestoreRemoved = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_ops", body: { status: "active", reason: "Bring them back" },
    });
    assert.equal(opsRestoreRemoved.status, 403);
    assert.equal(opsRestoreRemoved.body.error, "forbidden");
    const superRestored = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "active", reason: "Check finished" },
    });
    assert.equal(superRestored.status, 200, JSON.stringify(superRestored.body));
    assert.equal(superRestored.body.user.accountStatus, "active");

    const opsSuspend = await request(instance.api, "/users/user_rider/account", {
      method: "PATCH", subject: "clerk_ops", body: { status: "suspended", reason: "Desk hold" },
    });
    assert.equal(opsSuspend.status, 200, JSON.stringify(opsSuspend.body));
    assert.equal(opsSuspend.body.user.accountStatus, "suspended");
    assert.equal(opsSuspend.body.user.accountStatusReason, "Desk hold");
    const opsRestore = await request(instance.api, "/users/user_rider/account", {
      method: "PATCH", subject: "clerk_ops", body: { status: "active", reason: "Hold lifted" },
    });
    assert.equal(opsRestore.status, 200, JSON.stringify(opsRestore.body));
    assert.equal(opsRestore.body.user.accountStatus, "active");

    for (const reason of [undefined, "   "]) {
      const missing = await request(instance.api, "/users/user_client/account", {
        method: "PATCH", subject: "clerk_super", body: { status: "suspended", ...(reason == null ? {} : { reason }) },
      });
      assert.equal(missing.status, 400, JSON.stringify(missing.body));
      assert.equal(missing.body.error, "reason_required");
      assert.match(missing.body.message, /reason/i);
    }
    const restoreWithoutReason = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "active", reason: "" },
    });
    assert.equal(restoreWithoutReason.status, 400);
    assert.equal(restoreWithoutReason.body.error, "reason_required");

    const invalid = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "banned", reason: "No such status" },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_account_status");

    const missingUser = await request(instance.api, "/users/user_missing/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "suspended", reason: "Nobody" },
    });
    assert.equal(missingUser.status, 404);
    assert.equal(missingUser.body.error, "user_not_found");

    const riderHold = await request(instance.api, "/users/user_rider/verification", {
      method: "POST", subject: "clerk_super", body: { status: "suspended", reason: "Licence review" },
    });
    assert.equal(riderHold.status, 200, JSON.stringify(riderHold.body));
    assert.equal(riderHold.body.user.verificationStatus, "suspended");
    const riderMe = await request(instance.api, "/auth/me", { subject: "clerk_rider" });
    assert.equal(riderMe.status, 200);
    assert.equal(riderMe.body.user.accountStatus, "active");
    assert.equal(riderMe.body.user.accountStatusReason, null);
    const offers = await request(instance.api, "/dispatch/offers", { subject: "clerk_rider" });
    assert.equal(offers.status, 403);
    assert.equal(offers.body.error, "forbidden");

    const caseSuspend = await request(instance.api, "/approval-cases/case_supplier/suspend", {
      method: "POST", subject: "clerk_super",
      body: { expectedVersion: 1, requestId: "accredit-suspend", reason: "Shop documents" },
    });
    assert.equal(caseSuspend.status, 200, JSON.stringify(caseSuspend.body));
    assert.equal(caseSuspend.body.approvalCase.status, "suspended");
    const supplierJobs = await request(instance.api, "/jobs", { subject: "clerk_supplier" });
    assert.equal(supplierJobs.status, 403);
    assert.equal(supplierJobs.body.error, "forbidden");
    const supplierBefore = await request(instance.api, "/auth/me/supplier", { subject: "clerk_supplier" });
    assert.equal(supplierBefore.status, 200);
    assert.equal(supplierBefore.body.user.accountStatus, "active");

    const promoted = await request(instance.api, "/users/user_ops/role", {
      method: "PATCH", subject: "clerk_super", body: { role: "super_admin", reason: "second administrator" },
    });
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    const self = await request(instance.api, "/users/user_ops/account", {
      method: "PATCH", subject: "clerk_ops", body: { status: "suspended", reason: "I am leaving" },
    });
    assert.equal(self.status, 409);
    assert.equal(self.body.error, "self_account");

    const suspended = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "suspended", reason: "  Missed a payment  " },
    });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
    assert.equal(suspended.body.user.accountStatus, "suspended");
    assert.equal(suspended.body.user.accountStatusReason, "Missed a payment");
    const blocked = await request(instance.api, "/orders", { subject: "clerk_client" });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error, "account_suspended");
    assert.equal(blocked.body.reason, "Missed a payment");
    const me = await request(instance.api, "/auth/me", { subject: "clerk_client" });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.accountStatus, "suspended");
    assert.equal(me.body.user.accountStatusReason, "Missed a payment");
    const clientProjection = await request(instance.api, "/auth/me/client", { subject: "clerk_client" });
    assert.equal(clientProjection.status, 200);
    assert.equal(clientProjection.body.user.accountStatusReason, "Missed a payment");
    const directory = await request(instance.api, "/users", { subject: "clerk_super" });
    const listed = directory.body.users.find((user) => user.id === "user_client");
    assert.equal(listed.accountStatus, "suspended");
    assert.equal(listed.accountStatusReason, "Missed a payment");
    const verificationProjection = await request(instance.api, "/users/user_client", { subject: "clerk_super" });
    assert.equal(verificationProjection.status, 200);
    assert.equal(Object.hasOwn(verificationProjection.body.user, "accountStatusReason"), false);

    const removed = await request(instance.api, "/users/user_supplier/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "removed", reason: "Closed the shop" },
    });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.user.accountStatus, "removed");
    const removedJobs = await request(instance.api, "/jobs", { subject: "clerk_supplier" });
    assert.equal(removedJobs.status, 403);
    assert.equal(removedJobs.body.error, "account_removed");
    assert.equal(removedJobs.body.reason, "Closed the shop");
    const supplierMe = await request(instance.api, "/auth/me", { subject: "clerk_supplier" });
    assert.equal(supplierMe.status, 200);
    assert.equal(supplierMe.body.user.accountStatusReason, "Closed the shop");

    const persisted = await loadStoreEventually(
      database,
      (store) => store.users.some((user) => user.id === "user_client" && user.accountStatus === "suspended")
        && store.auditLog.some((entry) => entry.action === "user.account_remove"),
    );
    const client = persisted.users.find((user) => user.id === "user_client");
    const supplier = persisted.users.find((user) => user.id === "user_supplier");
    assert.equal(client.accountStatusReason, "Missed a payment");
    assert.equal(client.accountStatusBy, "user_super");
    assert.ok(client.accountStatusAt);
    assert.equal(supplier.clerkUserId, "clerk_supplier");
    assert.equal(supplier.accountStatus, "removed");
    assert.equal(persisted.userRoleMemberships.some((membership) => membership.userId === "user_supplier"), true);
    for (const [action, entityId, reason] of [
      ["user.account_suspend", "user_client", "Missed a payment"],
      ["user.account_remove", "user_supplier", "Closed the shop"],
    ]) {
      const entry = persisted.auditLog.find((candidate) => candidate.action === action && candidate.entityId === entityId);
      assert.ok(entry, action);
      assert.equal(entry.entityType, "user");
      assert.equal(entry.reason, reason);
    }

    const restored = await request(instance.api, "/users/user_client/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "active", reason: "Payment landed" },
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.user.accountStatus, "active");
    assert.equal(restored.body.user.accountStatusReason, null);
    const ordersAfter = await request(instance.api, "/orders", { subject: "clerk_client" });
    assert.equal(ordersAfter.status, 200, JSON.stringify(ordersAfter.body));
    const afterRestore = await loadStoreEventually(
      database,
      (store) => store.auditLog.some((entry) => entry.action === "user.account_restore" && entry.reason === "Payment landed"),
    );
    const restoredClient = afterRestore.users.find((user) => user.id === "user_client");
    assert.equal(restoredClient.accountStatus, "active");
    assert.equal(restoredClient.accountStatusReason, undefined);
    assert.equal(restoredClient.accountStatusAt, undefined);
    assert.equal(restoredClient.accountStatusBy, undefined);

    const heldAdmin = await request(instance.api, "/users/user_ops/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "suspended", reason: "Away from the desk" },
    });
    assert.equal(heldAdmin.status, 200, JSON.stringify(heldAdmin.body));
    const lastAdmin = await request(instance.api, "/users/user_super/account", {
      method: "PATCH", subject: "clerk_super", body: { status: "removed", reason: "Stepping down" },
    });
    assert.equal(lastAdmin.status, 409);
    assert.equal(lastAdmin.body.error, "last_super_admin");
    assert.equal(
      lastAdmin.body.message,
      "GRIDGO must keep at least one Super Admin. Promote another user to super_admin before changing this account's role.",
    );
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("production photo gate covers both packing paths and audited Operations correction", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === "ord_payout");
    order.state = "production";
    // An existing PDF proof is valid payout evidence but is not a progress photo.
    store.files.find((row) => row.fileId === "file_pof").detectedContentType = "application/pdf";
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    for (const state of ["supplier_self_qc", "ready_for_dispatch"]) {
      const refused = await request(instance.api, "/orders/ord_payout/transition", {
        method: "POST", subject: "clerk_supplier", body: { state, reason: "pretend override", productionProgress: { photos: ["fake"] } },
      });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error, "production_photo_required");
    }
    assert.equal((await loadStore(database)).orders.find((row) => row.id === "ord_payout").state, "production");
    const missingReason = await request(instance.api, "/orders/ord_payout/transition", {
      method: "POST", subject: "clerk_ops", body: { state: "ready_for_dispatch" },
    });
    assert.equal(missingReason.status, 400);
    assert.equal(missingReason.body.error, "production_override_reason_required");
    const corrected = await request(instance.api, "/orders/ord_payout/transition", {
      method: "POST", subject: "clerk_ops", body: { state: "ready_for_dispatch", reasonCode: "evidence_verified_offline", reason: "Verified finished legacy job at the counter" },
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    const saved = await loadStore(database);
    assert.ok(saved.auditLog.some((entry) => entry.action === "order.production_override" && entry.orderId === "ord_payout" && entry.reason === "Verified finished legacy job at the counter" && entry.detail.photoMissing === true));
    const client = await request(instance.api, "/orders/ord_payout", { subject: "clerk_client" });
    assert.equal(client.body.order.productionProgress.status, "waiting_for_photo");
    assert.doesNotMatch(JSON.stringify(client.body.order.timeline), /override|legacy|payout|milestone/);
    // Existing legacy image proofs count without rewriting the order or its payout plan.
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.orders.find((row) => row.id === "ord_payout").state = "production";
      store.files.find((row) => row.fileId === "file_pof").detectedContentType = "image/jpeg";
      await saveStore(database, store);
    });
    for (const state of ["supplier_self_qc", "ready_for_dispatch"]) {
      const passed = await request(instance.api, "/orders/ord_payout/transition", { method: "POST", subject: "clerk_supplier", body: { state } });
      assert.equal(passed.status, 200, JSON.stringify(passed.body));
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("progress photos attach privately and every client order response signs a safe gallery", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === "ord_payout");
    order.state = "production";
    order.timeline = [
      { at: AT, state: "production", note: "In production" },
      { at: AT, state: "production", note: "Proof of Fulfilment attached for production_started", milestoneCode: "production_started" },
      { at: AT, state: "production", note: "production_started supplier payout milestone released", milestoneCode: "production_started" },
    ];
    store.files.push({ ...structuredClone(store.files.find((row) => row.fileId === "file_pof")), fileId: "file_progress", objectKey: "production_photo/photo.jpg", purpose: "production_photo", references: [] });
    await saveStore(database, store);
  });
  const storage = await startMockObjectStorage({ size: 100 });
  const instance = await startApi({ MINIO_ENDPOINT: storage.url, MINIO_PUBLIC_URL: storage.url });
  try {
    const wrongOwner = await request(instance.api, "/files/file_progress/attach", { method: "POST", subject: "clerk_client", body: { orderId: "ord_payout" } });
    assert.equal(wrongOwner.status, 403);
    const attached = await request(instance.api, "/files/file_progress/attach", { method: "POST", subject: "clerk_supplier", body: { orderId: "ord_payout" } });
    assert.equal(attached.status, 200, JSON.stringify(attached.body));
    assert.ok(attached.body.order.productionProgress.photos.some((photo) => photo.fileId === "file_progress"));
    for (const pathname of ["/orders", "/orders/ord_payout"]) {
      const response = await request(instance.api, pathname, { subject: "clerk_client" });
      assert.equal(response.status, 200);
      const order = response.body.order || response.body.orders.find((row) => row.id === "ord_payout");
      assert.doesNotMatch(JSON.stringify(order.timeline), /payout|milestone|production_started|fulfilment/i);
      assert.equal(order.payoutMilestones, undefined);
      assert.equal(order.productionProgress.status, "photos_available");
      assert.equal(order.productionProgress.photos.length, 2);
      for (const photo of order.productionProgress.photos) {
        assert.match(photo.downloadUrl, /X-Amz-Signature=/);
        assert.ok(Date.parse(photo.downloadUrlExpiresAt) > Date.now());
        assert.deepEqual(Object.keys(photo).sort(), ["at", "contentType", "downloadUrl", "downloadUrlExpiresAt", "fileId"]);
      }
    }
    const metadata = await request(instance.api, "/files/file_pof", { subject: "clerk_client" });
    assert.equal(metadata.status, 200);
    assert.doesNotMatch(JSON.stringify(metadata.body), /milestone|printing|fulfilment/i);
    assert.equal((await request(instance.api, "/files/file_progress/download-url", { subject: "clerk_client" })).status, 200);
    for (const pathname of ["/orders/ord_payout", "/files/file_progress", "/files/file_progress/download-url"]) {
      assert.equal((await request(instance.api, pathname, { subject: "clerk_promote" })).status, 403);
    }
    // The unrelated rider's offer projection must not sign private artwork-equivalent photos.
    const ready = await request(instance.api, "/orders/ord_payout/transition", { method: "POST", subject: "clerk_supplier", body: { state: "ready_for_dispatch" } });
    assert.equal(ready.status, 200);
    const offers = await request(instance.api, "/dispatch/offers", { subject: "clerk_rider" });
    assert.equal(offers.body.offers.find((row) => row.id === "ord_payout").productionProgress, undefined);
    assert.equal((await request(instance.api, "/files/file_progress/download-url", { subject: "clerk_rider" })).status, 403);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await new Promise((resolve) => storage.server.close(resolve));
    await database.close();
  }
});

test('production penalties: Super Admin settings, private ledger, atomic warnings and net payouts', { skip: !DATABASE_URL }, async (t) => {
  const { assessProductionLapses } = await import('../src/production-penalties.js');
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi({ GRIDGO_LIFECYCLE_INTERVAL_MS: '3600000' });
  t.after(async () => { instance.child.kill('SIGTERM'); await database.close(); });
  const settings = await request(instance.api, '/settings', { subject: 'clerk_super' });
  const policy = settings.body.settings.productionPenalty;
  assert.deepEqual(policy, { deductionsEnabled: false, minorBps: 500, moderateBps: 1500, severeBps: 3000 });
  const update = { expectedVersion: settings.body.version, reason: 'Test policy', productionPenalty: { ...policy, deductionsEnabled: true } };
  const denied = await request(instance.api, '/settings', { method: 'PATCH', subject: 'clerk_ops', body: update });
  assert.equal(denied.status, 403);
  const bad = await request(instance.api, '/settings', { method: 'PATCH', subject: 'clerk_super', body: { ...update, productionPenalty: null } });
  assert.equal(bad.status, 400);
  const enabled = await request(instance.api, '/settings', { method: 'PATCH', subject: 'clerk_super', body: update });
  assert.equal(enabled.status, 200);
  const stale = await request(instance.api, '/settings', { method: 'PATCH', subject: 'clerk_super', body: update });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'settings_version_conflict');
  let sequence = 0;
  const createId = (prefix) => `${prefix}_penalty_${++sequence}`;
  const warnAt = '2026-10-02T02:00:00.000Z';
  const deductAt = '2026-10-02T02:01:00.000Z';
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = structuredClone(store.orders.find((row) => row.id === 'ord_payout'));
    order.id = 'ord_penalty';
    store.orders.push(order);
    order.readyBy = '2026-10-01T00:00:00.000Z'; order.readyAt = warnAt;
    // Exercise the published plan's database invariant as well as net release math.
    order.payoutPlanVersion = 2;
    order.moneyModelVersion = 3;
    order.payoutMilestones = createPayoutMilestones(order, { version: 2 });
    for (const stage of order.payoutMilestones) { stage.pofFileIds = ['file_pof']; stage.status = 'pof_attached'; }
    order.payoutMilestones[0].status = 'released';
    await saveStore(database, store);
  });
  const sweep = (at) => database.transaction(async () => {
    const store = await loadStore(database);
    if (assessProductionLapses(store, { at, createId })) await saveStore(database, store);
  });
  await Promise.all([sweep(warnAt), sweep(warnAt)]);
  let store = await loadStore(database);
  assert.equal(store.productionLapses.length, 1);
  assert.equal(store.productionLapses[0].deductionMinor, 0);
  assert.equal(store.notifications.filter((row) => row.type === 'production_lapse_warning').length, 3);
  await assert.rejects(database.transaction(async () => {
    const pending = await loadStore(database);
    assessProductionLapses(pending, { at: deductAt, createId });
    await saveStore(database, pending);
    throw new Error('Abort the deduction transaction');
  }), /Abort the deduction transaction/);
  const rolledBack = await loadStore(database);
  assert.equal(rolledBack.productionLapses[0].deductionMinor, 0);
  assert.equal(rolledBack.notifications.filter((row) => row.type === 'production_lapse_deduction').length, 0);
  await Promise.all([sweep(deductAt), sweep(deductAt)]);
  store = await loadStore(database);
  assert.equal(store.productionLapses[0].deductionMinor, 18000);
  assert.equal(store.productionLapses[0].remainingBalanceMinor, 60000);
  assert.equal(store.notifications.filter((row) => row.type === 'production_lapse_deduction').length, 3);
  const own = await request(instance.api, '/me/production-lapses', { subject: 'clerk_supplier' });
  assert.equal(own.status, 200); assert.equal(own.body.lapses[0].deductionMinor, 18000);
  for (const subject of ['clerk_ops', 'clerk_super']) {
    const read = await request(instance.api, '/users/user_supplier/production-lapses', { subject });
    assert.equal(read.status, 200); assert.deepEqual(read.body, own.body);
  }
  for (const pathname of ['/me/production-lapses', '/users/user_supplier/production-lapses']) {
    assert.equal((await request(instance.api, pathname)).status, 401);
    assert.equal((await request(instance.api, pathname, { subject: 'clerk_client' })).status, 403);
  }
  assert.equal((await request(instance.api, '/users/user_supplier/production-lapses', { subject: 'clerk_supplier' })).status, 403);
  await assert.rejects(database.query("UPDATE payout_milestones SET production_deduction_minor=production_deduction_minor+1 WHERE order_id='ord_penalty' AND code='delivered'"), { code: '23514' });
  await assert.rejects(database.query("UPDATE production_lapses SET deduction_minor=1 WHERE order_id='ord_penalty'"), { code: '23514' });
  await assert.rejects(database.query("UPDATE payout_milestones SET amount_minor=1 WHERE order_id='ord_penalty' AND code='production_started'"), { code: '23514' });
  for (const code of ['delivered', 'issue_window']) {
    const released = await request(instance.api, `/orders/ord_penalty/milestones/${code}/release`, { method: 'POST', subject: 'clerk_ops', body: { reference: `penalty-${code}` } });
    assert.equal(released.status, 200, JSON.stringify(released.body));
  }
  store = await loadStore(database);
  assert.equal(store.orders.find((row) => row.id === 'ord_penalty').payoutMilestones.reduce((sum, stage) => sum + stage.amountMinor, 0), 82000);
});

test('production penalties: Operations confirms no communication with a reason; suppliers cannot attest it', { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi({ GRIDGO_LIFECYCLE_INTERVAL_MS: '3600000' });
  t.after(async () => { instance.child.kill('SIGTERM'); await database.close(); });
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === 'ord_payout');
    order.state = 'production';
    order.readyBy = new Date(Date.now() - 2 * 3600000).toISOString();
    // Attest beyond the new grace window in an explicitly open shop calendar.
    order.performanceClock = { version: 1, supplierId: order.supplierId, schedule: {
      utcOffsetMinutes: 480, closures: [], week: [0, 1, 2, 3, 4, 5, 6]
        .map(weekday => ({ weekday, opensMinute: 0, closesMinute: 1440 })),
    } };
    await saveStore(database, store);
  });
  const pathname = '/orders/ord_payout/production-no-communication';
  assert.equal((await request(instance.api, pathname, { method: 'POST', subject: 'clerk_supplier', body: { reason: 'No reply' } })).status, 403);
  assert.equal((await request(instance.api, pathname, { method: 'POST', subject: 'clerk_ops', body: {} })).status, 400);
  const result = await request(instance.api, pathname, { method: 'POST', subject: 'clerk_ops', body: { reason: 'No reply to the deadline check' } });
  assert.equal(result.status, 200);
  assert.equal(result.body.lapses[0].tier, 'severe');
  assert.equal(result.body.lapses[0].status, 'warning_only');
  assert.equal(result.body.lapses[0].reassignmentEligible, true);
  const repeated = await request(instance.api, pathname, { method: 'POST', subject: 'clerk_ops', body: { reason: 'No reply to the deadline check' } });
  assert.equal(repeated.status, 200);
  const store = await loadStore(database);
  assert.equal(store.auditLog.filter((row) => row.action === 'production_lapse.no_communication').length, 1);
  // The startup sweep may already have recorded a minor warning before the attestation.
  assert.equal(store.productionLapses[0].warnings.filter((warning) => warning.tier === 'severe').length, 1);
  assert.deepEqual(store.productionLapses[0].warnings, result.body.lapses[0].warnings);
  assert.equal(store.productionLapses[0].deductionMinor, 0);
});

test("Operations account changes refuse every privileged membership and allow client, shop and rider holds", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    // Privileged memberships must protect an identity even when its legacy role is client.
    store.userRoleMemberships.push({ userId: "user_promote", role: "ops_admin", createdAt: AT });
    store.userRoleMemberships.push({ userId: "user_client", role: "super_admin", createdAt: AT });
    await saveStore(database, store);
  });
  const instance = await startApi();
  t.after(async () => { instance.child.kill("SIGTERM"); await new Promise(resolve => instance.child.once("exit", resolve)); });
  const change = (id, status, subject = "clerk_ops") => request(instance.api, `/users/${id}/account`, {
    method: "PATCH", subject, body: { status, reason: "Account review" },
  });
  for (const target of ["user_super", "user_ops", "user_promote", "user_client"]) {
    const denied = await change(target, "suspended");
    assert.equal(denied.status, 403, `${target}: ${JSON.stringify(denied.body)}`);
    assert.equal(denied.body.error, "forbidden");
  }
  for (const target of ["user_promote", "user_client"]) {
    assert.equal((await change(target, "suspended", "clerk_super")).status, 200);
    const denied = await change(target, "active");
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "forbidden");
    assert.equal((await change(target, "active", "clerk_super")).status, 200);
  }
  // Remove the added membership to exercise the ordinary personal account path.
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.userRoleMemberships = store.userRoleMemberships.filter(row => !(row.userId === "user_client" && row.role === "super_admin"));
    await saveStore(database, store);
  });
  for (const target of ["user_client", "user_supplier", "user_rider"]) {
    assert.equal((await change(target, "suspended")).status, 200, target);
    assert.equal((await change(target, "active")).status, 200, target);
  }
  const store = await loadStore(database);
  assert.equal(store.users.find(row => row.id === "user_super").accountStatus, "active");
  assert.equal(store.auditLog.some(row => row.actorId === "user_ops" && ["user_super", "user_ops", "user_promote"].includes(row.entityId)), false);
});

test("Operations audit reads are limited to workspace actions or one file", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await clearAndFixture(database);
  const rows = [
    { id: "aud_override", action: "order.production_override", entityType: "order", entityId: "ord_payout", orderId: "ord_payout" },
    { id: "aud_early", action: "file.early_delete", entityType: "file", entityId: "file_pof" },
    { id: "aud_retention", action: "file.retention_delete", entityType: "file", entityId: "file_other" },
    { id: "aud_file", action: "file.attach", entityType: "file", entityId: "file_pof" },
    { id: "aud_private", action: "settings.operational_update", entityType: "settings", entityId: "platform" },
  ];
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.auditLog.push(...rows.map(row => ({ ...row, at: AT, actorId: "user_super", actorRole: "super_admin", reason: "Review record" })));
    await saveStore(database, store);
  });
  const instance = await startApi();
  t.after(async () => { instance.child.kill("SIGTERM"); await new Promise(resolve => instance.child.once("exit", resolve)); });
  for (const [query, expected] of [
    ["action=order.production_override&orderId=ord_payout", ["aud_override"]],
    ["action=file.early_delete", ["aud_early"]],
    ["action=file.retention_delete", ["aud_retention"]],
    ["entityType=file&entityId=file_pof", ["aud_early", "aud_file"]],
    ["entityType=file&entityId=file_pof&action=file.attach", ["aud_file"]],
  ]) {
    const result = await request(instance.api, `/audit?${query}`, { subject: "clerk_ops" });
    assert.equal(result.status, 200, query);
    assert.deepEqual(result.body.audit.map(row => row.id).sort(), expected.sort());
  }
  for (const query of ["", "?action=settings.operational_update", "?orderId=ord_payout", "?entityType=file", "?entityType=file&entityId=%20", "?entityId=file_pof", "?entityType=order&entityId=ord_payout", "?action=file.early_delete.extra"]) {
    const result = await request(instance.api, `/audit${query}`, { subject: "clerk_ops" });
    assert.equal(result.status, 403, query);
    assert.equal(result.body.error, "forbidden");
  }
  for (const subject of ["clerk_client", "clerk_supplier", "clerk_rider"]) {
    for (const query of ["action=file.early_delete", "entityType=file&entityId=file_pof"]) {
      assert.equal((await request(instance.api, `/audit?${query}`, { subject })).status, 403);
    }
  }
  assert.equal((await request(instance.api, "/audit?action=file.early_delete")).status, 401);
  const unrestricted = await request(instance.api, "/audit", { subject: "clerk_super" });
  assert.equal(unrestricted.status, 200);
  assert.deepEqual(unrestricted.body.audit.filter(row => rows.some(fixture => fixture.id === row.id)).map(row => row.id).sort(), rows.map(row => row.id).sort());
  const bookkeeping = unrestricted.body.audit.filter(row => row.action.startsWith('shop_money.'));
  assert.ok(bookkeeping.every(row=>row.actorRole==='system'));
  const lifecycle = unrestricted.body.audit.filter(row => !rows.some(fixture => fixture.id === row.id)&&!row.action.startsWith('shop_money.'));
  assert.equal(lifecycle.length, 1);
  assert.equal(lifecycle[0].action, 'order.transition');
  assert.equal(lifecycle[0].actorRole, 'system');
  assert.equal(lifecycle[0].entityId, 'ord_expired');
});

test("listing take-down survives PostgreSQL own-list reads and restore keeps it hidden with a shop notice", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.catalogItems.push({
      id: "item_takedown", supplierId: "user_supplier", supplierServiceId: "svc_banner",
      subcategoryCode: "tarpaulins_outdoor_banners", name: "Sample listing", description: "",
      basePriceMinor: 1000, pricingUnit: "per_unit", turnaroundMode: "inherit", fileFormatMode: "inherit",
      printerMaxWidthFeet: 10, active: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT,
    });
    await saveStore(database, store);
  });
  const instance = await startApi();
  t.after(async () => { instance.child.kill("SIGTERM"); await new Promise(resolve => instance.child.once("exit", resolve)); });
  const suspend = (reason, subject = "clerk_super") => request(instance.api, "/catalog-items/item_takedown/suspend", {
    method: "POST", subject, body: { reason },
  });
  for (const subject of ["clerk_ops", "clerk_client", "clerk_supplier", "clerk_rider"]) {
    assert.equal((await suspend("Review needed", subject)).status, 403);
  }
  const longReason = await suspend("x".repeat(2001));
  assert.equal(longReason.status, 400);
  assert.equal(longReason.body.error, "reason_too_long");
  const suspended = await suspend("  Correct the sample  ");
  assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
  for (const query of ["", "?q=sample", "?active=false"]) {
    const listed = await request(instance.api, `/me/catalog-items${query}`, { subject: "clerk_supplier" });
    assert.equal(listed.status, 200);
    const item = listed.body.items.find(row => row.id === "item_takedown");
    assert.equal(item.active, false);
    assert.equal(item.suspendReason, "Correct the sample");
    assert.equal(item.suspendedAt, suspended.body.item.suspendedAt);
  }
  const repeated = await suspend("Replace the original reason");
  assert.equal(repeated.status, 409);
  assert.equal(repeated.body.error, "listing_suspended");
  const beforeRestore = await loadStore(database);
  assert.equal(beforeRestore.catalogItems[0].suspendReason, "Correct the sample");
  assert.equal(beforeRestore.notifications.filter(row => row.type === "listing_suspended").length, 1);
  assert.equal(beforeRestore.auditLog.filter(row => row.action === "catalog_item.suspend").length, 1);
  const restored = await request(instance.api, "/catalog-items/item_takedown/restore", { method: "POST", subject: "clerk_super" });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.item.active, false);
  const listed = await request(instance.api, "/me/catalog-items", { subject: "clerk_supplier" });
  assert.equal(listed.body.items[0].active, false);
  assert.equal(listed.body.items[0].suspendReason, null);
  assert.equal(listed.body.items[0].suspendedAt, null);
  const inbox = await request(instance.api, "/notifications", { subject: "clerk_supplier" });
  const notice = inbox.body.notifications.find(row => row.type === "listing_restored");
  assert.equal(notice.catalogItemId, "item_takedown");
  assert.match(notice.body, /still hidden/);
});

test("claim holds block both packing paths until Operations clears every claim", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders.find((row) => row.id === "ord_payout").state = "production";
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const claims = [];
    for (const hold of [true, false]) {
      const raised = await request(instance.api, "/claims", {
        method: "POST", subject: "clerk_ops", body: { orderId: "ord_payout", reason: "Review required", hold },
      });
      assert.equal(raised.status, 201, JSON.stringify(raised.body));
      claims.push(raised.body.claim.id);
    }
    async function assertBlocked() {
      const before = await loadStore(database);
      for (const subject of ["clerk_supplier", "clerk_ops", "clerk_super"]) {
        for (const state of ["supplier_self_qc", "ready_for_dispatch"]) {
          const result = await request(instance.api, "/orders/ord_payout/transition", {
            method: "POST", subject, body: { state, reason: "Correction requested" },
          });
          assert.equal(result.status, 409, JSON.stringify(result.body));
          assert.equal(result.body.error, "claim_hold_active");
          assert.match(result.body.message, /Operations must clear the claim/);
        }
      }
      const after = await loadStore(database);
      assert.equal(after.orders.find((row) => row.id === "ord_payout").state, "production");
      const refused = after.auditLog.filter(entry => !before.auditLog.some(old => old.id === entry.id));
      assert.equal(refused.length, 6);
      assert.ok(refused.every(entry => entry.action === 'order.transition_refused' && entry.detail.code === 'claim_hold_active'));
      assert.deepEqual(after.notifications.filter(entry => entry.type !== 'order_job_details_missing'),
        before.notifications.filter(entry => entry.type !== 'order_job_details_missing'));
    }
    await assertBlocked();
    const supplierRelease = await request(instance.api, `/claims/${claims[0]}/release`, {
      method: "POST", subject: "clerk_supplier", body: { reason: "Clear claim" },
    });
    assert.equal(supplierRelease.status, 403);
    for (let index = 0; index < claims.length; index += 1) {
      const cleared = await request(instance.api, `/claims/${claims[index]}/release`, {
        method: "POST", subject: "clerk_ops", body: { reason: "Review completed" },
      });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      if (index === 0) await assertBlocked();
    }
    for (const state of ["supplier_self_qc", "ready_for_dispatch"]) {
      const packed = await request(instance.api, "/orders/ord_payout/transition", {
        method: "POST", subject: "clerk_supplier", body: { state },
      });
      assert.equal(packed.status, 200, JSON.stringify(packed.body));
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("upload validation reports type and size errors even when storage is unavailable", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi({ MINIO_ENDPOINT: "http://127.0.0.1:1" });
  try {
    const before = await loadStore(database);
    const cases = [
      { purpose: "fulfilment_proof", subject: "clerk_supplier", filename: "proof.txt", type: "text/plain", bytes: Buffer.from("unsupported"), status: 415, error: "invalid_file_type", reason: "content_type_not_allowed" },
      { purpose: "fulfilment_proof", subject: "clerk_supplier", filename: "proof.jpg", type: "image/jpeg", bytes: Buffer.from("%PDF-1.7\n"), status: 415, error: "invalid_file_type", reason: "file_type_mismatch" },
      { purpose: "production_photo", subject: "clerk_supplier", filename: "proof.pdf", type: "application/pdf", bytes: Buffer.from("%PDF-1.7\n"), status: 415, error: "invalid_file_type", reason: "purpose_media_type_not_allowed" },
      { purpose: "payout_receipt", subject: "clerk_ops", filename: "receipt.jpg", type: "image/jpeg", bytes: Buffer.alloc(15 * 1024 * 1024 + 1, 0xff), status: 413, error: "file_too_large", maxMiB: 15 },
    ];
    for (const item of cases) {
      const form = new FormData();
      form.set("purpose", item.purpose);
      form.set("file", new Blob([item.bytes], { type: item.type }), item.filename);
      const response = await fetch(`${instance.api}/files`, {
        method: "POST", headers: { Authorization: `Bearer ${token(item.subject)}` }, body: form,
      });
      const body = await response.json();
      assert.equal(response.status, item.status, JSON.stringify(body));
      assert.equal(body.error, item.error);
      assert.equal(body.purpose, item.purpose);
      assert.ok(body.message);
      if (item.reason) {
        assert.equal(body.reason, item.reason);
        assert.ok(body.allowedContentTypes.length);
      }
      if (item.maxMiB) {
        assert.equal(body.maxMiB, item.maxMiB);
        assert.equal(body.maxBytes, item.maxMiB * 1024 * 1024);
      }
    }
    assert.equal((await loadStore(database)).files.length, before.files.length);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("paper-invoice promise commits one client inbox notice and notifies changed dates", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders.find((row) => row.id === "ord_payout").physicalInvoiceRequest = {
      contactPerson: "Office contact", officeAddress: "Office address", operatingHours: "Weekdays", requestedAt: AT,
    };
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const path = "/orders/ord_payout/physical-invoice";
    const first = "2026-10-06T02:00:00.000Z";
    const notices = (store) => store.notifications.filter((row) => row.type === "physical_invoice_promised");
    const forbidden = await request(instance.api, path, {
      method: "PATCH", subject: "clerk_supplier", body: { promisedDeliveryAt: first },
    });
    assert.equal(forbidden.status, 403);
    const invalid = await request(instance.api, path, {
      method: "PATCH", subject: "clerk_ops", body: { promisedDeliveryAt: "2026-10-10T02:00:00.000Z" },
    });
    assert.equal(invalid.status, 400);
    assert.equal(notices(await loadStore(database)).length, 0);
    for (const [subject, promisedDeliveryAt, expected] of [
      ["clerk_ops", first, 1], ["clerk_ops", first, 1], ["clerk_super", "2026-10-07T03:00:00.000Z", 2],
    ]) {
      const result = await request(instance.api, path, { method: "PATCH", subject, body: { promisedDeliveryAt } });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const saved = await loadStore(database);
      assert.equal(saved.orders.find((row) => row.id === "ord_payout").physicalInvoiceRequest.promisedDeliveryAt, promisedDeliveryAt);
      const rows = notices(saved);
      assert.equal(rows.length, expected);
      assert.ok(rows.every((row) => row.userId === "user_client" && row.appRole === "client" && row.orderId === "ord_payout"));
      assert.match(rows.at(-1).body, /GRIDGO will deliver your paper invoice/);
      assert.ok(saved.auditLog.some((row) => row.action === "order.physical_invoice_promised" && row.detail.promisedDeliveryAt === promisedDeliveryAt));
    }
    const inbox = await request(instance.api, "/notifications", { subject: "clerk_client" });
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.notifications.filter((row) => row.type === "physical_invoice_promised").length, 2);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
    await database.close();
  }
});

test('organization verification, handover, notices and code attempts persist through HTTP and restart', { skip: !DATABASE_URL }, async () => {
  const { requestOrganizationCode } = await import('../src/organization-email.js');
  const { sweepOfficerConfirmations } = await import('../src/organization-routes.js');
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const storage = await startMockObjectStorage({ size: 10 });
  let instance;
  const codes = {};
  const applications = {};
  try {
    await database.transaction(async () => {
      const store = await loadStore(database);
      for (const userId of ['user_client', 'user_promote']) {
        const user = store.users.find((row) => row.id === userId);
        const checklist = businessApplication(store, userId);
        const documents = { government_id: checklist.documents.government_id };
        for (const kind of ['student_id', 'enrollment_document']) {
          const source = store.files.find((row) => row.fileId === documents.government_id);
          const file = { ...source, fileId: `organization_${userId}_${kind}`, objectKey: `test/${userId}/${kind}.pdf` };
          store.files.push(file);
          documents[kind] = file.fileId;
        }
        applications[userId] = { accountType: 'organization', businessName: 'Test organization', businessNature: 'Education',
          school: 'Test school', organizationEmail: user.email, documents,
          officer: { ...checklist.signatory, fullName: 'Officer One', studentIdExpiresOn: '2099-12-31' } };
        await requestOrganizationCode({ store, user, body: { email: user.email }, at: new Date().toISOString(),
          secret: 'test-only-placeholder', mailer: { configured: true, sendCode: async (_email, code) => { codes[userId] = code; } } });
      }
      await saveStore(database, store);
    });
    const extraEnv = { MINIO_ENDPOINT: storage.url, MINIO_BUCKET: 'gridgo-organization-test', EMAIL_USER: '', EMAIL_PASSWORD: '' };
    instance = await startApi(extraEnv);
    const forbidden = await request(instance.api, '/me/organization/email-code/verify', { method: 'POST', body: { code: codes.user_client } });
    assert.equal(forbidden.status, 401);
    const wrong = await request(instance.api, '/me/organization/email-code/verify', { method: 'POST', subject: 'clerk_client', body: { code: 'wrong' } });
    assert.equal(wrong.status, 400);
    assert.equal((await loadStore(database)).organizationEmailChallenges.find((row) => row.userId === 'user_client').attempts, 1);
    for (const [userId, subject] of [['user_client', 'clerk_client'], ['user_promote', 'clerk_promote']]) {
      const verified = await request(instance.api, '/me/organization/email-code/verify', { method: 'POST', subject, body: { code: codes[userId] } });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
    }
    const applied = await request(instance.api, '/me/business-application', { method: 'POST', subject: 'clerk_client',
      headers: { 'Idempotency-Key': 'organization-initial' }, body: applications.user_client });
    assert.equal(applied.status, 201, JSON.stringify(applied.body));
    const duplicate = await request(instance.api, '/me/business-application', { method: 'POST', subject: 'clerk_promote',
      headers: { 'Idempotency-Key': 'organization-duplicate' }, body: applications.user_promote });
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.error, 'organization_already_exists');
    const caseId = applied.body.approvalCase.id;
    const detail = await request(instance.api, `/approval-cases/${caseId}`, { subject: 'clerk_super' });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.application.documents, applications.user_client.documents);
    assert.equal(JSON.stringify(detail.body).includes('codeHash'), false);
    const fileId = applications.user_client.documents.government_id;
    for (const suffix of ['', '/download-url']) {
      assert.equal((await request(instance.api, `/files/${fileId}${suffix}`, { subject: 'clerk_client' })).status, 403);
      assert.equal((await request(instance.api, `/files/${fileId}${suffix}`, { subject: 'clerk_supplier' })).status, 403);
      assert.equal((await request(instance.api, `/files/${fileId}${suffix}`, { subject: 'clerk_ops' })).status, 200);
      assert.equal((await request(instance.api, `/files/${fileId}${suffix}`, { subject: 'clerk_super' })).status, 200);
    }
    const approved = await request(instance.api, `/approval-cases/${caseId}/approve`, { method: 'POST', subject: 'clerk_super',
      body: { expectedVersion: 1, requestId: 'organization-approve-one' } });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const oldOfficer = approved.body.organization.currentOfficer;
    let handover;
    await database.transaction(async () => {
      const store = await loadStore(database);
      const user = store.users.find((row) => row.id === 'user_client');
      store.organizationEmailChallenges = store.organizationEmailChallenges.filter((row) => row.userId !== user.id);
      await requestOrganizationCode({ store, user, body: { email: user.email }, at: new Date().toISOString(), secret: 'test-only-placeholder',
        mailer: { configured: true, sendCode: async (_email, code) => { codes[user.id] = code; } } });
      handover = { officer: { ...applications.user_client.officer, fullName: 'Officer Two' }, documents: {}, expectedVersion: 2 };
      for (const [kind, originalId] of Object.entries(applications.user_client.documents)) {
        const original = store.files.find((row) => row.fileId === originalId);
        const file = { ...original, fileId: `${originalId}_new`, objectKey: `${original.objectKey}_new`, references: [] };
        delete file.clientApplicationApprovedAt;
        store.files.push(file);
        handover.documents[kind] = file.fileId;
      }
      await saveStore(database, store);
    });
    assert.equal((await request(instance.api, '/me/organization/email-code/verify', { method: 'POST', subject: 'clerk_client', body: { code: codes.user_client } })).status, 200);
    const submitted = await request(instance.api, '/me/organization/officer/handover', { method: 'POST', subject: 'clerk_client',
      body: handover, headers: { 'Idempotency-Key': 'organization-handover' } });
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    assert.equal(submitted.body.organization.currentOfficer.id, oldOfficer.id);
    const auth = await request(instance.api, '/auth/me/client', { subject: 'clerk_client' });
    assert.equal(auth.body.capabilities.placeBusinessOrders, true);
    const secondApproval = await request(instance.api, `/approval-cases/${caseId}/approve`, { method: 'POST', subject: 'clerk_super',
      body: { expectedVersion: 3, requestId: 'organization-approve-two' } });
    assert.equal(secondApproval.status, 200, JSON.stringify(secondApproval.body));
    assert.equal(secondApproval.body.organization.officerHistory.length, 2);
    assert.equal(secondApproval.body.organization.officerHistory[0].endedAt, secondApproval.body.organization.currentOfficer.startedAt);
    const notice = await request(instance.api, '/ops/organizations/user_client/notice', { method: 'POST', subject: 'clerk_ops',
      headers: { 'Idempotency-Key': 'organization-notice' }, body: { title: 'Test notice', body: 'Check your ordering schedule.' } });
    assert.equal(notice.status, 201, JSON.stringify(notice.body));
    await database.transaction(async () => {
      const store = await loadStore(database);
      const account = store.organizationAccounts[0];
      assert.equal(sweepOfficerConfirmations(store, { at: account.nextConfirmationAt, createId: (prefix) => `${prefix}_${crypto.randomUUID()}` }), 1);
      await saveStore(database, store);
    });
    instance.child.kill('SIGTERM');
    await new Promise((resolve) => instance.child.once('exit', resolve));
    instance = await startApi(extraEnv);
    const account = await request(instance.api, '/ops/organizations/user_client', { subject: 'clerk_ops' });
    assert.equal(account.body.organization.officerHistory.length, 2);
    assert.equal(account.body.organization.currentOfficer.fullName, 'Officer Two');
    const inbox = await request(instance.api, '/notifications', { subject: 'clerk_client' });
    assert.ok(inbox.body.notifications.some((row) => row.id === notice.body.notificationId));
    assert.ok(inbox.body.notifications.some((row) => row.type === 'organization_officer_confirmation' && row.actions.includes('change_officer')));
    const confirmed = await request(instance.api, '/me/organization/officer/confirm', { method: 'POST', subject: 'clerk_client', body: { officerId: account.body.organization.currentOfficer.id } });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.organization.confirmationRequestedAt, null);
  } finally {
    if (instance?.child.exitCode == null) {
      instance.child.kill('SIGTERM');
      await new Promise((resolve) => instance.child.once('exit', resolve));
    }
    await new Promise((resolve) => storage.server.close(resolve));
    await database.close();
  }
});

test("release announcements authenticate machine tokens and hide unconfigured routes", { skip: !DATABASE_URL }, async () => {
  const instance = await startApi({ RELEASE_ANNOUNCE_TOKEN: "", FIRSTMATE_TRACKER_TOKEN: "" });
  try {
    for (const route of ["/release-announcements", "/firstmate/release-announcements"]) {
      const result = await request(instance.api, route, { method: "POST", body: { app: "client", version: "1.0.123" } });
      assert.equal(result.status, 404);
    }
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise(resolve => instance.child.once("exit", resolve));
  }
});

test("release announcements are atomic, audience-scoped and idempotent across both machine routes", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const fcm = await startMockFcm();
  const instance = await startApi({ ...fcm.env, RELEASE_ANNOUNCE_TOKEN: "release-test-secret", FIRSTMATE_TRACKER_TOKEN: "firstmate-test-secret", GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS: "0" });
  const post = (body, token = "release-test-secret", route = "/release-announcements") => request(instance.api, route, {
    method: "POST", body, headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  try {
    for (const token of [null, "wrong", "firstmate-test-secret"]) {
      assert.equal((await post({ app: "client", version: "1.0.123" }, token)).status, 401);
    }
    assert.equal((await post({ app: "client", version: "1.0.123" }, "release-test-secret", "/firstmate/release-announcements")).status, 401);
    for (const body of [null, {}, { app: "ops", version: "1.0.123" }, { app: "client", version: "v1.0.123" }, { app: "client", version: "1.0.123\n" }, { app: "client", version: "1.0.123\r" }, { app: "client", version: 123 }]) {
      assert.equal((await post(body)).status, 400);
    }
    await database.query("DELETE FROM release_announcements; DELETE FROM release_store_tracks");
    await database.transaction(async () => {
      const store = await loadStore(database);
      // One identity with two memberships and two apps must get only this app's push.
      store.userRoleMemberships.push({ userId: "user_client", role: "rider", createdAt: AT });
      for (const [deviceId, userId, appRole] of [
        ["dev_client_release", "user_client", "client"], ["dev_dual_release", "user_client", "rider"],
        ["dev_supplier_release", "user_supplier", "supplier"], ["dev_rider_release", "user_rider", "rider"],
        ["dev_anon_client_release", null, "client"], ["dev_anon_supplier_release", null, "supplier"],
        ["dev_anon_rider_release", null, "rider"], ["dev_anon_unknown_release", null, null],
      ]) store.deviceTokens.push({ id: deviceId, userId, appRole, token: deviceId + ":" + "x".repeat(120), platform: "android", createdAt: AT, updatedAt: AT });
      await saveStore(database, store);
    });
    for (const app of ["client", "supplier", "rider"]) {
      const body = { app, version: "1.0.123" };
      const results = await Promise.all([post(body), post(body, "firstmate-test-secret", "/firstmate/release-announcements")]);
      assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
      assert.deepEqual(results[0].body.announcement, results[1].body.announcement);
      const announcement = results[0].body.announcement;
      assert.equal(announcement.audience, `${app}s`);
      assert.equal(announcement.unclaimedDevices, 1);
      const store = await loadStore(database);
      const notifications = store.notifications.filter(n => n.announcementId === announcement.id);
      const expectedUsers = app === "client" ? ["user_client", "user_promote"] : app === "rider" ? ["user_client", "user_rider"] : ["user_supplier"];
      assert.deepEqual(notifications.map(n => n.userId).sort(), expectedUsers);
      assert.ok(notifications.every(n => n.type === "announcement" && n.appRole === app));
      assert.equal(store.auditLog.filter(a => a.entityId === announcement.id).length, 1);
      const again = await post(body);
      assert.equal(again.status, 200);
      assert.deepEqual(again.body.announcement, announcement);
    }
    const releaseSends = () => fcm.sends.filter(s => s.body.message.notification.title.endsWith("1.0.123 is ready"));
    for (let attempt = 0; attempt < 200 && releaseSends().length < 7; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(releaseSends().length, 7, instance.output());
    assert.ok(releaseSends().every(s => !s.body.message.token.includes("unknown")));
    for (const send of releaseSends()) {
      assert.equal(send.body.message.data.type, "announcement");
      assert.match(send.body.message.notification.title, /^GRIDGO (Client|Supplier|Rider) 1\.0\.123 is ready$/);
      assert.equal(send.body.message.notification.body, "Update now for the latest fixes and features.");
      if (send.body.message.token.includes("anon")) assert.deepEqual(send.body.message.data, { type: "announcement", releaseChannel: "apk", storeTarget: "apk_download" });
      else assert.deepEqual([send.body.message.data.releaseChannel, send.body.message.data.storeTarget], ["apk", "apk_download"]);
    }
    assert.equal((await database.query("SELECT count(*) AS count FROM release_announcements")).rows[0].count, 3);
    // Inbox retention cannot erase the durable idempotency history.
    await database.query("DELETE FROM notifications WHERE type = 'announcement'");
    const replay = await post({ app: "client", version: "1.0.123" });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.announcement.notifiedUsers, 2);
    assert.equal((await database.query("SELECT count(*) AS count FROM notifications WHERE type = 'announcement'")).rows[0].count, 0);
    const nextVersion = await post({ app: "client", version: "1.0.124" });
    assert.equal(nextVersion.status, 201);
    assert.notEqual(nextVersion.body.announcement.id, replay.body.announcement.id);

  } finally {
    instance.child.kill("SIGTERM");
    await new Promise(resolve => instance.child.once("exit", resolve));
    await fcm.close();
    await database.close();
  }
});

test("device registration records the install channel and old bodies still register as unreported", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const instance = await startApi();
  const deviceToken = (name) => `${name}:${"x".repeat(120)}`;
  const register = (body, subject = "clerk_client") => request(instance.api, "/devices", { method: "POST", subject, body });
  try {
    const legacy = await register({ token: deviceToken("legacy"), platform: "android", appRole: "client" });
    assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
    assert.equal(legacy.body.device.installChannel, null);
    const play = await register({ token: deviceToken("store"), platform: "android", appRole: "client", installChannel: "play" });
    assert.equal(play.status, 201);
    assert.equal(play.body.device.installChannel, "play");
    // Re-registration replaces the reported channel, including back to unreported.
    assert.equal((await register({ token: deviceToken("store"), platform: "android", appRole: "client", installChannel: "apk" })).body.device.installChannel, "apk");
    assert.equal((await register({ token: deviceToken("store"), platform: "android", appRole: "client" })).body.device.installChannel, null);
    const ios = await register({ token: deviceToken("phone"), platform: "ios", appRole: "client", installChannel: "ios" });
    assert.equal(ios.body.device.installChannel, "ios");
    for (const installChannel of ["sideload", "", "PLAY", 1]) {
      const refused = await register({ token: deviceToken("store"), platform: "android", installChannel });
      assert.equal(refused.status, 400);
      assert.deepEqual(refused.body, { error: "invalid_install_channel", allowed: ["apk", "play", "ios"] });
    }
    const anonymous = (body) => request(instance.api, "/devices", { method: "POST", body });
    assert.deepEqual((await anonymous({ token: deviceToken("anon-old"), platform: "android" })).body, { ok: true });
    assert.deepEqual((await anonymous({ token: deviceToken("anon-play"), platform: "android", installChannel: "play" })).body, { ok: true });
    assert.equal((await anonymous({ token: deviceToken("anon-bad"), platform: "android", installChannel: "web" })).status, 400);
    const listed = await request(instance.api, "/devices", { subject: "clerk_client" });
    assert.deepEqual(listed.body.devices.map((device) => device.installChannel).sort(), ["ios", null, null].sort());
    const store = await loadStore(database);
    const byName = (name) => store.deviceTokens.find((device) => device.token === deviceToken(name));
    assert.equal(byName("anon-old").installChannel, null);
    assert.equal(byName("anon-play").installChannel, "play");
    assert.equal(byName("anon-bad"), undefined);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise(resolve => instance.child.once("exit", resolve));
    await database.close();
  }
});

test("release announcements reach only their install channel, with store copy and per-channel dedupe", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const fcm = await startMockFcm();
  const instance = await startApi({ ...fcm.env, RELEASE_ANNOUNCE_TOKEN: "release-test-secret", GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS: "0" });
  const post = (body) => request(instance.api, "/release-announcements", {
    method: "POST", body, headers: { Authorization: "Bearer release-test-secret" },
  });
  try {
    for (const channel of ["web", "", null, "APK"]) {
      assert.equal((await post({ app: "client", version: "2.0.0", channel })).status, 400);
    }
    await database.query("DELETE FROM release_announcements; DELETE FROM release_store_tracks");
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.users.push(
        { id: "user_play", clerkUserId: "clerk_play", email: "play@gridgo.test", name: "Play", role: "client", accountType: "individual", createdAt: AT },
        { id: "user_ios", clerkUserId: "clerk_ios", email: "ios@gridgo.test", name: "iPhone", role: "client", accountType: "individual", createdAt: AT },
        { id: "user_apk", clerkUserId: "clerk_apk", email: "apk@gridgo.test", name: "APK", role: "client", accountType: "individual", createdAt: AT },
      );
      for (const userId of ["user_play", "user_ios", "user_apk"]) store.userRoleMemberships.push({ userId, role: "client", createdAt: AT });
      // user_client runs an old build that reports nothing; user_promote has no device at all.
      for (const [deviceId, userId, installChannel, platform] of [
        ["dev_unreported", "user_client", undefined, "android"], ["dev_apk", "user_apk", "apk", "android"],
        ["dev_play", "user_play", "play", "android"], ["dev_ios", "user_ios", "ios", "ios"],
        ["dev_anon_unreported", null, undefined, "android"], ["dev_anon_play", null, "play", "android"],
        ["dev_anon_ios", null, "ios", "ios"], ["dev_anon_rider_play", null, "play", "android"],
      ]) store.deviceTokens.push({ id: deviceId, userId, appRole: deviceId.includes("rider") ? "rider" : "client",
        ...(installChannel ? { installChannel } : {}), token: deviceId + ":" + "x".repeat(120), platform, createdAt: AT, updatedAt: AT });
      await saveStore(database, store);
    });
    const sendsFor = (version) => fcm.sends.filter((s) => s.body.message.notification.title.includes(` ${version} `));
    const settle = async (version, count) => {
      for (let attempt = 0; attempt < 200 && sendsFor(version).length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
      await new Promise((resolve) => setTimeout(resolve, 150));
      return sendsFor(version);
    };
    const expected = {
      apk: { devices: ["dev_anon_unreported", "dev_apk", "dev_unreported"], users: ["user_apk", "user_client", "user_promote"],
        title: "GRIDGO Client 2.0.0 is ready", body: "Update now for the latest fixes and features.", storeTarget: "apk_download" },
      // Without a track, a store notice is the testing notice the tooling sent before tracks.
      play: { devices: ["dev_anon_play", "dev_play"], users: ["user_play"], track: "alpha",
        title: "GRIDGO Client 2.0.0 is ready for Play testers", body: "Update from the Play Store to try the latest fixes and features.", storeTarget: "play_store" },
      ios: { devices: ["dev_anon_ios", "dev_ios"], users: ["user_ios"], track: "testflight",
        title: "GRIDGO Client 2.0.0 is in TestFlight", body: "Update in TestFlight for the latest fixes and features.", storeTarget: "testflight" },
    };
    let seen = 0;
    for (const channel of ["apk", "play", "ios"]) {
      // No channel is the existing APK workflow body.
      const created = await post(channel === "apk" ? { app: "client", version: "2.0.0" } : { app: "client", version: "2.0.0", channel });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const want = expected[channel];
      assert.equal(created.body.announcement.releaseChannel, channel);
      assert.equal(created.body.announcement.storeTarget, want.storeTarget);
      assert.equal(created.body.announcement.title, want.title);
      const sends = (await settle("2.0.0", seen + want.devices.length)).slice(seen);
      seen += sends.length;
      assert.deepEqual(sends.map((s) => s.body.message.token.split(":")[0]).sort(), want.devices, `${channel}: ${instance.output()}`);
      for (const send of sends) {
        assert.equal(send.body.message.notification.title, want.title);
        assert.equal(send.body.message.notification.body, want.body);
        assert.equal(send.body.message.data.releaseChannel, channel);
        assert.equal(send.body.message.data.storeTarget, want.storeTarget);
        const track = want.track ? { releaseTrack: want.track } : {};
        if (send.body.message.token.includes("anon")) assert.deepEqual(send.body.message.data, { type: "announcement", releaseChannel: channel, ...track, storeTarget: want.storeTarget });
        else assert.equal(send.body.message.data.releaseTrack, want.track);
      }
      const store = await loadStore(database);
      const rows = store.notifications.filter((n) => n.announcementId === created.body.announcement.id);
      assert.deepEqual(rows.map((n) => n.userId).sort(), want.users);
      assert.equal(created.body.announcement.unclaimedDevices, 1);
      const again = await post({ app: "client", version: "2.0.0", channel });
      assert.equal(again.status, 200);
      assert.deepEqual(again.body.announcement, created.body.announcement);
    }
    assert.equal((await settle("2.0.0", seen + 1)).length, seen, "a repeated (app, version, channel) never sends twice");
    assert.deepEqual((await database.query("SELECT channel FROM release_announcements ORDER BY channel")).rows.map((r) => r.channel), ["apk", "ios", "play"]);
    const inbox = await request(instance.api, "/notifications", { subject: "clerk_play" });
    const notice = inbox.body.notifications.find((n) => n.type === "announcement");
    assert.equal(notice.releaseChannel, "play");
    assert.equal(notice.storeTarget, "play_store");
    assert.equal(notice.releaseTrack, "alpha");
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise(resolve => instance.child.once("exit", resolve));
    await fcm.close();
    await database.close();
  }
});

test("release tracks: production installs never hear testing notices, and each track decides per device", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  const fcm = await startMockFcm();
  const instance = await startApi({ ...fcm.env, RELEASE_ANNOUNCE_TOKEN: "release-test-secret", FIRSTMATE_TRACKER_TOKEN: "firstmate-test-secret", GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS: "0" });
  const post = (body, route = "/release-announcements", token = "release-test-secret") => request(instance.api, route, {
    method: "POST", body, headers: { Authorization: `Bearer ${token}` },
  });
  const deviceToken = (name) => `${name}:${"x".repeat(120)}`;
  await database.query("DELETE FROM release_announcements; DELETE FROM release_store_tracks");
  try {
    // Registration: the installed build is optional, strict and replaced on every registration.
    const register = (body) => request(instance.api, "/devices", { method: "POST", subject: "clerk_rider", body });
    const first = await register({ token: deviceToken("dev_reg"), platform: "android", appRole: "rider", installChannel: "play", buildNumber: "118" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.device.buildNumber, 118);
    assert.equal((await register({ token: deviceToken("dev_reg"), platform: "android", appRole: "rider", installChannel: "play", buildNumber: 119 })).body.device.buildNumber, 119);
    assert.equal((await register({ token: deviceToken("dev_reg"), platform: "android", appRole: "rider", installChannel: "play" })).body.device.buildNumber, null);
    for (const buildNumber of [0, "012", 1.5, "1 ", true, 1_000_000_000]) {
      const refused = await register({ token: deviceToken("dev_reg"), platform: "android", appRole: "rider", installChannel: "play", buildNumber });
      assert.deepEqual([refused.status, refused.body], [400, { error: "invalid_build_number" }], JSON.stringify(buildNumber));
      assert.equal((await request(instance.api, "/devices", { method: "POST", body: { token: deviceToken("anon_reg"), platform: "android", buildNumber } })).status, 400);
    }
    assert.deepEqual((await request(instance.api, "/devices", { method: "POST", body: { token: deviceToken("anon_reg"), platform: "android", installChannel: "play", buildNumber: 7 } })).body, { ok: true });
    assert.equal((await loadStore(database)).deviceTokens.find((device) => device.token === deviceToken("anon_reg")).buildNumber, 7);
    await database.query("DELETE FROM device_tokens WHERE token = ANY($1::text[])", [[deviceToken("dev_reg"), deviceToken("anon_reg")]]);

    // Requests: an APK notice keeps its exact body; a store notice's track, build and snapshot are strict.
    for (const body of [
      { app: "rider", version: "1.0.121", track: "alpha" }, { app: "rider", version: "1.0.121", channel: "apk", buildNumber: 121 },
      { app: "rider", version: "1.0.121", channel: "apk", storeTracks: [] }, { app: "rider", version: "1.0.121", channel: "play", track: "app_store" },
      { app: "rider", version: "1.0.121", channel: "ios", track: "production" }, { app: "rider", version: "1.0.121", channel: "play", buildNumber: "121" },
      { app: "rider", version: "1.0.121", channel: "play", buildNumber: 121, storeTracks: [{ track: "alpha", carriedBuild: 121, availableBuild: 120 }] },
      { app: "rider", version: "1.0.121", channel: "play", storeTracks: { alpha: 121 } },
    ]) assert.equal((await post(body)).status, 400, JSON.stringify(body));
    assert.equal((await database.query("SELECT count(*)::int AS count FROM release_store_tracks")).rows[0].count, 0);

    await database.query("DELETE FROM release_announcements; DELETE FROM release_store_tracks");
    await database.transaction(async () => {
      const store = await loadStore(database);
      const riders = [["user_tester", "Tester"], ["user_prod", "Production"], ["user_oldbuild", "Old build"], ["user_both", "Two phones"], ["user_tf", "TestFlight"], ["user_appstore", "App Store"]];
      for (const [id, name] of riders) {
        store.users.push({ id, clerkUserId: `clerk_${id}`, email: `${id}@gridgo.test`, name, role: "rider", verificationStatus: "approved", createdAt: AT });
        store.userRoleMemberships.push({ userId: id, role: "rider", createdAt: AT });
      }
      for (const [deviceId, userId, installChannel, buildNumber, platform] of [
        ["dev_tester", "user_tester", "play", 120, "android"], ["dev_prod", "user_prod", "play", 110, "android"],
        ["dev_oldbuild", "user_oldbuild", "play", null, "android"], ["dev_both_prod", "user_both", "play", 110, "android"],
        ["dev_both_tester", "user_both", "play", 120, "android"], ["dev_apk", "user_rider", "apk", 120, "android"],
        ["dev_tf", "user_tf", "ios", 42, "ios"], ["dev_appstore", "user_appstore", "ios", 40, "ios"],
        ["dev_anon_tester", null, "play", 120, "android"], ["dev_anon_prod", null, "play", 110, "android"],
      ]) store.deviceTokens.push({ id: deviceId, userId, appRole: "rider", installChannel, ...(buildNumber ? { buildNumber } : {}),
        token: deviceId + ":" + "x".repeat(120), platform, createdAt: AT, updatedAt: AT });
      await saveStore(database, store);
    });
    const sendsFor = (version) => fcm.sends.filter((s) => s.body.message.notification.title.includes(` ${version} `));
    const settle = async (version, count) => {
      for (let attempt = 0; attempt < 200 && sendsFor(version).length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
      await new Promise((resolve) => setTimeout(resolve, 150));
      return sendsFor(version);
    };
    let seen = {};
    const expectNotice = async (body, { devices, users, title, track, storeTarget }, route) => {
      const created = await post(body, route, route ? "firstmate-test-secret" : undefined);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.announcement.title, title);
      assert.equal(created.body.announcement.releaseTrack, track);
      assert.equal(created.body.announcement.storeTarget, storeTarget);
      const sends = (await settle(body.version, (seen[body.version] || 0) + devices.length)).slice(seen[body.version] || 0);
      seen[body.version] = (seen[body.version] || 0) + sends.length;
      assert.deepEqual(sends.map((send) => send.body.message.token.split(":")[0]).sort(), devices.sort(), `${body.version} ${track}: ${instance.output()}`);
      for (const send of sends) {
        assert.equal(send.body.message.data.releaseTrack, track);
        assert.equal(send.body.message.data.storeTarget, storeTarget);
      }
      const rows = (await loadStore(database)).notifications.filter((n) => n.announcementId === created.body.announcement.id);
      assert.deepEqual(rows.map((n) => n.userId).sort(), users.sort());
      assert.equal((await post(body, route, route ? "firstmate-test-secret" : undefined)).status, 200);
      return created.body.announcement;
    };
    const play = (track, buildNumber, production, alpha) => ({ channel: "play", track, buildNumber,
      storeTracks: [{ track: "production", carriedBuild: production[0], availableBuild: production[1] }, { track: "alpha", carriedBuild: alpha[0], availableBuild: alpha[1] }] });

    // Production 115 (sent by firstmate): every Play install below it, testers and unreported builds included.
    await expectNotice({ app: "rider", version: "1.0.115", ...play("production", 115, [115, 115], [120, 120]) }, {
      devices: ["dev_prod", "dev_oldbuild", "dev_both_prod", "dev_anon_prod"], users: ["user_prod", "user_oldbuild", "user_both"],
      title: "GRIDGO Rider 1.0.115 is on the Play Store", track: "production", storeTarget: "play_store",
    }, "/firstmate/release-announcements");
    // Production was then promoted to 118 in the store and nothing recorded it.
    // A testing notice must now say where production is, or it is refused: a
    // stale record would count the production phone on 118 as a tester.
    await database.query("UPDATE device_tokens SET data = data || '{\"buildNumber\":118}' WHERE id = 'dev_prod'");
    for (const body of [{ channel: "play" }, { channel: "play", track: "alpha", buildNumber: 121 },
      { channel: "play", track: "alpha", buildNumber: 121, storeTracks: [{ track: "alpha", carriedBuild: 121, availableBuild: 121 }] }]) {
      const refused = await post({ app: "rider", version: "1.0.121", ...body }, "/firstmate/release-announcements", "firstmate-test-secret");
      assert.deepEqual([refused.status, refused.body], [400, { error: "invalid_release_announcement" }], JSON.stringify(body));
    }
    assert.equal((await database.query("SELECT count(*)::int AS count FROM release_announcements WHERE version='1.0.121'")).rows[0].count, 0);
    // Closed testing 121 with the store's state: only installs whose build production never carried. A
    // two-phone account gets one inbox row, pushed only to the tester phone.
    await expectNotice({ app: "rider", version: "1.0.121", ...play("alpha", 121, [118, 118], [121, 121]) }, {
      devices: ["dev_tester", "dev_both_tester", "dev_anon_tester"], users: ["user_tester", "user_both"],
      title: "GRIDGO Rider 1.0.121 is ready for Play testers", track: "alpha", storeTarget: "play_store",
    });
    await expectNotice({ app: "rider", version: "1.0.122", ...play("alpha", 122, [118, 118], [122, 122]) }, {
      devices: ["dev_tester", "dev_both_tester", "dev_anon_tester"], users: ["user_tester", "user_both"],
      title: "GRIDGO Rider 1.0.122 is ready for Play testers", track: "alpha", storeTarget: "play_store",
    });
    // While production rolls 121 out to part of its audience, any build up to
    // 121 may be a production install: only a newer testing build hears 124.
    await database.query("UPDATE device_tokens SET data = data || '{\"buildNumber\":122}' WHERE id = 'dev_tester'");
    await expectNotice({ app: "rider", version: "1.0.124", ...play("alpha", 124, [121, 115], [124, 124]) }, {
      devices: ["dev_tester"], users: ["user_tester"],
      title: "GRIDGO Rider 1.0.124 is ready for Play testers", track: "alpha", storeTarget: "play_store",
    });
    // A stale snapshot never lowers what a track has carried or made available.
    assert.equal((await post({ app: "rider", version: "1.0.124", ...play("alpha", 124, [110, 110], [124, 124]) })).status, 200);
    assert.deepEqual((await database.query("SELECT track, carried_build, available_build FROM release_store_tracks WHERE app='rider' AND channel='play' ORDER BY track")).rows,
      [{ track: "alpha", carried_build: 124, available_build: 124 }, { track: "production", carried_build: 121, available_build: 118 }]);

    // iOS: the App Store reaches every iPhone below it; TestFlight only builds the App Store never carried.
    await expectNotice({ app: "rider", version: "1.0.41", channel: "ios", track: "app_store", buildNumber: 41,
      storeTracks: [{ track: "app_store", carriedBuild: 41, availableBuild: 41 }, { track: "testflight", carriedBuild: 42, availableBuild: 42 }] }, {
      devices: ["dev_appstore"], users: ["user_appstore"], title: "GRIDGO Rider 1.0.41 is on the App Store", track: "app_store", storeTarget: "app_store",
    });
    assert.equal((await post({ app: "rider", version: "1.0.43", channel: "ios", track: "testflight", buildNumber: 43 })).status, 400, "the App Store is recorded: a TestFlight notice must name it");
    await expectNotice({ app: "rider", version: "1.0.43", channel: "ios", track: "testflight", buildNumber: 43,
      storeTracks: [{ track: "app_store", carriedBuild: 41, availableBuild: 41 }] }, {
      devices: ["dev_tf"], users: ["user_tf"], title: "GRIDGO Rider 1.0.43 is in TestFlight", track: "testflight", storeTarget: "testflight",
    });
    // Each (version, channel, track) is its own notice: the same build reaching production later is sent again.
    await expectNotice({ app: "rider", version: "1.0.121", ...play("production", 121, [121, 121], [124, 124]) }, {
      devices: ["dev_prod", "dev_oldbuild", "dev_both_prod", "dev_both_tester", "dev_anon_prod", "dev_anon_tester"], users: ["user_prod", "user_oldbuild", "user_both"],
      title: "GRIDGO Rider 1.0.121 is on the Play Store", track: "production", storeTarget: "play_store",
    });
    assert.ok(!fcm.sends.some((send) => send.body.message.token.startsWith("dev_apk")), "an APK install never hears a store notice");
    const inbox = await request(instance.api, "/notifications", { subject: "clerk_user_both" });
    const production = inbox.body.notifications.find((n) => n.title === "GRIDGO Rider 1.0.121 is on the Play Store");
    assert.deepEqual([production.releaseChannel, production.releaseTrack, production.storeTarget, production.releaseBuild], ["play", "production", "play_store", 121]);
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise(resolve => instance.child.once("exit", resolve));
    await fcm.close();
    await database.close();
  }
});

test('packing photo gates dispatch, notifies the client once, and stays private from the rider', { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({DATABASE_URL});
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders.find(row => row.id === 'ord_payout').state = 'production';
    store.files.find(row => row.fileId === 'file_packing').references = [];
    await saveStore(database,store);
  });
  const storage = await startMockObjectStorage({size:100});
  const instance = await startApi({MINIO_ENDPOINT:storage.url,MINIO_PUBLIC_URL:storage.url});
  try {
    for (const from of ['production','supplier_self_qc']) {
      if (from === 'supplier_self_qc') assert.equal((await request(instance.api,'/orders/ord_payout/transition',{method:'POST',subject:'clerk_supplier',body:{state:from}})).status,200);
      const denied = await request(instance.api,'/orders/ord_payout/transition',{method:'POST',subject:'clerk_supplier',body:{state:'ready_for_dispatch',packingProgress:{photos:['fake']}}});
      assert.equal(denied.status,409);
      assert.equal(denied.body.error,'packing_photo_required');
    }
    const before = (await loadStore(database)).orders.find(row=>row.id==='ord_payout');
    const attached = await request(instance.api,'/files/file_packing/attach',{method:'POST',subject:'clerk_supplier',body:{orderId:'ord_payout'}});
    assert.equal(attached.status,200,JSON.stringify(attached.body) + instance.output());
    assert.equal(attached.body.order.state,'supplier_self_qc');
    assert.deepEqual((await loadStore(database)).orders.find(row=>row.id==='ord_payout').payoutMilestones,before.payoutMilestones);
    assert.equal((await request(instance.api,'/files/file_packing/attach',{method:'POST',subject:'clerk_supplier',body:{orderId:'ord_payout'}})).status,409);
    const saved = await loadStore(database);
    assert.equal(saved.notifications.filter(n=>n.type==='order_packed' && n.userId==='user_client').length,1);
    assert.ok(saved.notifications.some(n=>n.type==='order_packing_photo_received' && n.appRole==='ops_admin'));
    for (const subject of ['clerk_client','clerk_ops']) {
      const result = await request(instance.api,'/orders/ord_payout',{subject});
      assert.match(result.body.order.packingProgress.photos[0].downloadUrl,/X-Amz-Signature=/);
      assert.equal((await request(instance.api,'/files/file_packing/download-url',{subject})).status,200);
    }
    assert.equal((await request(instance.api,'/files/file_packing/download-url',{subject:'clerk_rider'})).status,403);
    const ready = await request(instance.api,'/orders/ord_payout/transition',{method:'POST',subject:'clerk_supplier',body:{state:'ready_for_dispatch'}});
    assert.equal(ready.status,200,JSON.stringify(ready.body));
  } finally {
    instance.child.kill('SIGTERM');
    await new Promise(resolve=>instance.child.once('exit',resolve));
    await new Promise(resolve=>storage.server.close(resolve));
    await database.close();
  }
});


test("client rider tracking settings are live, private and versioned", { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find(row => row.id === "ord_payout");
    order.state = "out_for_delivery";
    order.riderId = "user_rider";
    order.pickupChecklist = { status: "passed", completedAt: new Date(Date.now() - 60000).toISOString() };
    delete store.settings.riderLocationRefreshIntervalSeconds;
    store.locationPings.push({ id: "ping_far", orderId: order.id, riderId: order.riderId, lat: 7.06, lng: 125.62, accuracy: 5, at: new Date().toISOString() });
    await saveStore(database, store);
  });
  const instance = await startApi();
  const location = subject => request(instance.api, "/dispatch/ord_payout/location", { subject });
  try {
    let current = await request(instance.api, "/settings", { subject: "clerk_super" });
    assert.equal(current.body.settings.riderLocationRefreshIntervalSeconds, 20);
    assert.equal((await location("clerk_client")).body.ping.id, "ping_far");
    assert.equal((await location("clerk_promote")).status, 403);
    assert.deepEqual((await location("clerk_supplier")).body, { ping: null, hidden: "picked_up" });
    for (const subject of ["clerk_ops", "clerk_super", "clerk_rider"]) {
      assert.equal((await location(subject)).body.ping.id, "ping_far");
    }
    for (const subject of ["clerk_ops", "clerk_super"]) {
      const map = await request(instance.api, "/ops/riders/locations", { subject });
      assert.equal(map.status, 200);
      assert.equal(map.body.riders[0].lat, 7.06);
    }
    const patch = (subject, value, version = current.body.version) => request(instance.api, "/settings", {
      method: "PATCH", subject, body: { expectedVersion: version, reason: "Update client tracking refresh", riderLocationRefreshIntervalSeconds: value },
    });
    for (const subject of ["clerk_ops", "clerk_client", "clerk_rider", "clerk_supplier"]) assert.equal((await patch(subject, 30)).status, 403);
    for (const value of [null, "20", 0, -1, 1.5]) {
      const invalid = await patch("clerk_super", value);
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error, "invalid_rider_tracking_setting");
    }
    const staleVersion = current.body.version;
    current = await patch("clerk_super", 30);
    assert.equal(current.status, 200);
    assert.equal((await location("clerk_client")).body.tracking.refreshIntervalSeconds, current.body.settings.riderLocationRefreshIntervalSeconds);
    assert.equal((await location("clerk_client")).body.ping.id, "ping_far");
    assert.equal((await patch("clerk_super", 20, staleVersion)).status, 409);
    current = await patch("clerk_super", 20);
    assert.equal(current.status, 200);
    assert.equal((await location("clerk_client")).body.tracking.refreshIntervalSeconds, current.body.settings.riderLocationRefreshIntervalSeconds);
    assert.equal((await location("clerk_client")).body.ping.id, "ping_far");
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.locationPings.push({ id: "ping_near", orderId: "ord_payout", riderId: "user_rider", lat: 7.079, lng: 125.62, accuracy: 5, at: new Date(Date.now() + 20).toISOString() });
      await saveStore(database, store);
    });
    assert.equal((await location("clerk_client")).body.ping.id, "ping_near");
    const persisted = await loadStore(database);
    assert.equal(persisted.settings.riderLocationRefreshIntervalSeconds, 20);
    assert.ok(persisted.auditLog.some(row => row.action === "settings.operational_update"));
  } finally {
    instance.child.kill("SIGTERM");
    await new Promise(resolve => instance.child.once("exit", resolve));
    await database.close();
  }
});

test('operating hours settings require Super Admin/version/reason, persist with audit, and tag review delays atomically', { skip: !DATABASE_URL }, async () => {
  const database = createDatabase({ DATABASE_URL });
  await clearAndFixture(database);
  // Keep this test independent of the machine's weekday and clock.
  const open = { timeZone: 'Asia/Manila', artworkReviewMinutes: 60, priorityDispatchCutoffMinute: 960,
    schedule: { utcOffsetMinutes: 480, week: Array.from({ length: 7 }, (_, weekday) => ({ weekday, opensMinute: 0, closesMinute: 1440 })), closures: [] } };
  const at = new Date().toISOString();
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.settings.operatingHours = open;
    const order = store.orders.find(row => row.id === 'ord_payout');
    order.state = 'needs_qa';
    order.operatingClock = { version: 1, settingsVersion: store.version, schedule: structuredClone(open.schedule) };
    order.fileCheck = { status: 'pending', requestedAt: at };
    order.promiseBy = '2099-01-01T00:00:00.000Z';
    await saveStore(database, store);
  });
  const instance = await startApi();
  try {
    const current = (await request(instance.api, '/settings', { subject: 'clerk_super' })).body;
    assert.equal(current.operatingStatus.isOpenNow, true);
    assert.equal(current.settings.operatingHours.sameDayPromiseAllowanceMinutes, 120);
    const today = new Date(Date.now() + 480 * 60000).toISOString().slice(0, 10);
    const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const closed = { ...open, sameDayReviewMinutes: 45, sameDayPromiseAllowanceMinutes: 180, priorityDispatchCutoffMinute: 900,
      schedule: { ...open.schedule, closures: [{ startDay: today, endDay: tomorrow }] } };
    const patch = (body, subject = 'clerk_super') => request(instance.api, '/settings', { method: 'PATCH', subject, body });
    const input = { expectedVersion: current.version, reason: 'Temporary office closure', operatingHours: closed };
    assert.equal((await patch(input, 'clerk_ops')).status, 403);
    assert.equal((await patch(input, 'clerk_client')).status, 403);
    for (const subject of ['clerk_supplier', 'clerk_rider']) assert.equal((await patch(input, subject)).status, 403);
    for (const margin of [-1, 601, 1.5, null, '120']) assert.equal((await patch({ ...input,
      operatingHours: { ...closed, sameDayPromiseAllowanceMinutes: margin } })).body.error, 'invalid_operating_hours');
    assert.equal((await patch({ ...input, reason: '' })).body.error, 'settings_reason_required');
    assert.equal((await patch({ ...input, operatingHours: null })).body.error, 'invalid_operating_hours');
    const updated = await patch(input);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.version, current.version + 1);
    assert.equal(updated.body.operatingStatus.isOpenNow, false);
    assert.equal((await patch(input)).body.error, 'settings_version_conflict');
    const store = await loadStoreEventually(database, store => store.version === current.version + 1);
    const order = store.orders.find(row => row.id === 'ord_payout');
    assert.equal(order.reviewDelayed.settingsVersion, store.version);
    assert.equal(order.promiseBy, '2099-01-01T00:00:00.000Z');
    assert.deepEqual(order.operatingClock.schedule, open.schedule);
    const audit = store.auditLog.find(row => row.action === 'settings.operational_update');
    assert.deepEqual(audit.detail.reviewDelayedOrderIds, ['ord_payout']);
    assert.deepEqual(audit.detail.current.operatingHours, closed);
    assert.deepEqual(audit.detail.previous.operatingHours, open);
    const view = await request(instance.api, '/orders/ord_payout', { subject: 'clerk_client' });
    assert.equal(view.body.order.review.reviewDelayed, true);
    assert.equal(view.body.order.review.label, 'Waiting for review');
    assert.equal(view.body.order.operatingClock, undefined);
    const blocked = await request(instance.api, '/orders/ord_payout/transition', {
      method: 'POST', subject: 'clerk_ops', body: { state: 'client_correction', note: 'Fix artwork' },
    });
    assert.equal(blocked.body.error, 'outside_operating_hours');
    await database.query("UPDATE orders SET state = 'ready_for_dispatch' WHERE id = 'ord_payout'");
    const dispatch = await request(instance.api, '/dispatch/ord_payout/accept', { method: 'POST', subject: 'clerk_rider', body: {} });
    assert.equal(dispatch.body.error, 'outside_operating_hours');
    const {sameDayReviewMinutes, sameDayPromiseAllowanceMinutes, ...oldEditorHours} = closed;
    const preserved = await patch({expectedVersion: current.version + 1, reason: 'Older editor saves hours', operatingHours: oldEditorHours});
    assert.equal(preserved.status, 200);
    assert.equal(preserved.body.settings.operatingHours.sameDayReviewMinutes, 45);
    assert.equal(preserved.body.settings.operatingHours.sameDayPromiseAllowanceMinutes, 180);
  } finally {
    instance.child.kill('SIGTERM');
    await new Promise(resolve => instance.child.once('exit', resolve));
    await database.close();
  }
});

test('an open bracket quote keeps its table and fee when accepted after settings change', { skip: !DATABASE_URL }, async t => {
  const database=createDatabase({DATABASE_URL});t.after(()=>database.close());
  await clearAndFixture(database);
  const brackets=[{upToMinor:200000,rateBps:4500},{upToMinor:2000000,rateBps:2500},{upToMinor:null,rateBps:1500}];
  await database.transaction(async()=>{const store=await loadStore(database);
    store.settings.serviceFeeSchedule={version:2,rounding:'half_up_once',brackets};await saveStore(database,store);});
  const instance=await startApi();
  t.after(async()=>{instance.child.kill('SIGTERM');await new Promise(resolve=>instance.child.once('exit',resolve));});
  const call=(path,subject,body)=>request(instance.api,path,{method:'POST',subject,body});
  const created=await call('/orders','clerk_client',{productId:'prod_tarpaulin',title:'Bracket quote',quantity:1,
    size:'2m x 3m',material:'13oz tarpaulin',finish:'hemmed',address:'Bajada',zone:'davao_central',submit:true});
  assert.equal(created.status,201,JSON.stringify(created.body));
  const path=`/orders/${created.body.order.id}/transition`;
  for(const state of ['needs_qa','approved_for_matching','supplier_assigned']) {
    const result=await call(path,'clerk_ops',{state,...(state==='supplier_assigned'?{supplierId:'user_supplier'}:{})});
    assert.equal(result.status,200,JSON.stringify(result.body));
  }
  const quoted=await call(path,'clerk_supplier',{state:'supplier_accepted',supplierSubtotalMinor:500000});
  assert.equal(quoted.status,200,JSON.stringify(quoted.body));
  await database.transaction(async()=>{const store=await loadStore(database);
    store.settings.serviceFeeSchedule.brackets=[{upToMinor:null,rateBps:1000}];await saveStore(database,store);});
  const accepted=await call(path,'clerk_client',{state:'awaiting_initial_payment',quoteVersion:1,fulfillmentMode:'delivery',paymentPlan:'delivery_online'});
  assert.equal(accepted.status,200,JSON.stringify(accepted.body));
  assert.equal(accepted.body.order.clientItemSubtotalMinor,665000);
  assert.equal(JSON.stringify(accepted.body).includes('serviceFeeWorking'),false);
  const order=(await loadStore(database)).orders.find(row=>row.id===created.body.order.id);
  assert.equal(order.grossServiceFeeMinor,165000);
  assert.deepEqual(order.serviceFeeSchedule.brackets,brackets);
  assert.equal(order.serviceFeeRateBps,null);
});

test('rider onboarding requires consent, supports Operations re-upload and keeps evidence private', {skip: !DATABASE_URL}, async t => {
  const database=createDatabase({DATABASE_URL}); t.after(()=>database.close()); await clearAndFixture(database);
  await database.transaction(async()=>{
    const s=await loadStore(database), c=s.approvalCases.find(c=>c.id==='case_rider');
    c.status='pending'; delete c.submittedAt; delete c.riderReview;
    s.users.find(u=>u.id==='user_rider').verificationStatus='pending';
    await saveStore(database,s);
  });
  const storage=await startMockObjectStorage({size:128}); t.after(()=>new Promise(r=>storage.server.close(r)));
  const instance=await startApi({MINIO_ENDPOINT:storage.url,MINIO_ACCESS_KEY:'test-access',MINIO_SECRET_KEY:'test-secret',MINIO_BUCKET:'test-bucket',MINIO_REGION:'us-east-1'});
  t.after(async()=>{instance.child.kill('SIGTERM');await new Promise(r=>instance.child.once('exit',r));});
  const submit=(consent,key,version=1)=>request(instance.api,'/me/approval-cases/rider/submit',{method:'POST',subject:'clerk_rider',headers:{'Idempotency-Key':key},body:{expectedVersion:version,...(consent?{consent}:{})}});
  const missing=await submit(null,'no-consent'); assert.equal(missing.status,400,JSON.stringify(missing.body)); assert.equal(missing.body.error,'consent_required');
  const sent=await submit({accepted:true,version:1},'first-consent'); assert.equal(sent.status,200,JSON.stringify(sent.body));
  const state=await request(instance.api,'/auth/me/rider',{subject:'clerk_rider'});
  assert.equal(state.body.riderVerification.status,'under_review'); assert.equal(state.body.capabilities.acceptAssignments,false);
  assert.equal((await request(instance.api,'/dispatch/ord_payout/accept',{method:'POST',subject:'clerk_rider',body:{}})).status,403);
  assert.ok(state.body.riderVerification.consent.acceptedAt); assert.ok(state.body.riderVerification.consent.wording);
  const queue=await request(instance.api,'/approval-cases?kind=rider',{subject:'clerk_ops'}); assert.equal(queue.status,200,JSON.stringify(queue.body));
  assert.ok(queue.body.approvalCases.every(c=>c.kind==='rider'));
  assert.equal((await request(instance.api,'/approval-cases',{subject:'clerk_ops'})).status,403);
  for(const subject of ['clerk_client','clerk_supplier']) {
    assert.equal((await request(instance.api,'/approval-cases/case_rider',{subject})).status,403);
    for(const fileId of ['file_rider_license_fixture','user_rider_drivers_license_back','user_rider_or_cr','user_rider_motorcycle_photo','user_rider_resume']) {
      assert.equal((await request(instance.api,`/files/${fileId}/download-url`,{subject})).status,403);
    }
  }
  const review={expectedVersion:1,requestId:'request-document-reupload',documents:[{kind:'or_cr',reason:'The registration number is unreadable.'}]};
  const returned=await request(instance.api,'/approval-cases/case_rider/needs-reupload',{method:'POST',subject:'clerk_ops',body:review});
  assert.equal(returned.status,200,JSON.stringify(returned.body)); assert.equal(returned.body.riderVerification.status,'needs_reupload');
  assert.equal(returned.body.riderDocuments.find(d=>d.kind==='or_cr').reuploadReason,review.documents[0].reason);
  assert.equal((await request(instance.api,'/approval-cases/case_rider/approve',{method:'POST',subject:'clerk_super',body:{expectedVersion:2,requestId:'approve-too-early'}})).status,409);
  const unchanged=returned.body.riderDocuments.filter(d=>d.kind!=='or_cr').map(d=>d.fileId).sort();
  // A ready uploaded replacement still goes through the production attachment route.
  await database.transaction(async()=>{
    const s=await loadStore(database); s.files.push({...s.files.find(f=>f.fileId==='user_rider_or_cr'),fileId:'replacement_registration',references:[],objectKey:'private/replacement'}); await saveStore(database,s);
  });
  const wrongSlot=await request(instance.api,'/files/replacement_registration/attach',{method:'POST',subject:'clerk_rider',body:{riderDocumentType:'resume'}});
  assert.equal(wrongSlot.status,409,JSON.stringify(wrongSlot.body));
  const replacement=await request(instance.api,'/files/replacement_registration/attach',{method:'POST',subject:'clerk_rider',body:{riderDocumentType:'or_cr'}});
  assert.equal(replacement.status,200,JSON.stringify(replacement.body)); assert.equal(replacement.body.approvalCase.version,3);
  const detail=await request(instance.api,'/approval-cases/case_rider',{subject:'clerk_ops'});
  assert.deepEqual(detail.body.riderDocuments.filter(d=>d.kind!=='or_cr').map(d=>d.fileId).sort(),unchanged);
  assert.equal(detail.body.riderDocuments.find(d=>d.kind==='or_cr').reuploadReason,null);
  const skippedResend=await request(instance.api,'/approval-cases/case_rider/approve',{method:'POST',subject:'clerk_ops',body:{expectedVersion:3,requestId:'cannot-skip-resend'}});
  assert.equal(skippedResend.status,409); assert.equal(skippedResend.body.error,'approval_state_conflict');
  const resent=await submit({accepted:true,version:1},'resubmit-consent',3); assert.equal(resent.status,200,JSON.stringify(resent.body));
  const approved=await request(instance.api,'/approval-cases/case_rider/approve',{method:'POST',subject:'clerk_ops',body:{expectedVersion:3,requestId:'approve-fixed-documents'}});
  assert.equal(approved.status,200,JSON.stringify(approved.body)); assert.equal(approved.body.riderVerification.status,'approved');
  assert.equal((await request(instance.api,'/auth/me/rider',{subject:'clerk_rider'})).body.capabilities.acceptAssignments,true);
  const persisted=await loadStore(database);
  assert.equal(persisted.riderDocuments.find(d=>d.fileId==='user_rider_or_cr').isCurrent,false);
  for(const status of ['under_review','needs_reupload','approved']) {
    for(const userId of ['user_rider','user_ops','user_super']) assert.ok(persisted.notifications.some(n=>n.userId===userId&&n.type===`rider_${status}`));
  }
});
