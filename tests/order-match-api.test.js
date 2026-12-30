import { previewPdf } from './helpers/preview-fixtures.mjs';
import { resetDatabase } from './fixtures/reset-database.js';
import { alwaysOpenOperatingHours } from "./helpers/operating-hours.mjs";
import { docx, zip } from './helpers/docx.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { freePort } from "./helpers/free-port.mjs";
import { afterStartup } from "./helpers/startup-work.mjs";
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { checklistDigest, createPayoutMilestones } from "../src/operational-model.js";
import { seedReferenceData } from "../src/seed.js";
import { listingSnapshot } from "../src/catalog-review-state.js";
import { appendAudit } from "../src/audit.js";

const DATABASE_URL = process.env.DATABASE_URL;
const ISSUER = "https://casual-crab-9.clerk.accounts.dev";
const AUTHORIZED_PARTY = "http://localhost:19006";
const AT = "2026-08-24T01:00:00.000Z";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" });

function token(subject) {
  const current = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "gridgo-test-key" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: ISSUER, sub: subject, sid: `sess_${subject}`, azp: AUTHORIZED_PARTY,
    iat: current - 5, nbf: current - 5, exp: current + 300,
  })).toString("base64url");
  const input = `${header}.${payload}`;
  return `${input}.${crypto.sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

async function startApi({ preload, extraEnv = {} } = {}) {
  const port = await freePort();
  const api = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [...(preload ? ["--import", preload] : []), "src/server.js"], {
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
      GRIDGO_BUILD_SHA: "order-match-api-test",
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
      if ((await fetch(`${api}/health`)).ok) return afterStartup({ api, child, output: () => output });
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill("SIGTERM");
  throw new Error(`API did not become healthy:\n${output}`);
}

async function request(api, pathname, { method = "GET", subject, body } = {}) {
  const response = await fetch(`${api}${pathname}`, {
    method,
    headers: {
      ...(subject ? { Authorization: `Bearer ${token(subject)}` } : {}),
      ...(body == null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

// Receipts retain the same commercial/artwork snapshot while each HTTP read
// refreshes private download credentials. Validate those credentials separately.
function assertSameInvoiceSnapshot(actual, expected) {
  const snapshot = (invoice) => {
    const copy = structuredClone(invoice);
    for (const section of [copy, ...(copy.groups || [])]) {
      for (const line of section.lines || []) {
        for (const attachment of line.artworkAttachments || []) {
          if (attachment.kind !== 'file') continue;
          assert.match(attachment.downloadUrl, /X-Amz-Signature=/);
          assert.ok(Date.parse(attachment.downloadUrlExpiresAt) > Date.now());
          delete attachment.downloadUrl;
          delete attachment.downloadUrlExpiresAt;
        }
      }
    }
    return copy;
  };
  assert.deepEqual(snapshot(actual), snapshot(expected));
}

async function requestEventually(api, pathname, options, predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await request(api, pathname, options);
    if (predicate(response)) return response;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${pathname}`);
}

async function fixture(database, { brackets = false } = {}) {
  await resetDatabase(database, `TRUNCATE
    administrator_bootstrap, device_tokens, escalations, location_pings, notifications, audit_log,
    issues, claims, credit_ledger, credit_accounts, file_references, order_invoices,
    client_cart_lines, client_carts, client_saved_addresses, client_match_preferences,
    payout_milestones, order_payments, order_line_item_options, order_line_items, order_jobs, orders,
    supplier_catalog_prep_steps, supplier_catalog_item_photos, supplier_shop_media, supplier_catalog_item_file_formats,
    supplier_catalog_options, supplier_catalog_option_groups, supplier_catalog_items,
    supplier_service_file_formats, supplier_service_price_tiers, supplier_services,
    listing_starter_options, listing_starter_groups, listing_starters, accepted_file_formats,
    supplier_payment_terms, supplier_profiles, rider_profiles, client_profiles,
    approval_case_events, approval_cases, user_role_memberships,
    zones, taxonomy_finishes, taxonomy_materials, taxonomy_subcategories,
    taxonomy_category_aliases, taxonomy_categories, catalog_products, users,
    platform_settings RESTART IDENTITY CASCADE`);
  await seedReferenceData(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    // Existing flow tests explicitly exercise retained flat-rate compatibility.
    if (!brackets) delete store.settings.serviceFeeSchedule;
    store.settings.operatingHours = alwaysOpenOperatingHours();
    store.settings.handoverOtpEnabled = true;
    store.settings.hubPickupEnabled = true;
    store.users.push(
      { id: "user_client", clerkUserId: "clerk_client", email: "client@gridgo.test", name: "Client", role: "client", accountType: "individual", createdAt: AT },
      { id: "supplier_a", clerkUserId: "clerk_supplier_a", email: "a@gridgo.test", name: "A", role: "supplier", verificationStatus: "approved", shop: { lat: 7.064, lng: 125.6085, label: "Shop A" }, createdAt: AT },
      { id: "supplier_b", clerkUserId: "clerk_supplier_b", email: "b@gridgo.test", name: "B", role: "supplier", verificationStatus: "approved", shop: { lat: 7.09, lng: 125.63, label: "Shop B" }, createdAt: AT },
    { id: "user_ops", clerkUserId: "clerk_ops", email: "ops@gridgo.test", name: "Ops", role: "ops_admin", createdAt: AT },
      { id: "user_rider", clerkUserId: "clerk_rider", email: "rider@gridgo.test", name: "Rider", role: "rider", verificationStatus: "approved", createdAt: AT },
    );
    store.userRoleMemberships.push(
      { userId: "user_client", role: "client", createdAt: AT },
      { userId: "supplier_a", role: "supplier", createdAt: AT },
      { userId: "supplier_b", role: "supplier", createdAt: AT },
    { userId: "user_ops", role: "ops_admin", createdAt: AT },
      { userId: "user_rider", role: "rider", createdAt: AT },
    );
    store.riderProfiles.push({ userId: "user_rider", vehicleType: "motorcycle", plateNumber: "ABC 1234", version: 1, updatedAt: AT });
    store.approvalCases.push({ id: "case_rider", userId: "user_rider", kind: "rider", status: "approved", version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
    for (const [index, supplierId] of ["supplier_a", "supplier_b"].entries()) {
      const shop = index === 0
        ? { lat: 7.064, lng: 125.6085, label: "Shop A" }
        : { lat: 7.09, lng: 125.63, label: "Shop B" };
      const serviceId = `service_${supplierId}`;
      const itemId = `item_${supplierId}`;
      const photoId = `photo_${supplierId}`;
      store.supplierProfiles.push({ userId: supplierId, shopName: `${supplierId} Shop`, contactName: supplierId, shop, pickupAvailable: true, version: 1, updatedAt: AT });
      store.approvalCases.push({ id: `case_${supplierId}`, userId: supplierId, kind: "supplier", status: "approved", version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
      store.supplierServices.push({ id: serviceId, supplierId, categoryCode: "marketing_collateral", state: "live", pricingBasis: "per_unit", referenceRateMinor: (index + 1) * 10_000, turnaroundHours: 12 + index * 12, standardTurnaroundHours: 12 + index * 12, version: 1, createdAt: AT, updatedAt: AT });
      store.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: "pdf" });
      store.catalogItems.push({ id: itemId, supplierId, supplierServiceId: serviceId, subcategoryCode: "flyers", name: `${supplierId} Flyers`, description: "Full-color flyers", basePriceMinor: (index + 1) * 10_000, pricingUnit: "per_unit", turnaroundMode: "inherit", fileFormatMode: "inherit", active: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
      store.files.push({ fileId: photoId, ownerId: supplierId, purpose: "catalog_item_photo", originalFilename: "flyers.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 10, state: "ready", objectKey: `${supplierId}/flyers.jpg`, createdAt: AT });
      store.catalogItemPhotos.push({ catalogItemId: itemId, fileId: photoId, sortOrder: 0, createdAt: AT });
    // A second listing at the same shop, so a basket can hold two lines without
    // spanning two shops. Its own photo file: a file attaches to exactly one
    // listing, so sharing one leaves the second without a sample and off the board.
    store.catalogItems.push({ id: `${itemId}_brochures`, supplierId, supplierServiceId: serviceId, subcategoryCode: "brochures", name: `${supplierId} Brochures`, description: "Tri-fold brochures", basePriceMinor: (index + 1) * 20_000, pricingUnit: "per_unit", turnaroundMode: "inherit", fileFormatMode: "inherit", active: true, sortOrder: 1, version: 1, createdAt: AT, updatedAt: AT });
    store.files.push({ fileId: `${photoId}_brochures`, ownerId: supplierId, purpose: "catalog_item_photo", originalFilename: "brochures.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 10, state: "ready", objectKey: `${supplierId}/brochures.jpg`, createdAt: AT });
    store.catalogItemPhotos.push({ catalogItemId: `${itemId}_brochures`, fileId: `${photoId}_brochures`, sortOrder: 0, createdAt: AT });
    }
    store.files.push(
      { fileId: "file_art", ownerId: "user_client", purpose: "artwork", artworkCheck: { status: "passed", checkedAt: AT }, originalFilename: "art.pdf", declaredContentType: "application/pdf", detectedContentType: "application/pdf", size: 10, state: "ready", objectKey: "client/art.pdf", references: [], createdAt: AT },
      { fileId: "file_mock", ownerId: "user_client", purpose: "mockup", originalFilename: "mock.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 10, state: "ready", objectKey: "client/mock.jpg", references: [], createdAt: AT },
      { fileId: "file_qr", ownerId: "user_client", purpose: "payment_proof", originalFilename: "qr.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 10, state: "ready", objectKey: "client/qr.jpg", references: [], createdAt: AT },
      { fileId: "file_qr_2", ownerId: "user_client", purpose: "payment_proof", originalFilename: "qr.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 10, state: "ready", objectKey: "client/qr2.jpg", references: [], createdAt: AT },
      { fileId: "file_drop", ownerId: "user_rider", purpose: "delivery_photo", originalFilename: "drop.jpg", declaredContentType: "image/jpeg", detectedContentType: "image/jpeg", size: 10, state: "ready", objectKey: "rider/drop.jpg", references: [], createdAt: AT },
      { fileId: "file_sign", ownerId: "user_rider", purpose: "handoff_signature", originalFilename: "pickup-signature.png", declaredContentType: "image/png", detectedContentType: "image/png", size: 10, state: "ready", objectKey: "rider/pickup-signature.png", references: [], createdAt: AT },
    );
    await saveStore(database, store);
  });
}

test('cart group listings are anonymous, signed, owner-scoped and selectable through group matching', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database, { brackets: true });
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: 'other_client', clerkUserId: 'clerk_other', email: 'other@gridgo.test', name: 'Other', role: 'client', accountType: 'individual', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'other_client', role: 'client', createdAt: AT });
    // Real uploads and listing IDs are opaque; do not encode the shop in test IDs or object keys.
    for (const [index, item] of store.catalogItems.entries()) {
      const photo = store.catalogItemPhotos.find(row => row.catalogItemId === item.id);
      const file = store.files.find(row => row.fileId === photo.fileId);
      item.id = `ci_${index}`;
      item.name = item.subcategoryCode === 'flyers' ? 'Flyers' : 'Brochures';
      photo.catalogItemId = item.id;
      photo.fileId = file.fileId = `sample_${index}`;
      file.objectKey = `catalog_item_photo/2026/10/sample_${index}.jpg`;
    }
    await saveStore(database, store);
  });
  const instance = await startApi({ extraEnv: { MINIO_ENDPOINT: 'http://127.0.0.1:1', MINIO_PUBLIC_URL: 'https://media.gridgo.test',
    MINIO_ACCESS_KEY: 'test-access', MINIO_SECRET_KEY: 'test-secret', MINIO_BUCKET: 'gridgo-uploads', MINIO_REGION: 'us-east-1' } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const deadline = new Date(Date.now() + 30 * 86400000).toISOString();
  const cart = (await call('/me/carts', { method: 'POST', body: { deadline, fulfillmentMode: 'pickup' } })).body.cart;
  const path = `/me/carts/${cart.id}`;
  const add = await call(`${path}/lines`, { method: 'POST', body: { catalogItemId: 'ci_0', quantity: 1, optionIds: [] } });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  const groupId = add.body.cart.groups[0].id;
  const readPath = `${path}/groups/${groupId}/listings`;
  const before = await loadStore(database);
  const result = await call(readPath);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.groupId, groupId);
  assert.equal(result.body.label, 'Shop A');
  assert.equal(result.body.deadline, deadline);
  assert.equal(result.body.emptyReason, null);
  assert.deepEqual(result.body.listings.map(row => row.id).sort(), ['ci_0', 'ci_1']);
  for (const listing of result.body.listings) {
    assert.ok(listing.clientFromPriceMinor > listing.fromPriceMinor);
    assert.ok(Date.parse(listing.readyBy) <= Date.parse(deadline));
    assert.match(listing.photos[0].downloadUrl, /X-Amz-Signature=/);
    assert.ok(Date.parse(listing.photos[0].downloadUrlExpiresAt) > Date.now());
  }
  const serialized = JSON.stringify(result.body);
  for (const secret of ['supplier_a', 'supplier_b', 'supplierId', 'supplierServiceId', 'shopName', 'contactName', '"shop"', '"lat"', '"lng"', 'objectKey', 'shopReadyBy']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  const after = await loadStore(database);
  assert.deepEqual(after.cartLines, before.cartLines);
  assert.deepEqual(after.carts, before.carts);
  assert.deepEqual(after.matchSelections, before.matchSelections, 'GET never issues persistent selection tokens');
  assert.equal((await call(readPath, { subject: undefined })).status, 401);
  for (const subject of ['clerk_supplier_a', 'clerk_ops', 'clerk_other']) assert.equal((await call(readPath, { subject })).status, 403);
  assert.equal((await call(`${path}/groups/missing/listings`)).body.error, 'cart_group_not_found');
  const another = (await call('/me/carts', { method: 'POST', body: {} })).body.cart;
  assert.equal((await call(`/me/carts/${another.id}/groups/${groupId}/listings`)).body.error, 'cart_group_not_found');
  const chosen = result.body.listings.find(row => row.subcategoryCode === 'brochures');
  const match = await call('/me/matches', { method: 'POST', body: { cartId: cart.id, groupId, subcategoryCode: chosen.subcategoryCode } });
  assert.equal(match.status, 200, JSON.stringify(match.body));
  const selected = match.body.listings.find(row => row.id === chosen.id);
  const added = await call(`${path}/lines`, { method: 'POST', body: { selectToken: selected.selectToken, matchRequestId: match.body.matchRequestId, quantity: 1, optionIds: [] } });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.cart.groups.length, 1);
  assert.equal(added.body.cart.groups[0].id, groupId);
  assert.equal(added.body.cart.groups[0].deadline, deadline);
  assert.equal(added.body.cart.groups[0].lineIds.length, 2);
});

test('cart group listings filter unavailable revisions and deadlines and return normal empty reasons', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  const instance = await startApi();
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const deadline = new Date(Date.now() + 14 * 86400000).toISOString();
  const cart = (await call('/me/carts', { method: 'POST', body: { deadline } })).body.cart;
  const added = await call(`/me/carts/${cart.id}/lines`, { method: 'POST', body: { catalogItemId: 'item_supplier_a', quantity: 1, optionIds: [] } });
  const groupId = added.body.cart.groups[0].id;
  const read = () => call(`/me/carts/${cart.id}/groups/${groupId}/listings`);
  await database.transaction(async () => {
    const store = await loadStore(database);
    appendAudit(store, { actor: { role: 'system' }, action: 'cart.fixture_ready', entityType: 'cart', entityId: cart.id },
      { at: AT, id: () => 'audit_cart_group_fixture' });
    await saveStore(database, store);
  });
  const baseline = await loadStore(database);
  const change = async edit => database.transaction(async () => {
    // Keep the writer's attached baseline and any append-only lifecycle evidence.
    // Reset only the fixture collections whose availability each case changes.
    const store = await loadStore(database);
    for (const key of ['catalogItems', 'files', 'supplierProfiles', 'users', 'supplierServices', 'approvalCases', 'carts']) {
      store[key] = structuredClone(baseline[key]);
    }
    edit(store, store.catalogItems.find(row => row.id === 'item_supplier_a_brochures'));
    await saveStore(database, store);
  });
  assert.equal((await read()).status, 200);
  for (const edit of [
    (_store, item) => { item.active = false; },
    (_store, item) => { item.reviewStatus = 'pending'; },
    (_store, item) => { item.suspendReason = 'Staff hold'; item.suspendedAt = AT; },
    (_store, item) => { item.turnaroundMode = 'override'; item.turnaroundHours = 400; },
    store => { Object.assign(store.files.find(row => row.fileId === 'photo_supplier_a_brochures'), { state: 'deleted', objectKey: null }); },
  ]) {
    await change(edit);
    const response = await read();
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.listings.map(row => row.id), ['item_supplier_a']);
  }
  await change((store, item) => {
    item.approvedSnapshot = listingSnapshot(store, item);
    item.basePriceMinor = 999999;
    item.reviewStatus = 'pending';
  });
  const revision = (await read()).body.listings.find(row => row.id === 'item_supplier_a_brochures');
  assert.equal(revision.fromPriceMinor, 20000, 'only approved pricing is visible');
  for (const edit of [
    store => { store.supplierProfiles.find(row => row.userId === 'supplier_a').isClosed = true; },
    store => { Object.assign(store.users.find(row => row.id === 'supplier_a'), {
      accountStatus: 'suspended', accountStatusReason: 'Test hold', accountStatusAt: AT, accountStatusBy: 'user_ops',
    }); },
    store => { store.supplierServices.find(row => row.supplierId === 'supplier_a').state = 'suspended'; },
    store => { store.approvalCases.find(row => row.userId === 'supplier_a').status = 'pending'; },
  ]) {
    await change(edit);
    const response = await read();
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.listings, []);
    assert.equal(response.body.emptyReason, 'no_orderable_listings');
  }
  await change(store => { store.carts.find(row => row.id === cart.id).deadline = new Date(Date.now() + 60000).toISOString(); });
  const tooLate = await read();
  assert.equal(tooLate.status, 200);
  assert.deepEqual(tooLate.body.listings, []);
  assert.equal(tooLate.body.emptyReason, 'deadline_not_met');
  assert.equal((await database.query("SELECT 1 FROM audit_log WHERE id='audit_cart_group_fixture'")).rowCount, 1);
});

/**
 * The supplier's signature, already on the order. Written straight into the
 * store the way the delivery photo is: what these tests exercise is the
 * checklist's refusal to move a package without it, not the pad.
 */
async function attachHandoffSignature(database, orderId, fileId = "file_sign") {
  await database.transaction(async () => {
    const store = await loadStore(database);
    const file = store.files.find((candidate) => candidate.fileId === fileId);
    file.references = [{ type: "order", id: orderId, field: "handoffSignatureFileIds", inspectionId: store.orders.find(row => row.id === orderId).pickupChecklist?.inspectionId }];
    await saveStore(database, store);
  });
  return { fileId, signerName: "Ana Reyes" };
}

async function matchingCounts(database, orderId) {
  const store = await loadStore(database);
  return store.orderLineItems.filter((line) => line.orderId === orderId)
    .map((line) => ({ lineItemId: line.id, countedQuantity: line.quantity }));
}

const ALL_SIX = ["quantity_match", "specification_match", "visible_defects", "packaging_integrity", "documentation", "supplier_sign_off"];

/*
 An order placed before the escrow split, as the migration left it: plan 1 and
 its four stages. The plan is part of the commitment and the database refuses
 to change it afterwards, so the fixture lifts that one guard for this write.
*/
async function asFourStageOrder(database, orderId) {
  await database.transaction(async () => {
    await database.query("ALTER TABLE orders DISABLE TRIGGER orders_committed_money_immutable_trigger");
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === orderId);
    order.payoutPlanVersion = 1;
    order.payoutMilestones = createPayoutMilestones(order, { version: 1 });
    await saveStore(database, store);
    // Run the deferred checks now: a table with pending trigger events cannot
    // be altered, and the four stages must pass them anyway.
    await database.query("SET CONSTRAINTS ALL IMMEDIATE");
    await database.query("ALTER TABLE orders ENABLE TRIGGER orders_committed_money_immutable_trigger");
  });
}

// A Proof of Fulfilment written straight into the record: what these tests
// exercise is the release policy, not the camera.
async function attachProofDirectly(database, orderId, code) {
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === orderId);
    const milestone = order.payoutMilestones.find((row) => row.code === code);
    store.files.push({ fileId: `file_pof_${code}`, ownerId: ["delivered", "retention"].includes(code) ? "user_rider" : order.supplierId,
      purpose: "fulfilment_proof", originalFilename: "progress.jpg", detectedContentType: "image/jpeg",
      declaredContentType: "image/jpeg", size: 100, state: "ready", objectKey: `proof/${code}.jpg`, createdAt: AT, readyAt: AT,
      references: [{ type: "order", id: orderId, field: "fulfilmentProofFileIds", milestoneCode: code }] });
    milestone.pofFileIds = [`file_pof_${code}`];
    milestone.status = "pof_attached";
    await saveStore(database, store);
  });
}

async function finishProductionAndReview(database, orderId, call) {
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === orderId);
    store.files.push({ fileId: `progress_${orderId}`, ownerId: order.supplierId,
      purpose: "production_photo", originalFilename: "progress.jpg", detectedContentType: "image/jpeg",
      declaredContentType: "image/jpeg", size: 100, state: "ready", objectKey: `progress/${orderId}.jpg`, createdAt: AT, readyAt: AT,
      references: [{ type: "order", id: orderId, field: "productionPhotoFileIds" }] });
    store.files.push({ ...structuredClone(store.files.at(-1)), fileId: `finished_${orderId}`, purpose: "finished_product_photo", objectKey: `finished/${orderId}.jpg`, references: [{ type: "order", id: orderId, field: "finishedProductPhotoFileIds" }] });
    await saveStore(database, store);
  });
  for (const [action, subject, body] of [["production-finished", "clerk_supplier_a", {}], ["production-review", "clerk_ops", { decision: "approved" }]]) {
    const result = await call(`/orders/${orderId}/${action}`, { method: "POST", subject, body });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
}

async function attachRiderPackingPhoto(database, orderId) {
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find(row => row.id === orderId);
    store.files.push({ fileId: `packing_${orderId}`, ownerId: order.riderId, purpose: "packing_photo",
      originalFilename: "packed.jpg", detectedContentType: "image/jpeg", declaredContentType: "image/jpeg",
      size: 100, state: "ready", objectKey: `packing/${orderId}.jpg`, createdAt: AT, readyAt: AT,
      references: [{ type: "order", id: orderId, field: "packingPhotoFileIds", inspectionId: order.pickupChecklist.inspectionId }] });
    await saveStore(database, store);
  });
}

async function completePickup(call, database, orderId) {
  const checks = ALL_SIX.map(code => ({ code, passed: true }));
  const inspected = await call(`/dispatch/${orderId}/pickup-checklist`, { method: "POST", subject: "clerk_rider", body: { checks, counts: await matchingCounts(database, orderId) } });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  assert.equal(inspected.body.order.state, "rider_assigned");
  await attachRiderPackingPhoto(database, orderId);
  const result = await call(`/dispatch/${orderId}/pickup-confirm`, { method: "POST", subject: "clerk_rider", body: { signature: await attachHandoffSignature(database, orderId) } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.order.state, "picked_up");
  return result;
}

// From a job reviewed and ready to the client's door: the rider takes it, runs
// the six checks, photographs the packed item, obtains the shop's signature,
// and records the drop-off photo.
async function dispatchAndDeliver({ call, database, orderId }) {
  const post = (path, subject, body = {}) => call(path, { method: "POST", subject, body });
  assert.equal((await post(`/dispatch/${orderId}/accept`, "clerk_rider")).status, 200);
  await completePickup(call, database, orderId);
  assert.equal((await post(`/orders/${orderId}/transition`, "clerk_rider", { state: "out_for_delivery" })).status, 200);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.files.find((file) => file.fileId === "file_drop").references = [{ type: "order", id: orderId, field: "deliveryPhotoFileIds" }];
    await saveStore(database, store);
  });
  const handover = (await call(`/orders/${orderId}/handover`, { subject: "clerk_client" })).body.handover;
  const delivered = await post(`/dispatch/${orderId}/delivery`, "clerk_rider", { evidenceType: "photo", evidenceFileId: "file_drop", otp: handover.otp });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(delivered.body.order.state, "issue_window_open");
  return delivered.body.order;
}

test("client order-match routes persist a single-shop QR checkout and invoice", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  const instance = await startApi();
  t.after(async () => {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
  });

  assert.equal((await request(instance.api, "/me/preferences")).status, 401);
  const preferences = await request(instance.api, "/me/preferences", {
    method: "PUT", subject: "clerk_client", body: { ranking: ["quality", "speed", "cost", "distance"] },
  });
  assert.equal(preferences.status, 200, JSON.stringify(preferences.body));

  const address = await request(instance.api, "/me/addresses", {
    method: "POST", subject: "clerk_client",
    body: { label: "Home", addressLine: "Bajada, Davao City", point: { lat: 7.0731, lng: 125.6128 }, isDefault: true },
  });
  assert.equal(address.status, 201, JSON.stringify(address.body));
  const match = await request(instance.api, "/me/matches", {
    method: "POST", subject: "clerk_client", body: { subcategoryCode: "flyers", addressId: address.body.address.id },
  });
  assert.equal(match.status, 200, JSON.stringify(match.body));

  const created = await request(instance.api, "/me/carts", {
    method: "POST", subject: "clerk_client",
    body: { fulfillmentMode: "delivery", defaultDropoff: { lat: 7.0731, lng: 125.6128, label: "Home" } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const cartId = created.body.cart.id;
  const first = await request(instance.api, `/me/carts/${cartId}/lines`, {
    method: "POST", subject: "clerk_client",
      body: { catalogItemId: "item_supplier_a", optionIds: [], quantity: 1, artworkFileId: "file_art" },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const lineId = first.body.cart.lines[0].id;
  const expectedFormats = match.body.listings.find((listing) => listing.id === "item_supplier_a").acceptedFormats;
  assert.ok(expectedFormats.length > 0);
  assert.deepEqual(first.body.cart.lines[0].listing.acceptedFormats, expectedFormats);
  const updated = await request(instance.api, `/me/carts/${cartId}/lines/${lineId}`, {
    method: "PATCH", subject: "clerk_client", body: { quantity: 1 },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.deepEqual(updated.body.cart.lines[0].listing.acceptedFormats, expectedFormats);
  const mockup = await request(instance.api, `/me/carts/${cartId}/lines/${lineId}/mockup`, {
    method: "PUT", subject: "clerk_client", body: { fileId: "file_mock" },
  });
  assert.equal(mockup.status, 200, JSON.stringify(mockup.body));
  const second = await request(instance.api, `/me/carts/${cartId}/lines`, {
    method: "POST", subject: "clerk_client",
    body: { catalogItemId: "item_supplier_a_brochures", optionIds: [], quantity: 1, artworkFileId: "file_art" },
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));

  const rejected = await request(instance.api, `/me/carts/${cartId}/checkout`, {
    method: "POST", subject: "clerk_client",
    body: { payment: { method: "cash", proofFileId: "file_qr", reference: "QR-123" } },
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error, "cash_disabled");
  const checkout = await request(instance.api, `/me/carts/${cartId}/checkout`, {
    method: "POST", subject: "clerk_client",
    body: { payment: { method: "qr_manual", proofFileId: "file_qr", reference: "QR-123" } },
  });
  assert.equal(checkout.status, 201, `${JSON.stringify(checkout.body)}\n${instance.output()}`);
  assert.equal(checkout.body.order.state, "initial_payment_review");
  assert.equal(checkout.body.order.totalMinor, 41_900);
  assert.equal(checkout.body.order.jobs.length, 1);
  assert.ok(checkout.body.order.readyBy, "the client is given a promised date");

  const invoice = await requestEventually(
    instance.api,
    `/orders/${checkout.body.order.id}/invoice`,
    { subject: "clerk_client" },
    (response) => response.status === 200,
  );
  assert.equal(invoice.status, 200, JSON.stringify(invoice.body));
  assert.equal(invoice.body.invoice.deliveryLines.length, 1);
  const persisted = await loadStore(database);
  const placed = persisted.orders.find((row) => row.id === checkout.body.order.id);
  assert.deepEqual(placed.distanceZone, { key: "nearby", label: "Nearby" });
  assert.equal(placed.state, "initial_payment_review");
  // The order names its shop and carries both dates through the database.
  assert.equal(placed.supplierId, "supplier_a");
  assert.ok(placed.readyBy && placed.promiseBy);
  assert.equal(placed.shopClockVersion, 1);
  assert.equal(placed.shopClock.supplierId, "supplier_a");
  assert.deepEqual(placed.shopClock.schedule, persisted.supplierProfiles.find(row => row.userId === "supplier_a").schedule
    || { utcOffsetMinutes: 480, week: [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 480, closesMinute: 1080 })), closures: [] });
  assert.equal(checkout.body.order.shopClock, undefined);
  assert.equal(persisted.orderJobs.filter((row) => row.orderId === checkout.body.order.id).length, 1);
  const inbox = persisted.notifications.map((row) => `${row.userId}:${row.type}`).sort();
  assert.deepEqual(inbox, [
    "user_client:order_receipt_ready",
    "user_client:order_submitted",
    "user_ops:ops_assignment_changed",
    "user_ops:ops_job_needs_qa",
    "user_ops:ops_order_progress",
    "user_ops:ops_payment_submitted",
    "user_ops:order_approval_recorded",
  ]);
  assert.equal(persisted.notifications.find(n=>n.type==="order_submitted").push,false);
});


/** Boots the API on a seeded database and returns a placed, paid-pending order. */
async function placedOrder(t, { catalogItemId = "item_supplier_a", fulfillmentMode = null, measurement = null, pageRange = null, downpaymentPercent = null, extraEnv = {} } = {}) {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  // New orders are paid in full up front; a test about the balance step asks
  // for the 75/25 split the business can still switch back to.
  if (downpaymentPercent) await database.transaction(async () => {
    const store = await loadStore(database);
    store.settings.downpaymentPercent = downpaymentPercent;
    await saveStore(database, store);
  });
  if (measurement) await database.transaction(async () => {
    const store = await loadStore(database);
    const item = store.catalogItems.find((row) => row.id === catalogItemId);
    item.pricingUnit = "per_area";
    item.measureUnit = "ft";
    await saveStore(database, store);
  });
  if (pageRange) await database.transaction(async () => {
    const store = await loadStore(database);
    const item = store.catalogItems.find(row => row.id === catalogItemId);
    item.pricingUnit = "per_page";
    item.basePriceMinor = 300;
    store.files.find(row => row.fileId === "file_art").detected = { kind: "pdf", pageCount: 30 };
    await saveStore(database, store);
  });
  const instance = await startApi({ extraEnv });
  t.after(async () => {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
  });
  const api = instance.api;
  const call = (path, options = {}) => request(api, path, options);

  await call("/me/preferences", { method: "PUT", subject: "clerk_client", body: { ranking: ["quality", "speed", "cost", "distance"] } });
  const address = await call("/me/addresses", {
    method: "POST", subject: "clerk_client",
    body: { label: "Home", addressLine: "Bajada, Davao City", point: { lat: 7.0731, lng: 125.6128 }, isDefault: true },
  });
  const cart = await call("/me/carts", {
    method: "POST", subject: "clerk_client",
    body: fulfillmentMode ? { fulfillmentMode } : {},
  });
  const cartId = cart.body.cart.id;
  await call(`/me/carts/${cartId}/dropoffs`, {
    method: "PUT", subject: "clerk_client",
    body: { defaultDropoff: { lat: 7.0731, lng: 125.6128, label: "Home" } },
  });
  const added = await call(`/me/carts/${cartId}/lines`, {
    method: "POST", subject: "clerk_client",
    body: { catalogItemId, optionIds: [], quantity: 1, artworkFileId: "file_art", ...(measurement ? { measurement } : {}), ...(pageRange ? { pageRange } : {}) },
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const withMockup = await call(`/me/carts/${cartId}/lines/${added.body.cart.lines[0].id}/mockup`, {
    method: "PUT", subject: "clerk_client", body: { fileId: "file_mock" },
  });
  assert.equal(withMockup.status, 200, JSON.stringify(withMockup.body));
  const checkout = await call(`/me/carts/${cartId}/checkout`, {
    method: "POST", subject: "clerk_client",
    body: { payment: { method: "qr_manual", proofFileId: "file_qr", reference: "QR-900" } },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
  return { api, call, database, orderId: checkout.body.order.id, address, output: () => instance.output() };
}

test("client order list and detail expose the snapshotted subcategory for reorder", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const stored = (await loadStore(database)).orderLineItems.find(line => line.orderId === orderId);
  assert.equal(stored.artworkGuidance.subcategoryCode, "flyers");
  const client = { subject: "clerk_client" };
  const detail = await call(`/orders/${orderId}`, client);
  const list = await call("/orders", client);
  assert.equal(detail.status, 200);
  assert.equal(list.status, 200);
  assert.equal(detail.body.order.productionItems[0].subcategoryCode, "flyers");
  assert.equal(list.body.orders.find(order => order.id === orderId).productionItems[0].subcategoryCode, "flyers");
  const staff = await call(`/orders/${orderId}`, { subject: "clerk_ops" });
  assert.equal(staff.status, 200);
  assert.equal(Object.hasOwn(staff.body.order.productionItems[0], "subcategoryCode"), false);
});

/**
 * The order lifecycle, end to end and in order: money, then artwork, then the
 * shop. Every step here used to be unreachable -- a checkout order landed at
 * needs_qa with no shop on it, and no supplier surface reads anything but
 * order.supplierId.
 */
test("a paid order clears money, then quality, and only then reaches the shop", { skip: !DATABASE_URL }, async (t) => {
  {
    const { call, orderId, database } = await placedOrder(t);
    const transition = (state, subject, body = {}) => call(
      `/orders/${orderId}/transition`, { method: "POST", subject, body: { state, ...body } },
    );
    const stateOf = async () => (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order.state;

    // The shop cannot see it, let alone act on it, before Operations has.
    const early = await transition("payment_authorized", "clerk_supplier_a");
    assert.equal(early.status, 409, JSON.stringify(early.body));

    const assertHeld = async () => {
      for (const subject of ["clerk_supplier_a", "clerk_supplier_b"]) {
        assert.equal((await call(`/orders/${orderId}`, { subject })).status, 403);
        assert.equal((await call(`/orders/${orderId}/shop-recovery`, { subject })).status, 403);
        assert.deepEqual((await call("/jobs", { subject })).body.jobs, []);
        assert.deepEqual((await call("/orders", { subject })).body.orders, []);
        assert.equal((await call("/files/file_art", { subject })).status, 403);
      }
      const store = await loadStore(database);
      assert.equal(store.notifications.filter(n => n.orderId === orderId && n.appRole === "supplier").length, 0);
    };
    await assertHeld();
    const waiting = (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order.fileCheck;
    assert.equal(waiting.status, "pending");
    assert.equal((await loadStore(database)).orders[0].shopAcceptance, undefined);
    assert.ok(waiting.waitingSeconds >= 0);
    const inbox = await call("/notifications", { subject: "clerk_ops" });
    assert.ok(inbox.body.notifications.some(n => n.orderId === orderId && n.type === "ops_job_needs_qa"));
    // Step one: the transfer. Confirming it hands the order to quality control,
    // not to the shop -- the artwork has not been looked at yet.
    const confirmed = await call(`/orders/${orderId}/payments/initial/confirm`, {
      method: "POST", subject: "clerk_ops", body: { note: "QR received" },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(await stateOf(), "needs_qa");
    await assertHeld();

    // Step two: the artwork. A failed check goes back to the client and the
    // money stays where it is.
    const qaChecklist = { artwork: false, spec: true, quantity: true, address: true };
    const invalid = await transition("supplier_assigned", "clerk_ops", { qaChecklist });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_qa_checklist");
    assert.equal(await stateOf(), "needs_qa");
    assert.equal((await loadStore(database)).orders.find(row => row.id === orderId).fileCheck.status, "pending");
    const failed = await transition("client_correction", "clerk_ops", { note: "Artwork is 72dpi", qaChecklist });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(await stateOf(), "client_correction");
    await assertHeld();
    assert.equal(failed.body.order.fileCheck.status, "failed");
    assert.equal(failed.body.order.fileCheck.reason, "Artwork is 72dpi");
    assert.deepEqual(failed.body.order.fileCheck.checklist, { version: 1, checks: qaChecklist });
    const corrected = await call(`/orders/${orderId}`, { subject: "clerk_client" });
    assert.deepEqual(corrected.body.order.correction, {
      reason: "Artwork is 72dpi", requestedAt: failed.body.order.updatedAt,
    });
    assert.equal(corrected.body.order.timeline.at(-1).note, "Artwork needs a change");
    assert.equal(corrected.body.order.fileCheck.checklist, undefined);
    const clientOrders = await call("/orders", { subject: "clerk_client" });
    assert.deepEqual(clientOrders.body.orders.find((row) => row.id === orderId).correction, corrected.body.order.correction);
    const held = await call(`/orders/${orderId}`, { subject: "clerk_ops" });
    assert.equal(held.body.order.payments.initial.status, "confirmed", "a correction must not undo a confirmed payment");

    // The client fixes it and it returns to the same check, rather than starting
    // the order again.
    const resubmitted = await transition("needs_qa", "clerk_client");
    assert.equal(resubmitted.status, 200, JSON.stringify(resubmitted.body));
    assert.equal(resubmitted.body.order.fileCheck.status, "pending");
    assert.equal((await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order.fileCheck.checklist, null);
    await assertHeld();
    assert.deepEqual(resubmitted.body.order.correction, corrected.body.order.correction);

    // Passing quality control hands it to the shop that was matched before the
    // client paid. No supplier id is sent: there is nothing left to assign.
    qaChecklist.artwork = true;
    const approved = await transition("supplier_assigned", "clerk_ops", { note: "Artwork approved", qaChecklist });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.order.supplierId, "supplier_a");
    assert.equal(approved.body.order.fileCheck.status, "passed");
    assert.equal(approved.body.order.fileCheck.reviewedBy, "user_ops");
    assert.equal(approved.body.order.shopAcceptance.assignedAt, approved.body.order.updatedAt);
    const released = await loadStore(database);
    const savedChecklist = released.orders.find(row => row.id === orderId).fileCheck.checklist;
    assert.deepEqual(savedChecklist, { version: 1, checks: qaChecklist });
    assert.deepEqual((await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order.fileCheck.checklist, savedChecklist);
    assert.ok(released.auditLog.some(row => row.orderId === orderId && row.action === "order.file_check"
      && row.detail.fileCheck.checklist?.checks.artwork === false));
    assert.ok(released.auditLog.some(row => row.orderId === orderId && row.action === "order.file_check"
      && row.detail.fileCheck.checklist?.checks.artwork === true));
    await assert.rejects(database.query("UPDATE orders SET data = jsonb_set(data, '{fileCheck,checklist}', $2::jsonb) WHERE id = $1",
      [orderId, JSON.stringify({ version: 1, checks: { artwork: true } })]), /orders_qa_checklist_check/);
    assert.equal(released.notifications.filter(n => n.orderId === orderId && n.type === "shop_job_assigned").length, 1);
    assert.ok(released.auditLog.some(row => row.orderId === orderId && row.action === "order.file_check" && row.detail.fileCheck.status === "passed"));

    // The shop sees it for the first time here, already priced and already dated.
    const jobs = await call("/jobs", { subject: "clerk_supplier_a" });
    assert.equal(jobs.status, 200, JSON.stringify(jobs.body));
    assert.equal(jobs.body.jobs.length, 1);
    assert.equal(jobs.body.jobs[0].id, orderId);
    assert.equal(Object.hasOwn(jobs.body.jobs[0], "correction"), false);

    // Another shop's job is still not its business.
    const nosy = await call("/jobs", { subject: "clerk_supplier_b" });
    assert.equal(nosy.body.jobs.length, 0);

    // Accepting is only confirming it can run the work: no price, no date.
    const accepted = await transition("payment_authorized", "clerk_supplier_a");
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const started = await transition("production", "clerk_supplier_a");
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(await stateOf(), "production");
  }
});

test("cancelling an order records who ended it and why, and refuses to do so silently", { skip: !DATABASE_URL }, async (t) => {
  {
    const { call, orderId } = await placedOrder(t);
    const cancel = (body) => call(
      `/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "cancelled", ...body } },
    );

    const bare = await cancel({});
    assert.equal(bare.status, 400, JSON.stringify(bare.body));
    assert.equal(bare.body.error, "cancellation_reason_required");
    // The checkout receipt is decided first; a cancel never strands it.
    const rejected = await call(`/orders/${orderId}/payments/initial/reject`, { method: "POST", subject: "clerk_ops", body: { reason: "No matching transfer arrived" } });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));

    const done = await cancel({ reason: "Client cannot supply print-ready artwork" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.order.state, "cancelled");
    assert.equal(done.body.order.cancellationReason, "Client cannot supply print-ready artwork");
    assert.equal(done.body.order.cancelledBy, "user_ops");
    assert.ok(done.body.order.cancelledAt);
  }
});

test("a shop that cannot take the work hands it on rather than stopping it", async (t) => {
  const { call, orderId, output } = await placedOrder(t);
  const transition = (state, subject, body = {}) => call(
    `/orders/${orderId}/transition`, { method: "POST", subject, body: { state, ...body } },
  );

  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await transition("supplier_assigned", "clerk_ops");

  // Only the shop holding the job can decline it.
  const wrongShop = await call(`/orders/${orderId}/decline`, {
    method: "POST", subject: "clerk_supplier_b", body: { reason: "not mine" },
  });
  assert.equal(wrongShop.status, 403, JSON.stringify(wrongShop.body));

  const declined = await call(`/orders/${orderId}/decline`, {
    method: "POST", subject: "clerk_supplier_a", body: { reason: "Press is down until Thursday" },
  });
  assert.equal(declined.status, 200, `${JSON.stringify(declined.body)}\n${output()}`);

  // Supplier B is dearer than the job was sold for, so it is not a candidate.
  // The order lands on Operations rather than costing the client more.
  assert.equal(declined.body.recovery.status, "awaiting_client");
  assert.equal(declined.body.order.state, "supplier_assigned");
  assert.equal(declined.body.order.supplierId, undefined);

  // The original shop can read the held order until replacement is accepted.
  const inbox = await call("/jobs", { subject: "clerk_supplier_a" });
  assert.equal(inbox.body.jobs.length, 1);

  // Declining twice is not a way to loop.
  const again = await call(`/orders/${orderId}/decline`, {
    method: "POST", subject: "clerk_supplier_a", body: { reason: "still down" },
  });
  assert.equal(again.status, 409, JSON.stringify(again.body));
});

test("a declined job moves to a shop that can still make the date, at no more cost", async (t) => {
  // Placed with the dearer, slower shop, so a cheaper and faster one exists to
  // take it on.
  const { call, database, orderId, output } = await placedOrder(t, { catalogItemId: "item_supplier_b" });
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.catalogItems.find((row) => row.id === 'item_supplier_a').name = store.orderLineItems[0].itemNameSnapshot;
    await saveStore(database, store);
  });
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await call(`/orders/${orderId}/transition`, {
    method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" },
  });

  const before = (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order;
  assert.equal(before.supplierId, "supplier_b");

  const declined = await call(`/orders/${orderId}/decline`, {
    method: "POST", subject: "clerk_supplier_b", body: { reason: "Fully booked" },
  });
  assert.equal(declined.status, 200, `${JSON.stringify(declined.body)}\n${output()}`);
  assert.equal(declined.body.recovery.status, 'awaiting_client');
  const offer = await call(`/orders/${orderId}/shop-recovery`, { subject: 'clerk_client' });
  assert.equal(offer.body.recovery.canAccept, true, JSON.stringify(offer.body));
  const accepted = await call(`/orders/${orderId}/shop-recovery/accept`, {
    method: 'POST', subject: 'clerk_client', body: { recoveryId: offer.body.recovery.id },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

  const after = (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order;
  assert.equal(after.supplierId, "supplier_a", "the job moved to the shop that can take it");
  assert.equal(after.state, "supplier_assigned", "and it is waiting on that shop, not on Operations");

  // The client pays exactly what they agreed to. A shop dropping out is not a
  // reason to reprice an order somebody already paid for.
  assert.equal(after.totalMinor, before.totalMinor);
  assert.equal(after.supplierSubtotalMinor, before.supplierSubtotalMinor);

  // And the new shop is not promised later than the client already was.
  assert.equal(after.promiseBy, offer.body.recovery.replacement.promiseBy);

  // The new shop sees it; the one that declined does not.
  assert.equal((await call("/jobs", { subject: "clerk_supplier_a" })).body.jobs.length, 1);
  assert.equal((await call("/jobs", { subject: "clerk_supplier_b" })).body.jobs.length, 0);
});

/**
 * An order placed before the escrow split is paid exactly as it was sold.
 *
 * Four stages, none of which fires on its own: a shop is paid when somebody at
 * GRIDGO has looked at what it produced. A photograph nobody opens is a file,
 * not a check, so the release refuses without one.
 */
test("a legacy four-stage order is paid across its four stages, each on a photograph somebody looked at", async (t) => {
  const { call, database, orderId } = await placedOrder(t, { downpaymentPercent: 75 });
  await asFourStageOrder(database, orderId);
  const ops = (path, body) => call(path, { method: "POST", subject: "clerk_ops", body: body || {} });
  const transition = (state, subject, body = {}) => call(
    `/orders/${orderId}/transition`, { method: "POST", subject, body: { state, ...body } },
  );
  const orderNow = async () => (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order;
  const release = (code) => ops(`/orders/${orderId}/milestones/${code}/release`);

  // The proof, written straight into the record rather than photographed: what
  // is under test is the release policy, not the camera.
  const attachProof = (code) => attachProofDirectly(database, orderId, code);

  const placed = await orderNow();
  assert.equal(placed.payoutPlanVersion, 1);
  assert.deepEqual(
    placed.payoutMilestones.map((row) => row.code),
    ["printing", "packaging_qc", "delivered", "retention"],
  );
  assert.deepEqual(placed.payoutMilestones.map((row) => row.sharePercent), [50, 15, 25, 10]);
  assert.deepEqual(placed.payoutMilestones.map((row) => row.label), ["Printing", "Packaging", "Delivered", "Retention"]);
  assert.equal(
    placed.payoutMilestones.reduce((total, row) => total + row.amountMinor, 0),
    placed.supplierSubtotalMinor,
    "the four stages have to add up to the shop's price, not the client's total",
  );

  await ops(`/orders/${orderId}/payments/initial/confirm`);
  await transition("supplier_assigned", "clerk_ops");
  await transition("payment_authorized", "clerk_supplier_a");
  await transition("production", "clerk_supplier_a");

  // Starting production does not pay anybody. It only makes the first stage
  // releasable, which is a different thing.
  const producing = await orderNow();
  assert.equal(
    producing.payoutMilestones.every((row) => row.status !== "released"),
    true,
    "nothing releases itself",
  );

  const unproven = await release("printing");
  assert.equal(unproven.status, 409, JSON.stringify(unproven.body));
  assert.equal(unproven.body.error, "pof_required");

  await attachProof("printing");
  const printing = await release("printing");
  assert.equal(printing.status, 200, JSON.stringify(printing.body));
  assert.equal(printing.body.milestone.status, "released");

  // The shop is told, in pesos, the moment its money moves.
  const inbox = (await call("/notifications", { subject: "clerk_supplier_a" })).body.notifications;
  const told = inbox.find((row) => row.type === "shop_payout_released");
  assert.ok(told, `${JSON.stringify(inbox.map((row) => row.type))}`);
  assert.match(told.title, /released$/);

  // Packing names work the shop has not finished, so it is refused on the step
  // rather than on the proof.
  await attachProof("packaging_qc");
  const early = await release("packaging_qc");
  assert.equal(early.status, 409, JSON.stringify(early.body));
  assert.equal(early.body.error, "milestone_not_reached");

  await transition("supplier_self_qc", "clerk_supplier_a");
  assert.equal((await release("packaging_qc")).status, 200);

  // Delivered is 25 percent more than the client has paid, so it is refused on
  // the money until the balance clears -- and on the step until the client
  // actually has the job.
  await attachProof("delivered");
  const undelivered = await release("delivered");
  assert.equal(undelivered.status, 409, JSON.stringify(undelivered.body));
  assert.equal(undelivered.body.error, "delivery_required");

  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === orderId);
    order.state = "issue_window_open";
    await saveStore(database, store);
  });
  const unpaid = await release("delivered");
  assert.equal(unpaid.status, 409, JSON.stringify(unpaid.body));
  assert.equal(unpaid.body.error, "supplier_principal_not_collected");

  await call(`/orders/${orderId}/payments/final_online/submit`, {
    method: "POST", subject: "clerk_client",
    body: { method: "qr_manual", proofFileId: "file_qr", reference: "QR-910" },
  });
  await ops(`/orders/${orderId}/payments/final_online/confirm`);
  assert.equal((await release("delivered")).status, 200);

  // Retention waits out the window, whatever has been collected.
  await attachProof("retention");
  const held = await release("retention");
  assert.equal(held.status, 409, JSON.stringify(held.body));
  assert.equal(held.body.error, "issue_window_open");

  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders.find((row) => row.id === orderId).state = "completed";
    await saveStore(database, store);
  });
  assert.equal((await release("retention")).status, 200);

  const settled = await orderNow();
  assert.equal(
    settled.payoutMilestones
      .filter((row) => row.status === "released")
      .reduce((total, row) => total + row.amountMinor, 0),
    settled.supplierSubtotalMinor,
    "the shop ends up with exactly its own price",
  );
});

/**
 * The captain's escrow split (gridgo-api#68, #73): 40 percent of the shop's own
 * cost when production starts, 35 on delivery, 25 once the complaint window
 * has closed. Only Operations or Super Admin release a share; the client's
 * "everything is fine" closes the window and pays nobody (gridgo-web#58).
 */
test("a new order pays the shop 40/35/25 of its own cost, each stage only after its proof", async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const post = (path, subject, body = {}) => call(path, { method: "POST", subject, body });
  const transition = (state, subject = "clerk_supplier_a") => post(`/orders/${orderId}/transition`, subject, { state });
  const release = (code, subject = "clerk_ops") => post(`/orders/${orderId}/milestones/${code}/release`, subject);
  const orderNow = async (subject = "clerk_ops") => (await call(`/orders/${orderId}`, { subject })).body.order;
  const stageNow = async (code) => (await orderNow()).payoutMilestones.find((row) => row.code === code);
  const refusedWith = async (code, error) => {
    const refused = await release(code);
    assert.equal(refused.status, 409, `${code}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, error, code);
  };

  const placed = await orderNow();
  assert.equal(placed.payoutPlanVersion, 2);
  assert.deepEqual(
    placed.payoutMilestones.map((row) => [row.code, row.label, row.sharePercent, row.releaseRequires]),
    [
      ["production_started", "Start of production", 40, "shop_proof"],
      ["delivered", "Delivered", 35, "delivery_proof"],
      ["issue_window", "Issue window closed", 25, "issue_window_closed"],
    ],
  );
  // Every share is of the shop's own cost, never of what the client paid.
  const cost = placed.supplierPriceMinor;
  assert.ok(placed.totalMinor > cost, "the client's total carries the fee and delivery on top");
  assert.deepEqual(
    placed.payoutMilestones.map((row) => row.amountMinor),
    [(cost * 40) / 100, (cost * 35) / 100, (cost * 25) / 100],
  );
  // The database recomputes the same split: moving a centavo between stages
  // is refused even though the total still matches.
  await assert.rejects(
    database.query(`
      UPDATE payout_milestones
         SET amount_minor = amount_minor + CASE code WHEN 'production_started' THEN 1 WHEN 'issue_window' THEN -1 ELSE 0 END
       WHERE order_id = $1
    `, [orderId]),
    (error) => error.code === "23514" && error.constraint === "payout_milestones_amount_check",
  );
  // The client sees progress separately; the shop payout plan is private.
  const clientView = await orderNow("clerk_client");
  assert.equal("payoutPlanVersion" in clientView, false);
  assert.equal("payoutMilestones" in clientView, false);

  await post(`/orders/${orderId}/payments/initial/confirm`, "clerk_ops");
  assert.equal((await transition("supplier_assigned", "clerk_ops")).status, 200);
  assert.equal((await transition("payment_authorized")).status, 200);

  // Start of production: nothing to release until the shop's proof exists.
  await refusedWith("production_started", "pof_required");
  assert.equal((await transition("production")).status, 200);
  await refusedWith("production_started", "pof_required");
  await attachProofDirectly(database, orderId, "production_started");
  await finishProductionAndReview(database, orderId, call);
  for (const subject of ["clerk_supplier_a", "clerk_client"]) {
    const denied = await release("production_started", subject);
    assert.equal(denied.status, 403, `${subject}: ${JSON.stringify(denied.body)}`);
  }
  const first = await release("production_started");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.milestone.status, "released");
  assert.equal(first.body.milestone.amountMinor, (cost * 40) / 100);

  // Delivered: no delivery proof exists while the job is still at the shop.
  await refusedWith("delivered", "pof_required");
  assert.equal((await transition("ready_for_dispatch")).status, 200);
  await refusedWith("delivered", "pof_required");
  await dispatchAndDeliver({ call, database, orderId });

  // The rider's drop-off photo stands as the delivered proof, and moves no money.
  const proven = await stageNow("delivered");
  assert.equal(proven.status, "pof_attached");
  assert.deepEqual(proven.pofFileIds, ["file_drop"]);

  // The last share waits for the window to close, and never needs a file.
  await refusedWith("issue_window", "issue_window_open");
  const second = await release("delivered");
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.milestone.amountMinor, (cost * 35) / 100);
  await refusedWith("issue_window", "issue_window_open");

  // The client's "everything is fine" closes the window and pays nobody.
  const fine = await post(`/orders/${orderId}/confirm`, "clerk_client");
  assert.equal(fine.status, 200, JSON.stringify(fine.body));
  assert.equal(fine.body.order.state, "completed");
  assert.equal((await stageNow("issue_window")).status, "pending_pof");

  const last = await release("issue_window");
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.equal(last.body.milestone.amountMinor, (cost * 25) / 100);

  const settled = await orderNow();
  assert.deepEqual(settled.payoutMilestones.map((row) => row.status), ["released", "released", "released"]);
  assert.equal(settled.payoutMilestones.reduce((total, row) => total + row.amountMinor, 0), cost);
  assert.equal((await transition("payout_released", "clerk_ops")).status, 200);
});

test("a claim holds every remaining share, and the last one waits out the clock", async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const post = (path, subject, body = {}) => call(path, { method: "POST", subject, body });
  const transition = (state, subject = "clerk_supplier_a") => post(`/orders/${orderId}/transition`, subject, { state });
  const release = (code) => post(`/orders/${orderId}/milestones/${code}/release`, "clerk_ops");
  const orderNow = async () => (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order;
  const refusedWith = async (code, error) => {
    const refused = await release(code);
    assert.equal(refused.status, 409, `${code}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, error, code);
  };
  const raiseClaim = async (reason) => {
    const raised = await post("/claims", "clerk_ops", { orderId, reason });
    assert.equal(raised.status, 201, JSON.stringify(raised.body));
    return raised.body.claim.id;
  };
  const releaseClaim = async (claimId) => {
    const cleared = await post(`/claims/${claimId}/release`, "clerk_ops", { reason: "Reprinted and accepted" });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  };

  await post(`/orders/${orderId}/payments/initial/confirm`, "clerk_ops");
  for (const [state, subject] of [["supplier_assigned", "clerk_ops"], ["payment_authorized"], ["production"]]) {
    assert.equal((await transition(state, subject)).status, 200, state);
  }
  await attachProofDirectly(database, orderId, "production_started");
  await finishProductionAndReview(database, orderId, call);
  assert.equal((await release("production_started")).status, 200);
  assert.equal((await transition("ready_for_dispatch")).status, 200);
  await dispatchAndDeliver({ call, database, orderId });

  // A claim during the window holds both shares still owed, and the client
  // cannot call the job clean around it.
  const during = await raiseClaim("Client reports smudged print");
  await refusedWith("delivered", "payout_held");
  await refusedWith("issue_window", "payout_held");
  const fine = await post(`/orders/${orderId}/confirm`, "clerk_client");
  assert.equal(fine.status, 409, JSON.stringify(fine.body));
  await releaseClaim(during);
  assert.equal((await release("delivered")).status, 200);
  await refusedWith("issue_window", "issue_window_open");

  // The clock ends the window, and pays nobody.
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders.find((row) => row.id === orderId).issueWindowExpiresAt = "2026-01-01T00:00:00.000Z";
    await saveStore(database, store);
  });
  const expired = await orderNow();
  assert.equal(expired.state, "completed");
  assert.equal(expired.payoutMilestones.find((row) => row.code === "issue_window").status, "pending_pof");

  // A claim after the window still holds the last share.
  const after = await raiseClaim("Client found a miscount after the window");
  await refusedWith("issue_window", "payout_held");
  await releaseClaim(after);
  const last = await release("issue_window");
  assert.equal(last.status, 200, JSON.stringify(last.body));

  const settled = await orderNow();
  assert.equal(settled.payoutMilestones.every((row) => row.status === "released"), true);
  assert.equal(settled.payoutMilestones.reduce((total, row) => total + row.amountMinor, 0), settled.supplierPriceMinor);
});

test("a client rates a finished order once, and only quality reaches matching", async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const rate = (body, subject = "clerk_client") => call(
    `/orders/${orderId}/review`, { method: "POST", subject, body },
  );

  // Not while the order is still running: a rating must never be a bargaining
  // chip in an open job.
  const early = await rate({ qualityStars: 5, speedStars: 5, valueStars: 5 });
  assert.equal(early.status, 409, JSON.stringify(early.body));
  assert.equal(early.body.error, "order_not_complete");

  // Walk it to finished.
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  for (const [state, subject] of [
    ["supplier_assigned", "clerk_ops"],
    ["payment_authorized", "clerk_supplier_a"],
    ["production", "clerk_supplier_a"],
    ["ready_for_dispatch", "clerk_supplier_a"],
  ]) {
    const moved = await call(`/orders/${orderId}/transition`, { method: "POST", subject, body: { state } });
    assert.equal(moved.status, 200, `${state}: ${JSON.stringify(moved.body)}`);
    if (state === "production") await finishProductionAndReview(database, orderId, call);
  }

  // Retain dispatch readiness and the reviewed submission used for the shop's
  // on-time record against the date its own board promised.
  const ready = (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order;
  assert.ok(ready.readyAt, "dispatch readiness is recorded");
  assert.ok(ready.shopHandover.finished.at, "the reviewed shop finish time is recorded");
  assert.ok(ready.readyBy, "and the date it was held to");

  const store = await (async () => {
    const { createDatabase } = await import("../src/database.js");
    const db = createDatabase({ DATABASE_URL });
    t.after(() => db.close());
    return db.transaction(async () => {
      const loaded = await loadStore(db);
      const row = loaded.orders.find((order) => order.id === orderId);
      row.state = "completed";
      await saveStore(db, loaded);
      return loaded;
    });
  })();
  assert.equal(store.orders.find((order) => order.id === orderId).state, "completed");

  const bad = await rate({ qualityStars: 6, speedStars: 5, valueStars: 5 });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(bad.body.field, "qualityStars");

  // The order says whether it has been rated, so the app asks once. Without
  // it a client learns the screen was wrong to ask by being refused.
  const unrated = (await call(`/orders/${orderId}`, { subject: "clerk_client" })).body.order;
  assert.equal(unrated.rated, false);

  const rated = await rate({ qualityStars: 5, speedStars: 3, valueStars: 4, comment: "Beautiful print, a day late." });
  assert.equal(rated.status, 201, JSON.stringify(rated.body));
  assert.equal(rated.body.review.supplierId, "supplier_a");
  assert.equal(rated.body.review.speedStars, 3);

  const afterwards = (await call(`/orders/${orderId}`, { subject: "clerk_client" })).body.order;
  assert.equal(afterwards.rated, true);

  // What was said about the shop is not handed back through the order: any of
  // several roles can read one, and a rating is not theirs to read.
  assert.equal(Object.hasOwn(afterwards, "review"), false);

  // Once.
  const twice = await rate({ qualityStars: 1, speedStars: 1, valueStars: 1 });
  assert.equal(twice.status, 409, JSON.stringify(twice.body));
  assert.equal(twice.body.error, "already_rated");

  // And somebody else's order is not theirs to rate.
  const stranger = await rate({ qualityStars: 5, speedStars: 5, valueStars: 5 }, "clerk_supplier_b");
  assert.equal(stranger.status, 403, JSON.stringify(stranger.body));

  // The shop reads what was said about each job, and where it stands — but
  // never who said it. The client was told nobody would see who left it.
  const mine = await call("/me/reviews", { subject: "clerk_supplier_a" });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.summary.count, 1);
  assert.equal(mine.body.summary.quality, 5);
  assert.equal(mine.body.summary.speed, 3);
  assert.equal(mine.body.summary.value, 4);
  assert.equal(mine.body.summary.overall, 4);
  assert.equal(mine.body.summary.reviewsUntilMatching, 4);
  assert.equal(mine.body.ranking.position, 1);
  assert.equal(mine.body.ranking.of, 1);
  assert.equal(mine.body.ranking.byCategory[0].categoryCode, "marketing_collateral");
  assert.equal(mine.body.ranking.byCategory[0].position, 1);
  assert.equal(mine.body.reviews.length, 1);
  assert.equal(mine.body.reviews[0].orderId, orderId);
  assert.equal(mine.body.reviews[0].comment, "Beautiful print, a day late.");
  assert.equal(mine.body.reviews[0].subcategoryCode, "flyers");
  assert.equal(Object.hasOwn(mine.body.reviews[0], "clientId"), false);

  // A shop nobody has rated yet is unranked, not last.
  const theirs = await call("/me/reviews", { subject: "clerk_supplier_b" });
  assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
  assert.equal(theirs.body.summary.count, 0);
  assert.equal(theirs.body.ranking.position, null);
  assert.equal((await call("/me/reviews", { subject: "clerk_client" })).status, 403);

  // Operations reads the league table, overall and within one category, with
  // the cheapest listing price in that category beside the stars.
  assert.equal((await call("/admin/shop-rankings", { subject: "clerk_supplier_a" })).status, 403);
  const table = await call("/admin/shop-rankings?categoryCode=marketing_collateral", { subject: "clerk_ops" });
  assert.equal(table.status, 200, JSON.stringify(table.body));
  assert.equal(table.body.rankedCount, 1);
  assert.equal(table.body.rows[0].supplierId, "supplier_a");
  assert.equal(table.body.rows[0].position, 1);
  assert.equal(table.body.rows[0].fromPriceMinor, 10_000);
  const unranked = table.body.rows.find((row) => row.supplierId === "supplier_b");
  assert.equal(unranked.position, null);
  assert.equal(unranked.count, 0);
  assert.ok(table.body.categories.some((row) => row.code === "marketing_collateral"));
  const bogus = await call("/admin/shop-rankings?categoryCode=nope", { subject: "clerk_ops" });
  assert.equal(bogus.status, 400);
});

test("each side of an order sees its own price and its own date, and neither sees the other's", async (t) => {
  // Two figures the platform keeps apart on purpose, and a shop opening an
  // assigned job was seeing neither its price nor a date it could work to.
  const { call, orderId } = await placedOrder(t);
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" } });

  const shop = (await call(`/orders/${orderId}`, { subject: "clerk_supplier_a" })).body.order;
  const client = (await call(`/orders/${orderId}`, { subject: "clerk_client" })).body.order;

  // The shop is told what it earns, under the name its own app asks for, and
  // the date it is actually held to.
  assert.ok(shop.supplierPriceMinor > 0, "the shop is told its price");
  assert.equal(shop.supplierPriceMinor, shop.supplierSubtotalMinor);
  assert.ok(shop.readyBy, "the shop is given its own finish date");

  // It is not told the padded date. A shop shown that works to it, and the
  // allowance is spent before the job starts.
  assert.equal(Object.hasOwn(shop, "promiseBy"), false);

  // The client is told the date it agreed to and never the shop's price.
  assert.ok(client.promiseBy, "the client keeps the date it was promised");
  assert.equal(Object.hasOwn(client, "supplierPriceMinor"), false);
  assert.equal(Object.hasOwn(client, "supplierSubtotalMinor"), false);
  // Nor the shop's earlier internal date, which would have it expecting the
  // job days before the one it agreed to.
  assert.equal(Object.hasOwn(client, "readyBy"), false);
});

test("a collected order runs the whole journey, because a rider takes it to the office", async (t) => {
  // Two different things have been called pickup. The one that was never
  // finished is the client collecting from the shop's own counter; the one
  // that shipped is collecting at GRIDGO Office, which a rider delivers to.
  // Held apart by fulfilment mode alone, the second was refused the moment its
  // shop pressed start — and the shop was told GRIDGO was unreachable.
  const { call, database, orderId } = await placedOrder(t, { fulfillmentMode: "pickup" });
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" } });

  const collected = (await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order;
  assert.equal(collected.fulfillmentMode, "pickup");
  assert.equal(collected.paymentPlan, "order_match_qr_75_25");

  // Accepting is a confirmation; there is nothing to quote.
  const accepted = await call(`/orders/${orderId}/transition`, {
    method: "POST", subject: "clerk_supplier_a", body: { state: "payment_authorized" },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

  // And it starts, which is the whole of the captain's report.
  const started = await call(`/orders/${orderId}/transition`, {
    method: "POST", subject: "clerk_supplier_a", body: { state: "production" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.order.state, "production");

  await finishProductionAndReview(database, orderId, call);
  // Through to staged for a rider.
  const ready = await call(`/orders/${orderId}/transition`, {
    method: "POST", subject: "clerk_supplier_a", body: { state: "ready_for_dispatch" },
  });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));

  // A rider is offered it. Collecting does not mean the job stays at the shop:
  // somebody carries it to the counter the client will collect from, and
  // without the offer it was packed, staged, and left sitting there.
  // Read as Operations, who see the same board a rider does. This fixture has
  // no rider account, and the question here is whether the order is offerable
  // at all rather than who is looking.
  const offers = (await call("/dispatch/offers", { subject: "clerk_ops" })).body.offers;
  const offered = offers.find((entry) => entry.id === orderId);
  assert.ok(offered, "a collected order is offered to a rider");

  // From the shop, to GRIDGO Office. Both ends, or the rider is driving to
  // somewhere nobody named.
  assert.ok(offered.pickup?.label, "the rider is told which shop to collect from");
  assert.equal(offered.dropoff?.label, "GRIDGO Office");

  // The client collects there, and is never given the shop's address.
  const clientView = (await call(`/orders/${orderId}`, { subject: "clerk_client" })).body.order;
  assert.equal(clientView.pickup?.label, "GRIDGO Office");
});

/**
 * A collected order has two endings, and only the second one is the client's.
 *
 * The rider reaching GRIDGO Office is not the client receiving the job. Treated
 * as one ending, the rider was held at our own counter against a balance nobody
 * present could pay, and the order could never move again; recorded as a
 * delivery, it would have closed the job and started the complaint window while
 * the package was still on our shelf.
 */
test("a collected order stops on the counter, and only the counter hands it over", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t, { fulfillmentMode: "pickup", downpaymentPercent: 75 });
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" } });
  for (const state of ["payment_authorized", "production", "ready_for_dispatch"]) {
    const moved = await call(`/orders/${orderId}/transition`, {
      method: "POST", subject: "clerk_supplier_a", body: { state },
    });
    assert.equal(moved.status, 200, `${state}: ${JSON.stringify(moved.body)}`);
    if (state === "production") await finishProductionAndReview(database, orderId, call);
  }

  // The balance is not settled, and it does not stop the carrying. Nothing is
  // being handed to anybody: the job is going onto GRIDGO's own shelf.
  const accepted = await call(`/dispatch/${orderId}/accept`, { method: "POST", subject: "clerk_rider", body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  await completePickup(call, database, orderId);
  const started = await call(`/orders/${orderId}/transition`, {
    method: "POST", subject: "clerk_rider", body: { state: "out_for_delivery" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  // The rider's evidence, bound to this order. Written straight into the store
  // rather than uploaded, because what is under test is the ending, not the
  // camera.
  await database.transaction(async () => {
    const store = await loadStore(database);
    const file = store.files.find((candidate) => candidate.fileId === "file_drop");
    file.references = [{ type: "order", id: orderId, field: "deliveryPhotoFileIds" }];
    await saveStore(database, store);
  });

  const dropped = await call(`/dispatch/${orderId}/delivery`, {
    method: "POST", subject: "clerk_rider",
    body: { evidenceType: "photo", evidenceFileId: "file_drop" },
  });
  assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
  assert.equal(dropped.body.order.state, "awaiting_collection");

  // Nothing has been given to the client yet, so nothing about the job is over.
  assert.equal(dropped.body.order.issueWindowOpenedAt ?? null, null);

  await database.transaction(async () => {
    const store = await loadStore(database);
    store.staffRoles.push({ code: 'hub_staff', name: 'Hub staff', canHandout: true });
    store.userRoleMemberships.push({ userId: 'user_ops', role: 'staff', createdAt: AT });
    store.staffProfiles.push({ userId: 'user_ops', roleCode: 'hub_staff', active: true, updatedAt: AT });
    await saveStore(database, store);
  });
  const handover = (await call(`/orders/${orderId}/handover`, { subject: 'clerk_client' })).body.handover;
  const claim = body => call('/staff/hub/claims', { method: 'POST', subject: 'clerk_ops', body });
  const early = await claim(handover);
  assert.equal(early.status, 409);
  assert.equal(early.body.error, 'final_payment_not_confirmed');

  await call(`/orders/${orderId}/payments/final_online/submit`, {
    method: 'POST', subject: 'clerk_client',
    body: { method: 'qr_manual', proofFileId: 'file_qr', reference: 'QR-901' },
  });
  await call(`/orders/${orderId}/payments/final_online/confirm`, { method: 'POST', subject: 'clerk_ops', body: {} });
  assert.equal((await claim({ qrToken: handover.qrToken })).body.error, 'handover_otp_mismatch');
  const released = await claim(handover);
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const collected = (await call(`/orders/${orderId}`, { subject: 'clerk_ops' })).body.order;
  assert.equal(collected.state, 'issue_window_open');
  assert.ok(collected.issueWindowOpenedAt);
  assert.equal(released.body.handout.staffId, 'user_ops');
});

/**
 * A shop-ready delivery is a rider offer even when the remaining QR balance
 * is still unpaid. That money is owed at the door, not as a condition of
 * leaving the printer — withholding it left packed Business Cards sitting at
 * the shop while Rider showed an empty board.
 */
test("a shop-ready delivery is offered even when the remaining balance is unpaid", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" } });
  for (const state of ["payment_authorized", "production", "ready_for_dispatch"]) {
    const moved = await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_supplier_a", body: { state } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    if (state === "production") await finishProductionAndReview(database, orderId, call);
  }

  const offered = (await call("/dispatch/offers", { subject: "clerk_rider" })).body.offers;
  assert.ok(offered.some((entry) => entry.id === orderId), "a ready delivery is offered before the remaining balance clears");

  const accepted = await call(`/dispatch/${orderId}/accept`, { method: "POST", subject: "clerk_rider", body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.order.state, "rider_assigned");
});

test("unpacked readiness offers the job atomically and joint pickup checks still gate transport", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  // Other outbox tests lease every due row, so retire this fixture's devices
  // and their queued pushes after the API exits, including on assertion failure.
  t.after(async () => {
    const cleanup = createDatabase({ DATABASE_URL });
    try {
      await cleanup.query("DELETE FROM device_tokens WHERE id = ANY($1::text[])", [["device_rider", "device_other", "device_pending", "device_wrong_role"]]);
    } finally {
      await cleanup.close();
    }
  });
  const transition = (state, subject = "clerk_supplier_a") => call(`/orders/${orderId}/transition`, {
    method: "POST", subject, body: { state },
  });
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await transition("supplier_assigned", "clerk_ops");
  await transition("payment_authorized");
  await transition("production");

  // A second approved rider gets the same offer; a pending rider and a device
  // signed into another role must not receive it.
  await database.transaction(async () => {
    const store = await loadStore(database);
    for (const [suffix, status] of [["other", "approved"], ["pending", "pending"]]) {
      const userId = `rider_${suffix}`;
      store.users.push({ id: userId, clerkUserId: `clerk_${userId}`, email: `${userId}@gridgo.test`, name: "Rider", role: "rider", verificationStatus: status, createdAt: AT });
      store.userRoleMemberships.push({ userId, role: "rider", createdAt: AT });
      store.approvalCases.push({ id: `case_${userId}`, userId, kind: "rider", status, version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
    }
    for (const [deviceId, userId, appRole] of [
      ["device_rider", "user_rider", "rider"],
      ["device_other", "rider_other", "rider"],
      ["device_pending", "rider_pending", "rider"],
      ["device_wrong_role", "user_rider", "client"],
    ]) {
      store.deviceTokens.push({ id: deviceId, userId, appRole, token: `${deviceId}_token`, platform: "android", createdAt: AT, updatedAt: AT });
    }
    const file = store.files.find((row) => row.fileId === "file_drop");
    file.references = [{ type: "order", id: orderId, field: "deliveryPhotoFileIds" }];
    await saveStore(database, store);
  });

  const before = (await loadStore(database)).orders.find((row) => row.id === orderId);
  const denied = await transition("ready_for_dispatch", "clerk_supplier_b");
  assert.equal(denied.status, 403);
  assert.equal((await loadStore(database)).orders.find((row) => row.id === orderId).state, "production");
  assert.equal((await loadStore(database)).notifications.some((row) => row.orderId === orderId && row.type === "dispatch_available"), false);

  const missingPhoto = await transition("ready_for_dispatch");
  assert.equal(missingPhoto.status, 409);
  assert.equal(missingPhoto.body.error, "production_finished_required");
  await finishProductionAndReview(database, orderId, call);
  const ready = await transition("ready_for_dispatch");
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.equal(ready.body.order.state, "ready_for_dispatch");
  const stored = await loadStore(database);
  const packed = stored.orders.find((row) => row.id === orderId);
  assert.ok(packed.readyAt);
  assert.equal(packed.timeline.some((row) => row.state === "supplier_self_qc"), true);
  assert.equal(stored.orderJobs.find((row) => row.orderId === orderId).state, "ready_for_dispatch");
  assert.deepEqual(packed.payments, before.payments);
  assert.deepEqual(packed.payoutMilestones, before.payoutMilestones);
  const notices = stored.notifications.filter((row) => row.orderId === orderId && row.type === "dispatch_available");
  assert.deepEqual(notices.map((row) => row.userId), ['rider_other']);
  assert.equal(packed.dispatchOffer.riderId, 'rider_other');
  const outbox = await database.query("SELECT device_id FROM notification_push_outbox WHERE notification_id = ANY($1::text[]) ORDER BY device_id", [notices.map((row) => row.id)]);
  assert.deepEqual(outbox.rows.map((row) => row.device_id), ['device_other']);
  assert.equal((await call('/dispatch/offers', { subject: 'clerk_rider' })).body.offers.some(row => row.id === orderId), false);
  const declined = await call(`/dispatch/${orderId}/decline`, { method: 'POST', subject: 'clerk_rider_other', body: { offerId: packed.dispatchOffer.id } });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal((await call("/dispatch/offers", { subject: "clerk_rider" })).body.offers.some((row) => row.id === orderId), true);
  assert.equal((await call("/dispatch/offers", { subject: "clerk_rider_pending" })).status, 403);

  // A retried readiness action cannot create another offer occurrence.
  assert.equal((await transition("ready_for_dispatch")).status, 409);
  assert.equal((await loadStore(database)).notifications.filter((row) => row.orderId === orderId && row.type === "dispatch_available").length, 2);
  const accepted = await call(`/dispatch/${orderId}/accept`, { method: "POST", subject: "clerk_rider", body: {} });
  assert.equal(accepted.status, 200);
  assert.equal((await call(`/dispatch/${orderId}/accept`, { method: "POST", subject: "clerk_rider_other", body: {} })).status, 409);
  assert.equal((await call("/dispatch/offers", { subject: "clerk_rider_other" })).body.offers.some((row) => row.id === orderId), false);
  assert.equal((await transition("picked_up", "clerk_rider")).status, 409);
  assert.equal((await transition("out_for_delivery", "clerk_rider")).status, 409);

  const checks = ["quantity_match", "specification_match", "visible_defects", "packaging_integrity", "documentation", "supplier_sign_off"].map((code) => ({ code, passed: true }));
  const counts = await matchingCounts(database, orderId);
  const check = (body, subject = "clerk_rider") => call(`/dispatch/${orderId}/pickup-checklist`, { method: "POST", subject, body: { counts, ...body } });
  assert.equal((await check({ checks }, "clerk_supplier_a")).status, 403);
  assert.equal((await check({ checks }, "clerk_rider_other")).status, 404);
  assert.equal((await check({ checks: checks.slice(1) })).status, 400);
  const failed = await check({
    checks: checks.map((row) => ({ ...row, passed: row.code !== "packaging_integrity" })),
    failureNote: "Supplier and rider found torn packaging", evidenceFileIds: ["file_drop"],
  });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.order.state, "rider_assigned");
  assert.equal(failed.body.order.pickupChecklist.status, "failed_escalated");
  assert.equal((await check({ checks })).body.error, "pickup_escalation_open");
  const resolved = await call(`/escalations/${failed.body.escalation.id}/resolve`, {
    method: "POST", subject: "clerk_ops", body: { resolution: "Supplier repacked; repeat all six checks together" },
  });
  assert.equal(resolved.status, 200);
  assert.equal((await transition("out_for_delivery", "clerk_rider")).status, 409);

  // Inspection records the counts without moving custody. Packed evidence and
  // the shop signature are required by the separate final confirmation.
  const inspected = await check({ checks });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  assert.equal(inspected.body.order.state, "rider_assigned");
  assert.equal(inspected.body.order.pickupChecklist.status, "inspected");
  const confirm = body => call(`/dispatch/${orderId}/pickup-confirm`, { method: "POST", subject: "clerk_rider", body });
  assert.equal((await confirm({})).body.error, "packing_photo_required");
  await attachRiderPackingPhoto(database, orderId);
  const unsigned = await confirm({});
  assert.equal(unsigned.status, 409, JSON.stringify(unsigned.body));
  assert.equal(unsigned.body.error, "handoff_signature_required");
  // The signature has to be a file this rider attached to this inspection.
  const unattached = await confirm({ signature: { fileId: "file_sign", signerName: "Ana Reyes" } });
  assert.equal(unattached.status, 400, JSON.stringify(unattached.body));
  assert.equal(unattached.body.error, "invalid_handoff_signature");
  const signature = await attachHandoffSignature(database, orderId);
  const anonymous = await confirm({ signature: { fileId: signature.fileId, signerName: " " } });
  assert.equal(anonymous.status, 400, JSON.stringify(anonymous.body));
  assert.equal(anonymous.body.error, "handoff_signer_name_required");
  const atCounter = (await call(`/orders/${orderId}`, { subject: "clerk_rider" })).body.order;
  assert.deepEqual(atCounter.supplierContact, { shopName: "supplier_a Shop", contactName: "supplier_a" });
  assert.equal(atCounter.pickupChecklist.status, "inspected");

  const passed = await confirm({ signature });
  assert.equal(passed.status, 200, JSON.stringify(passed.body));
  assert.equal(passed.body.order.state, "picked_up");
  assert.equal(passed.body.order.pickupChecklist.completedBy, "user_rider");
  const recorded = passed.body.order.pickupChecklist.handoffSignature;
  assert.equal(recorded.fileId, "file_sign");
  assert.equal(recorded.signerName, "Ana Reyes");
  assert.equal(recorded.riderId, "user_rider");
  assert.equal(recorded.signedAt, passed.body.order.pickupChecklist.completedAt);
  assert.equal(recorded.checklistHash, checklistDigest(orderId, checks, passed.body.order.pickupChecklist.counts));
  assert.deepEqual(passed.body.handoffSignature, recorded);
  assert.equal(passed.body.order.timeline.at(-1).note, "Picked up from the shop");
  // The shop and Operations read the same record off the order they already
  // fetch; the client is not shown who signed for the shop.
  assert.deepEqual((await call(`/orders/${orderId}`, { subject: "clerk_supplier_a" })).body.order.pickupChecklist.handoffSignature, recorded);
  assert.deepEqual((await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order.pickupChecklist.handoffSignature, recorded);
  const clientView = (await call(`/orders/${orderId}`, { subject: "clerk_client" })).body.order;
  assert.equal(clientView.pickupChecklist.status, "passed");
  assert.equal(Object.hasOwn(clientView.pickupChecklist, "handoffSignature"), false);
  assert.equal(Object.hasOwn(clientView, "supplierContact"), false);
  // Signed once. The checklist route is closed behind the package.
  assert.equal((await check({ checks, signature })).body.error, "pickup_checklist_not_available");
  assert.equal((await transition("out_for_delivery", "clerk_rider")).status, 200);
});


// Counter tests use the real checkout, state machine, PostgreSQL and inbox.
async function counterOrder(t) {
  const context = await placedOrder(t);
  const { call, database, orderId } = context;
  const post = (path, subject, body = {}) => call(path, { method: "POST", subject, body });
  assert.equal((await post(`/orders/${orderId}/payments/initial/confirm`, "clerk_ops")).status, 200);
  for (const [state, subject] of [["supplier_assigned", "clerk_ops"], ["payment_authorized", "clerk_supplier_a"], ["production", "clerk_supplier_a"], ["ready_for_dispatch", "clerk_supplier_a"]]) {
    assert.equal((await post(`/orders/${orderId}/transition`, subject, { state })).status, 200);
    if (state === "production") await finishProductionAndReview(database, orderId, call);
  }
  assert.equal((await post(`/dispatch/${orderId}/accept`, "clerk_rider")).status, 200);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: "user_super", clerkUserId: "clerk_super", email: "super@gridgo.test", name: "Super", role: "super_admin", createdAt: AT });
    store.userRoleMemberships.push({ userId: "user_super", role: "super_admin", createdAt: AT });
    store.files.find((row) => row.fileId === "file_drop").references = [{ type: "order", id: orderId, field: "deliveryPhotoFileIds" }];
    await saveStore(database, store);
  });
  const line = (await loadStore(database)).orderLineItems.find((row) => row.orderId === orderId);
  return {
    ...context, post,
    checks: ALL_SIX.map((code) => ({ code, passed: true })),
    counts: [{ lineItemId: line.id, countedQuantity: 1 }],
    check: (body) => post(`/dispatch/${orderId}/pickup-checklist`, "clerk_rider", body),
  };
}

test("counter pickup refuses missing or malformed counts before custody changes", { skip: !DATABASE_URL }, async (t) => {
  const { check, checks, counts, call, orderId, database } = await counterOrder(t);
  const signature = await attachHandoffSignature(database, orderId);
  for (const invalid of [undefined, null, [], [counts[0], counts[0]], [{ lineItemId: "other", countedQuantity: 1 }],
    ...[-1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1].map((countedQuantity) => [{ ...counts[0], countedQuantity }])]) {
    const result = await check({ checks, counts: invalid, signature });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.body.error, "invalid_pickup_counts");
  }
  assert.equal((await call(`/orders/${orderId}`, { subject: "clerk_ops" })).body.order.state, "rider_assigned");
});

test("counter shortages override a claimed quantity pass and preserve evidence for both admin roles", { skip: !DATABASE_URL }, async (t) => {
  const { check, checks, counts, call, post, orderId, database } = await counterOrder(t);
  const before = (await loadStore(database)).orders.find((row) => row.id === orderId);
  const signature = await attachHandoffSignature(database, orderId);
  const shortCounts = [{ ...counts[0], countedQuantity: 0, expectedQuantity: 0 }];
  const noEvidence = await check({ checks, counts: shortCounts, signature });
  assert.equal(noEvidence.status, 400);
  assert.equal(noEvidence.body.error, "checklist_evidence_required");
  const invalidEvidence = await check({ checks, counts: shortCounts, failureNote: "Missing", evidenceFileIds: ["file_art"] });
  assert.equal(invalidEvidence.body.error, "invalid_checklist_evidence");
  const failed = await check({ checks, counts: shortCounts, signature, failureNote: "One flyer is missing", evidenceFileIds: ["file_drop"] });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.order.state, "rider_assigned");
  const record = failed.body.order.pickupChecklist;
  assert.equal(record.status, "failed_escalated");
  assert.deepEqual(record.counts, [{ lineItemId: counts[0].lineItemId, expectedQuantity: 1, countedQuantity: 0 }]);
  assert.equal(record.completedBy, "user_rider");
  assert.ok(Number.isFinite(Date.parse(record.completedAt)));
  assert.deepEqual(record.checks, checks.map((row) => ({ ...row, passed: row.code !== "quantity_match" })));
  assert.equal(record.handoffSignature, null);
  for (const subject of ["clerk_ops", "clerk_super", "clerk_supplier_a"]) {
    assert.deepEqual((await call(`/orders/${orderId}`, { subject })).body.order.pickupChecklist, record);
  }
  const stored = await loadStore(database);
  assert.deepEqual(stored.orders.find((row) => row.id === orderId).pickupChecklist, record);
  const escalation = stored.escalations.find((row) => row.id === record.escalationId);
  assert.deepEqual(escalation.counts, record.counts);
  assert.deepEqual(escalation.checks, record.checks);
  for (const [userId, type] of [["user_ops", "pickup_check_escalation"], ["user_super", "pickup_check_escalation"], ["supplier_a", "shop_pickup_issue_changed"]]) {
    const notices = stored.notifications.filter((row) => row.orderId === orderId && row.userId === userId && row.type === type);
    assert.equal(notices.length, 1);
    assert.match(notices[0].body, /One flyer is missing/);
    assert.match(notices[0].body, /quantity_match/);
  }
  assert.equal((await check({ checks, counts, signature })).body.error, "pickup_escalation_open");
  assert.equal((await post(`/orders/${orderId}/transition`, "clerk_rider", { state: "picked_up" })).status, 409);
  assert.equal((await post(`/orders/${orderId}/transition`, "clerk_rider", { state: "out_for_delivery" })).status, 409);
  assert.equal((await post(`/escalations/${record.escalationId}/resolve`, "clerk_super", { resolution: "Shop replaced the missing flyer; recount" })).status, 200);
  const passed = await completePickup(call, database, orderId);
  assert.equal(passed.status, 200, JSON.stringify(passed.body));
  assert.equal(passed.body.order.state, "picked_up");
  assert.deepEqual(passed.body.order.pickupChecklist.counts, [{ lineItemId: counts[0].lineItemId, expectedQuantity: 1, countedQuantity: 1 }]);
  for (const subject of ["clerk_ops", "clerk_super"]) {
    const read = await call(`/orders/${orderId}`, { subject });
    assert.deepEqual(read.body.order.pickupChecklist, passed.body.order.pickupChecklist);
    assert.deepEqual(read.body.order.pickupCountItems, [{ lineItemId: counts[0].lineItemId, itemName: "supplier_a Flyers", expectedQuantity: 1 }]);
  }
  const after = (await loadStore(database)).orders.find((row) => row.id === orderId);
  assert.deepEqual(after.payoutMilestones, before.payoutMilestones);
  assert.deepEqual(after.payments, before.payments);
  assert.equal(after.payoutPlanVersion, 2);
  assert.deepEqual((await call(`/escalations?orderId=${orderId}`, { subject: "clerk_ops" })).body.escalations[0].counts, record.counts);
});

test("counter quality failures with an exact count tell the shop what to fix", { skip: !DATABASE_URL }, async (t) => {
  const { check, checks, counts, call, orderId, database } = await counterOrder(t);
  const failed = await check({ checks: checks.map((row) => ({ ...row, passed: row.code !== "visible_defects" })), counts,
    failureNote: "Replace the smeared print", evidenceFileIds: ["file_drop"] });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.order.state, "rider_assigned");
  assert.deepEqual(failed.body.order.pickupChecklist.counts, [{ lineItemId: counts[0].lineItemId, expectedQuantity: 1, countedQuantity: 1 }]);
  const notices = (await loadStore(database)).notifications.filter((row) => row.orderId === orderId && row.type === "shop_pickup_issue_changed");
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /visible_defects.*Replace the smeared print/);
  assert.equal((await call(`/orders/${orderId}`, { subject: "clerk_super" })).body.order.pickupChecklist.checks.find((row) => row.code === "visible_defects").passed, false);
});

test("final QR receipt survives submission and only Operations clears delivery", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t, { measurement: { width: 2000, height: 3000 }, downpaymentPercent: 75 });
  const post = (path, subject, body = {}) => call(path, { method: "POST", subject, body });
  const transition = (state, subject = "clerk_supplier_a") => post(`/orders/${orderId}/transition`, subject, { state });
  assert.equal((await post(`/orders/${orderId}/payments/initial/confirm`, "clerk_ops")).status, 200);
  assert.equal((await transition("supplier_assigned", "clerk_ops")).status, 200);
  assert.equal((await transition("payment_authorized")).status, 200);
  assert.equal((await transition("production")).status, 200);
  await finishProductionAndReview(database, orderId, call);
  assert.equal((await transition("ready_for_dispatch")).status, 200);
  assert.equal((await post(`/dispatch/${orderId}/accept`, "clerk_rider")).status, 200);
  await completePickup(call, database, orderId);
  assert.equal((await transition("out_for_delivery", "clerk_rider")).status, 200);
  const current = () => call(`/orders/${orderId}`, { subject: "clerk_client" });
  const submit = (proofFileId, route = "final_online") => post(`/orders/${orderId}/payments/${route}/submit`, "clerk_client", { method: "qr_manual", reference: "FINAL-123", ...(proofFileId === undefined ? {} : { proofFileId }) });
  const before = (await current()).body.order;
  assert.deepEqual(before.productionItems[0].measurement, { widthMilli: 2000, heightMilli: 3000, unit: "ft" });
  assert.equal(before.productionItems[0].mockupFileId, "file_mock");
  const blocked = await post(`/dispatch/${orderId}/delivery`, "clerk_rider");
  assert.equal(blocked.body.error, "final_payment_not_confirmed");
  await database.transaction(async () => {
    const store = await loadStore(database);
    const original = store.files.find((file) => file.fileId === "file_qr");
    for (const [fileId, ownerId, state] of [["receipt_final", "user_client", "ready"], ["receipt_foreign", "supplier_b", "ready"], ["receipt_pending", "user_client", "pending_upload"]]) {
      store.files.push({ ...original, fileId, ownerId, state, objectKey: `${fileId}.jpg`, references: [] });
    }
    await saveStore(database, store);
  });
  for (const [fileId, status] of [["receipt_foreign", 404], ["file_art", 400], ["receipt_pending", 409], ["missing", 404]]) {
    assert.equal((await submit(fileId)).status, status);
    assert.deepEqual((await current()).body.order.payments, before.payments);
  }
  let response = await submit("receipt_final", "balance");
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.order.state, "out_for_delivery");
  assert.equal(response.body.order.payments.final_online.proofFileId, "receipt_final");
  assert.equal(response.body.order.payments.final_online.status, "pending_confirmation");
  assert.equal(response.body.order.payments.final_online.amountMinor, before.payments.final_online.amountMinor);
  assert.equal((await submit("receipt_final")).status, 409);
  for (const subject of ["clerk_supplier_a", "clerk_rider"]) {
    const projected = (await call(`/orders/${orderId}`, { subject })).body.order;
    assert.equal(projected.productionItems.length, 1);
    assert.equal(projected.payments.final_online.proofFileId, undefined);
    assert.equal((await call("/files/receipt_final", { subject })).status, 403);
    assert.equal((await call("/files/receipt_final/download-url", { subject })).status, 403);
    for (const fileId of ["file_art", "file_mock"]) assert.equal((await call(`/files/${fileId}`, { subject })).status, 200);
  }
  for (const subject of ["clerk_client", "clerk_ops"]) assert.equal((await call("/files/receipt_final", { subject })).status, 200);
  const stored = await loadStore(database);
  assert.deepEqual(stored.files.find((file) => file.fileId === "receipt_final").references, [{ type: "order", id: orderId, field: "payment:final_online:proof" }]);
  let inbox = (await call("/notifications", { subject: "clerk_client" })).body.notifications;
  assert.equal(inbox.find((row) => row.type === "order_in_production").eventState, "production");
  assert.equal(inbox.find((row) => row.type === "order_in_production").paymentAction.status, "pending_confirmation");
  assert.equal((await post(`/orders/${orderId}/payments/final_online/confirm`, "clerk_client")).status, 403);
  assert.equal((await post(`/dispatch/${orderId}/delivery`, "clerk_rider")).body.error, "final_payment_not_confirmed");
  assert.equal((await post(`/orders/${orderId}/payments/final_online/reject`, "clerk_ops", { reason: "Reference unreadable" })).status, 200);
  assert.equal((await current()).body.order.payments.final_online.proofFileId, null);
  inbox = (await call("/notifications", { subject: "clerk_client" })).body.notifications;
  assert.equal(inbox.find((row) => row.type === "order_out_for_delivery").paymentAction.status, "due");
  // Reference-only legacy clients retain their route contract; OCR never confirms money.
  assert.equal((await submit(undefined)).status, 200);
  assert.equal((await post(`/orders/${orderId}/payments/final_online/confirm`, "clerk_ops")).status, 200);
  assert.equal((await current()).body.order.payments.final_online.status, "confirmed");
  inbox = (await call("/notifications", { subject: "clerk_client" })).body.notifications;
  assert.equal(inbox.some((row) => row.paymentAction), false);
  assert.equal((await loadStore(database)).notifications.filter((row) => row.orderId === orderId && row.type === "rider_delivery_payment_cleared").length, 1);
});

/**
 * 100 percent upfront checkout (gridgo-api#66).
 *
 * One transfer and one confirmation carry the whole order: nothing is left to
 * owe at the door or the counter, the balance routes refuse because there is
 * no balance, and the shop's three stages are covered by that one payment.
 */
test("a paid-up-front order runs from one confirmation to a fully released payout", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const post = (path, subject, body = {}) => call(path, { method: "POST", subject, body });
  const transition = (state, subject = "clerk_supplier_a") => post(`/orders/${orderId}/transition`, subject, { state });
  const orderNow = async (subject = "clerk_ops") => (await call(`/orders/${orderId}`, { subject })).body.order;
  const release = (code) => post(`/orders/${orderId}/milestones/${code}/release`, "clerk_ops");

  const placed = await orderNow("clerk_client");
  assert.equal(placed.downpaymentPercent, 100);
  assert.equal(placed.payments.initial.amountMinor, placed.totalMinor);
  assert.equal(placed.payments.initial.label, "Full payment");
  assert.equal(placed.payments.final_online.amountMinor, 0);
  assert.equal(placed.payments.final_online.status, "not_required");
  const invoice = (await call(`/orders/${orderId}/invoice`, { subject: "clerk_client" })).body.invoice;
  assert.deepEqual(invoice.paymentPlan, { method: "qr_manual", downpaymentPercent: 100, downpaymentMinor: placed.totalMinor, balanceMinor: 0 });

  // Nobody can submit, confirm or reject a balance that does not exist, by
  // either route name.
  for (const route of ["final_online", "balance"]) {
    for (const [action, subject] of [["submit", "clerk_client"], ["confirm", "clerk_ops"], ["reject", "clerk_ops"]]) {
      const refused = await post(`/orders/${orderId}/payments/${route}/${action}`, subject, { method: "qr_manual", reference: "QR-BAL", reason: "x" });
      assert.equal(refused.status, 409, `${route}/${action}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.error, "balance_not_required");
    }
  }

  const confirmed = await post(`/orders/${orderId}/payments/initial/confirm`, "clerk_ops");
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.order.paymentStatus, "paid");
  assert.equal(confirmed.body.order.payments.final_online.status, "not_required");

  for (const [state, subject] of [["supplier_assigned", "clerk_ops"], ["payment_authorized"], ["production"]]) {
    const moved = await transition(state, subject);
    assert.equal(moved.status, 200, `${state}: ${JSON.stringify(moved.body)}`);
  }
  await attachProofDirectly(database, orderId, "production_started");
  await finishProductionAndReview(database, orderId, call);
  assert.equal((await release("production_started")).status, 200);
  const ready = await transition("ready_for_dispatch");
  assert.equal(ready.status, 200, JSON.stringify(ready.body));

  // The client is never asked for a balance along the way.
  const inbox = (await call("/notifications", { subject: "clerk_client" })).body.notifications;
  assert.equal(inbox.some((row) => row.paymentAction), false);

  // The door does not wait on a balance: it was paid at checkout.
  await dispatchAndDeliver({ call, database, orderId });

  // The collected principal already covers every stage, and the rider's
  // drop-off photo is the delivered proof.
  const deliveredRelease = await release("delivered");
  assert.equal(deliveredRelease.status, 200, JSON.stringify(deliveredRelease.body));
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders.find((row) => row.id === orderId).state = "completed";
    await saveStore(database, store);
  });
  assert.equal((await release("issue_window")).status, 200);

  const settled = await orderNow();
  assert.equal(settled.payoutMilestones.every((row) => row.status === "released"), true);
  assert.equal(
    settled.payoutMilestones.reduce((total, row) => total + row.amountMinor, 0),
    settled.supplierSubtotalMinor,
    "the shop ends up with exactly its own price",
  );
});

/**
 * An order placed on 75/25 before the change carries no `downpaymentPercent`.
 * It reads as 75 and keeps its balance step at the door, exactly as before.
 */
test("a legacy 75/25 order still needs its balance before delivery", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t, { downpaymentPercent: 75 });
  // Back to the business default, and the record back to its pre-snapshot shape.
  await database.transaction(async () => {
    const store = await loadStore(database);
    delete store.settings.downpaymentPercent;
    delete store.orders.find((row) => row.id === orderId).downpaymentPercent;
    await saveStore(database, store);
  });
  const post = (path, subject, body = {}) => call(path, { method: "POST", subject, body });
  const transition = (state, subject = "clerk_supplier_a") => post(`/orders/${orderId}/transition`, subject, { state });

  const placed = (await call(`/orders/${orderId}`, { subject: "clerk_client" })).body.order;
  assert.equal(placed.downpaymentPercent, 75);
  assert.equal(placed.payments.final_online.status, "not_submitted");
  assert.equal(placed.payments.initial.amountMinor + placed.payments.final_online.amountMinor, placed.totalMinor);
  assert.ok(placed.payments.final_online.amountMinor > 0);
  const invoice = (await call(`/orders/${orderId}/invoice`, { subject: "clerk_client" })).body.invoice;
  assert.equal(invoice.paymentPlan.downpaymentPercent, 75);

  const confirmed = await post(`/orders/${orderId}/payments/initial/confirm`, "clerk_ops");
  assert.equal(confirmed.body.order.paymentStatus, "initial_payment_confirmed");
  for (const [state, subject] of [["supplier_assigned", "clerk_ops"], ["payment_authorized"], ["production"], ["ready_for_dispatch"]]) {
    assert.equal((await transition(state, subject)).status, 200, state);
    if (state === "production") await finishProductionAndReview(database, orderId, call);
  }
  assert.equal((await post(`/dispatch/${orderId}/accept`, "clerk_rider")).status, 200);
  await completePickup(call, database, orderId);
  assert.equal((await transition("out_for_delivery", "clerk_rider")).status, 200);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.files.find((file) => file.fileId === "file_drop").references = [{ type: "order", id: orderId, field: "deliveryPhotoFileIds" }];
    await saveStore(database, store);
  });
  const handover = (await call(`/orders/${orderId}/handover`, { subject: "clerk_client" })).body.handover;
  const deliver = () => post(`/dispatch/${orderId}/delivery`, "clerk_rider", { evidenceType: "photo", evidenceFileId: "file_drop", otp: handover.otp });

  const blocked = await deliver();
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, "final_payment_not_confirmed");
  const submitted = await post(`/orders/${orderId}/payments/balance/submit`, "clerk_client", { method: "qr_manual", reference: "QR-BAL" });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal((await post(`/orders/${orderId}/payments/balance/confirm`, "clerk_ops")).status, 200);
  const delivered = await deliver();
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(delivered.body.order.paymentStatus, "paid");
});

/**
 * The split is a Super Admin setting on the existing versioned handshake. It
 * decides new checkouts only; every order keeps the split it was placed under.
 */
test("the downpayment setting switches new checkouts between 75 and 100 and validates", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  // A settings row written before the field existed reads as 100.
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: "user_super", clerkUserId: "clerk_super", email: "super@gridgo.test", name: "Super", role: "super_admin", createdAt: AT });
    store.userRoleMemberships.push({ userId: "user_super", role: "super_admin", createdAt: AT });
    delete store.settings.downpaymentPercent;
    await saveStore(database, store);
  });
  const instance = await startApi();
  t.after(async () => {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
  });
  const call = (pathname, options = {}) => request(instance.api, pathname, options);
  const patch = (body, subject = "clerk_super") => call("/settings", { method: "PATCH", subject, body });

  let current = await call("/settings", { subject: "clerk_client" });
  assert.equal(current.status, 200);
  assert.equal(current.body.settings.downpaymentPercent, 100);
  const version = current.body.version;

  assert.equal((await patch({ expectedVersion: version, reason: "Back to 75/25", downpaymentPercent: 75 }, "clerk_client")).status, 403);
  const opsDenied = await patch({ expectedVersion: version, reason: "Back to 75/25", downpaymentPercent: 75 }, "clerk_ops");
  assert.equal(opsDenied.status, 403);
  assert.equal(opsDenied.body.error, "forbidden");
  for (const bad of [50, 0, "75", 75.5, null]) {
    const invalid = await patch({ expectedVersion: version, reason: "Try", downpaymentPercent: bad });
    assert.equal(invalid.status, 400, `${JSON.stringify(bad)}: ${JSON.stringify(invalid.body)}`);
    assert.equal(invalid.body.error, "invalid_downpayment_percent");
  }
  const stale = await patch({ expectedVersion: version - 1, reason: "Back to 75/25", downpaymentPercent: 75 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "settings_version_conflict");

  // Another change leaves the split where it is.
  const unrelated = await patch({ expectedVersion: version, reason: "Longer window", issueWindowHours: 48 });
  assert.equal(unrelated.status, 200, JSON.stringify(unrelated.body));
  assert.equal(unrelated.body.settings.downpaymentPercent, 100);

  const toSeventyFive = await patch({ expectedVersion: unrelated.body.version, reason: "Back to 75/25", downpaymentPercent: 75 });
  assert.equal(toSeventyFive.status, 200, JSON.stringify(toSeventyFive.body));
  assert.equal(toSeventyFive.body.settings.downpaymentPercent, 75);
  current = await call("/settings", { subject: "clerk_client" });
  assert.equal(current.body.settings.downpaymentPercent, 75);

  const checkoutOne = async (reference, proofFileId = "file_qr") => {
    const cart = await call("/me/carts", {
      method: "POST", subject: "clerk_client",
      body: { fulfillmentMode: "delivery", defaultDropoff: { lat: 7.0731, lng: 125.6128, label: "Home" } },
    });
    const cartId = cart.body.cart.id;
    const added = await call(`/me/carts/${cartId}/lines`, {
      method: "POST", subject: "clerk_client",
      body: { catalogItemId: "item_supplier_a", optionIds: [], quantity: 1, artworkFileId: "file_art" },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const checkout = await call(`/me/carts/${cartId}/checkout`, {
      method: "POST", subject: "clerk_client",
      body: { payment: { method: "qr_manual", proofFileId, reference } },
    });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    return checkout.body.order;
  };

  const seventyFive = await checkoutOne("QR-75");
  assert.equal(seventyFive.downpaymentPercent, 75);
  assert.equal(seventyFive.paymentPlan.balanceStatus, "not_submitted");
  assert.ok(seventyFive.paymentPlan.balanceMinor > 0);

  const toHundred = await patch({ expectedVersion: toSeventyFive.body.version, reason: "Full payment", downpaymentPercent: 100 });
  assert.equal(toHundred.status, 200, JSON.stringify(toHundred.body));
  // Switching back never rewrites the order already placed on 75/25.
  const kept = (await call(`/orders/${seventyFive.id}`, { subject: "clerk_client" })).body.order;
  assert.equal(kept.downpaymentPercent, 75);
  assert.equal(kept.payments.final_online.amountMinor, seventyFive.paymentPlan.balanceMinor);
  assert.equal(kept.payments.final_online.status, "not_submitted");

  // The earlier checkout's proof is bound to that order, so upload another.
  await database.transaction(async () => {
    const store = await loadStore(database);
    const original = store.files.find((file) => file.fileId === "file_qr");
    store.files.push({ ...original, fileId: "file_qr_two", objectKey: "client/qr-two.jpg", references: [] });
    await saveStore(database, store);
  });
  const hundred = await checkoutOne("QR-100", "file_qr_two");
  assert.equal(hundred.downpaymentPercent, 100);
  assert.equal(hundred.paymentPlan.downpaymentMinor, hundred.totalMinor);
  assert.equal(hundred.paymentPlan.balanceMinor, 0);
  assert.equal(hundred.paymentPlan.balanceStatus, "not_required");
});

test("artwork link-check authenticates clients, rejects SSRF and limits each user", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  const instance = await startApi();
  t.after(async () => { instance.child.kill("SIGTERM"); await new Promise((resolve) => instance.child.once("exit", resolve)); });
  const check = (body, subject = "clerk_client") => request(instance.api, "/artwork/link-check", { method: "POST", subject, body });
  assert.equal((await check({ url: "https://localhost", formatCode: "other_link" }, null)).status, 401);
  assert.equal((await check({ url: "https://localhost", formatCode: "other_link" }, "clerk_supplier_a")).status, 403);
  for (const url of ["https://localhost", "https://10.1.2.3", "https://169.254.169.254/latest/meta-data", "https://[::1]"]) {
    const result = await check({ url, formatCode: "other_link" });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, "unsafe_artwork_url");
  }
  const invalid = await check({ url: "https://example.com", formatCode: "canva_link" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, "invalid_artwork_link");
  // Rejected checks consume the same budget, without making outbound requests.
  let last;
  for (let i = 0; i < 10; i++) last = await check({ url: "https://127.0.0.1", formatCode: "other_link" });
  assert.equal(last.status, 429);
  assert.equal(last.body.error, "artwork_link_rate_limited");
});

test("design links persist through PostgreSQL checkout and remain scoped to artwork readers", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const listing = store.catalogItems.find((item) => item.id === "item_supplier_a");
    for (const formatCode of ["canva_link", "google_drive", "dropbox", "we_transfer"]) store.supplierServiceFileFormats.push({ supplierServiceId: listing.supplierServiceId, formatCode });
    await saveStore(database, store);
  });
  const provider = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(readFileSync(new URL('./fixtures/artwork-check/page.pdf', import.meta.url))); });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)); });
  const instance = await startApi({ preload: './tests/helpers/artwork-link-transport.mjs', extraEnv: { ARTWORK_TEST_PORT: String(provider.address().port) } });
  t.after(async () => { instance.child.kill("SIGTERM"); await new Promise((resolve) => instance.child.once("exit", resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: "clerk_client", ...options });
  const artworkLinks = [
    { formatCode: "google_drive", url: "https://drive.google.com/file/d/ABC/view" },
    { formatCode: "dropbox", url: "https://www.dropbox.com/s/ABC/artwork.pdf" },
    { formatCode: "we_transfer", url: "https://we.tl/t-ABC" },
  ];
  const cartId = (await call("/me/carts", { method: "POST", body: { fulfillmentMode: "pickup" } })).body.cart.id;
  const add = await call(`/me/carts/${cartId}/lines`, { method: "POST", body: { catalogItemId: "item_supplier_a", optionIds: [], quantity: 1, artworkLinks } });
  assert.equal(add.status, 201, JSON.stringify(add.body) + instance.output());
  assert.deepEqual((await call(`/me/carts/${cartId}`)).body.cart.lines[0].artworkLinks, artworkLinks);
  const placed = await call(`/me/carts/${cartId}/checkout`, { method: "POST", body: { payment: { method: "qr_manual", proofFileId: "file_qr", reference: "DESIGN-LINK" } } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const orderId = placed.body.order.id;
  const reloaded = await loadStore(database);
  assert.deepEqual(reloaded.orderLineItems.find((line) => line.orderId === orderId).artworkLinks, artworkLinks);
  assert.equal((await call(`/orders/${orderId}`, { subject: "clerk_supplier_a" })).status, 403);
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops", body: {} });
  await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" } });
  for (const subject of ["clerk_client", "clerk_supplier_a", "clerk_ops"]) {
    const result = await call(`/orders/${orderId}`, { subject });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.order.productionItems[0].artworkLinks, artworkLinks);
  }
  const foreign = await call(`/orders/${orderId}`, { subject: "clerk_supplier_b" });
  assert.equal(foreign.status, 403);
  assert.equal(JSON.stringify(foreign.body).includes("canva.com"), false);
  assert.deepEqual((await call(`/orders/${orderId}/invoice`)).body.invoice.lines[0].artworkLinks, artworkLinks);
  await assert.rejects(database.query("UPDATE order_line_items SET artwork_links = '[]' WHERE order_id = $1", [orderId]), { code: "23514" });
});

test('HTTP short links check and persist canonical artwork outside the domain mutation lock', { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier_a', formatCode: 'canva_link' });
    await saveStore(database, store);
  });
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures/artwork-links/responses.json', import.meta.url)));
  const html = readFileSync(new URL('./fixtures/artwork-links/canva-public.html', import.meta.url));
  let reachedProvider;
  let releaseProvider;
  const providerReached = new Promise((resolve) => { reachedProvider = resolve; });
  const providerReleased = new Promise((resolve) => { releaseProvider = resolve; });
  let hold = false;
  const provider = http.createServer(async (req, res) => {
    if (hold) { reachedProvider(); await providerReleased; }
    const response = req.headers.host === 'canva.link' ? fixtures.short : fixtures.public;
    res.writeHead(response.status, response.headers);
    res.end(req.headers.host === 'canva.link' ? '' : html);
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { releaseProvider(); provider.closeAllConnections(); return new Promise((resolve) => provider.close(resolve)); });
  const instance = await startApi({ preload: './tests/helpers/artwork-link-transport.mjs', extraEnv: { ARTWORK_TEST_PORT: String(provider.address().port) } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise((resolve) => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const short = { formatCode: 'canva_link', url: 'https://canva.link/demo' };
  const checked = await call('/artwork/link-check', { method: 'POST', body: short });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.access, 'public_view');
  assert.equal(checked.body.url, fixtures.public.url);
  const cartId = (await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'pickup' } })).body.cart.id;
  hold = true;
  let adding;
  // Health does not wait for the startup lifecycle sweep. A nonblocking lock
  // probe can therefore observe that unrelated sweep, not this HTTP request.
  // Hold the lock ourselves: reaching the provider while it is held proves
  // the request resolves its short link before entering the mutation lock.
  await database.transaction(async () => {
    await database.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['gridgo-domain-mutation']);
    adding = call(`/me/carts/${cartId}/lines`, { method: 'POST', body: { catalogItemId: 'item_supplier_a', optionIds: [], quantity: 1, artworkLinks: [short] } });
    let timer;
    try {
      await Promise.race([
        providerReached,
        adding.then((result) => { throw new Error(`Cart returned before resolving its short link: ${JSON.stringify(result)}`); }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Provider must be reached while another transaction holds the domain lock')), 5000); }),
      ]);
    } finally { clearTimeout(timer); releaseProvider(); }
  });
  const added = await adding;
  assert.equal(added.status, 201, JSON.stringify(added.body) + instance.output());
  const canonical = [{ formatCode: 'canva_link', url: fixtures.public.url }];
  assert.deepEqual(added.body.cart.lines[0].artworkLinks, canonical);
  const patched = await call(`/me/carts/${cartId}/lines/${added.body.cart.lines[0].id}`, { method: 'PATCH', body: { artworkLinks: [{ ...short, formatCode: 'other_link' }] } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(patched.body.cart.lines[0].artworkLinks, canonical);
  const placed = await call(`/me/carts/${cartId}/checkout`, { method: 'POST', body: { payment: { method: 'qr_manual', proofFileId: 'file_qr', reference: 'CANVA-SHORT' } } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  assert.deepEqual(placed.body.invoice.lines[0].artworkLinks, canonical);
  assert.deepEqual((await loadStore(database)).orderLineItems[0].artworkLinks, canonical);
});

test("match tokens persist across requests, select another shop and keep deadline/payment assignment", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  const instance = await startApi();
  t.after(async () => {
    instance.child.kill("SIGTERM");
    await new Promise((resolve) => instance.child.once("exit", resolve));
  });
  const post = (path, body) => request(instance.api, path, { method: "POST", subject: "clerk_client", body });
  const deadline = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const dropoff = { lat: 7.0731, lng: 125.6128, label: "Home" };
  const match = await post("/me/matches", { subcategoryCode: "flyers", deadline, dropoff });
  assert.equal(match.status, 200, JSON.stringify(match.body));
  const listing = match.body.otherListings[0];
  assert.equal(listing.id, "item_supplier_b");
  assert.equal(listing.supplierId, undefined);
  assert.equal(listing.shopName, undefined);
  const selectionRows = (await database.query("SELECT * FROM client_match_selections")).rows;
  assert.equal(selectionRows.length, 2);
  const selected = selectionRows.find((row) => row.selection.catalogItemId === listing.id);
  assert.equal(selected.client_id, "user_client");
  assert.equal(selected.request_id, match.body.matchRequestId);
  const created = await post("/me/carts", { defaultDropoff: dropoff });
  const cartId = created.body.cart.id;
  const body = { selectToken: listing.selectToken, matchRequestId: match.body.matchRequestId, optionIds: [], quantity: 1, artworkFileId: "file_art" };
  const added = await post(`/me/carts/${cartId}/lines`, body);
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const persistedLine = (await database.query("SELECT supplier_id, match_deadline FROM client_cart_lines WHERE cart_id=$1", [cartId])).rows[0];
  assert.equal(persistedLine.supplier_id, "supplier_b");
  assert.equal(persistedLine.match_deadline, deadline);
  // The product deadline is revalidated at checkout after a change.
  await database.query("UPDATE client_cart_lines SET deadline = $1 WHERE cart_id = $2", [new Date(Date.now() + 1000).toISOString(), cartId]);
  const payment = { method: "qr_manual", proofFileId: "file_qr", reference: "OTHER-SHOP" };
  const late = await post(`/me/carts/${cartId}/checkout`, { payment });
  assert.equal(late.status, 409, JSON.stringify(late.body));
  assert.equal(late.body.error, "deadline_not_met");
  assert.equal(Number((await database.query("SELECT count(*) FROM orders")).rows[0].count), 0, "failed checkout rolls back");
  await database.query("UPDATE client_cart_lines SET deadline = $1 WHERE cart_id = $2", [deadline, cartId]);
  const placed = await post(`/me/carts/${cartId}/checkout`, { payment });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const order = (await loadStore(database)).orders.find((row) => row.id === placed.body.order.id);
  assert.equal(order.supplierId, "supplier_b");
  assert.equal(order.supplierSubtotalMinor, 20_000);
  assert.equal(order.serviceFeeMinor, 2_000);
  assert.equal(order.payoutPlanVersion, 2);
  const expires = selected.expires_at;
  await database.query("UPDATE client_match_selections SET expires_at = now() - interval '1 second' WHERE token_hash=$1", [selected.token_hash]);
  const another = (await post("/me/carts", {})).body.cart;
  const expired = await post(`/me/carts/${another.id}/lines`, body);
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error, "select_token_expired");
  assert.ok(expires);
});

test("multi-shop artwork lists and signed downloads enforce job ownership through the HTTP API", { skip: !DATABASE_URL }, async (t) => {
  // Mock only the object store's HEAD transport; authorization and URL signing are real.
  const storage = http.createServer((req, res) => {
    res.writeHead(req.method === "HEAD" ? 200 : 404, { "Content-Length": 10 });
    res.end();
  });
  await new Promise((resolve) => storage.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => storage.close(resolve)));
  const storageUrl = `http://127.0.0.1:${storage.address().port}`;
  const { call, database, orderId } = await placedOrder(t, {
    extraEnv: { MINIO_ENDPOINT: storageUrl, MINIO_PUBLIC_URL: storageUrl },
  });
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find((row) => row.id === orderId);
    order.state = "production";
    order.fileCheck.status = "passed";
    order.supplierId = null;
    order.riderId = "user_rider";
    const job = store.orderJobs.find((row) => row.orderId === orderId);
    job.riderId = "user_rider";
    job.state = "production";
    const line = store.orderLineItems.find((row) => row.orderId === orderId);
    store.orderJobs.push({ ...structuredClone(job), id: "job_second", supplierId: "supplier_b", riderId: "user_rider_second" });
    store.orderLineItems.push({ ...structuredClone(line), id: "line_second", jobId: "job_second", artworkFileId: "file_art_second", mockupFileId: "file_mock_second", sortOrder: 1 });
    for (const [sourceId, fileId, purpose] of [["file_art", "file_art_second", "artwork"], ["file_mock", "file_mock_second", "mockup"]]) {
      const source = store.files.find((row) => row.fileId === sourceId);
      store.files.push({ ...structuredClone(source), fileId, objectKey: `test/${fileId}`, references: [{ type: "order", id: orderId, field: `line:line_second:${purpose}` }] });
      const legacyId = `${sourceId}_legacy`;
      store.files.push({ ...structuredClone(source), fileId: legacyId, objectKey: `test/${legacyId}`, references: [{ type: "order", id: orderId, field: `${purpose}FileIds` }] });
      order[`${purpose}FileIds`] = [sourceId, fileId, legacyId];
    }
    for (const [sourceId, userId, subject] of [["user_ops", "user_super", "clerk_super"], ["user_rider", "user_rider_second", "clerk_rider_second"]]) {
      const source = store.users.find((row) => row.id === sourceId);
      const role = userId === "user_super" ? "super_admin" : "rider";
      store.users.push({ ...source, id: userId, clerkUserId: subject, email: `${userId}@example.test`, role });
      store.userRoleMemberships.push({ userId, role, createdAt: AT });
      if (role === "rider") {
        store.riderProfiles.push({ ...store.riderProfiles.find((row) => row.userId === sourceId), userId });
        store.approvalCases.push({ ...store.approvalCases.find((row) => row.userId === sourceId), id: "case_rider_second", userId });
      }
    }
    await saveStore(database, store);
  });
  const allFiles = ["file_art", "file_art_second", "file_art_legacy", "file_mock", "file_mock_second", "file_mock_legacy"];
  for (const [subject, ownFiles] of [
    ["clerk_supplier_a", ["file_art", "file_mock"]],
    ["clerk_supplier_b", ["file_art_second", "file_mock_second"]],
    ["clerk_rider", ["file_art", "file_mock"]],
    ["clerk_rider_second", ["file_art_second", "file_mock_second"]],
    ["clerk_client", allFiles], ["clerk_ops", allFiles], ["clerk_super", allFiles],
  ]) {
    // Order access still has one active rider; select that rider without changing job ownership.
    if (subject.startsWith("clerk_rider")) await database.query(
      "UPDATE orders SET rider_id = $2 WHERE id = $1", [orderId, subject === "clerk_rider" ? "user_rider" : "user_rider_second"],
    );
    for (const route of [`/orders/${orderId}`, "/orders"]) {
      const response = await call(route, { subject });
      assert.equal(response.status, 200, `${subject} ${route}: ${JSON.stringify(response.body)}`);
      const view = response.body.order || response.body.orders.find((row) => row.id === orderId);
      assert.ok(view, `${subject} can view the order`);
      assert.deepEqual(view.artworkFileIds, ownFiles.filter((id) => id.startsWith("file_art")), subject);
      assert.deepEqual(view.mockupFileIds, ownFiles.filter((id) => id.startsWith("file_mock")), subject);
    }
    for (const fileId of allFiles) for (const suffix of ["", "/download-url"]) {
      const response = await call(`/files/${fileId}${suffix}`, { subject });
      assert.equal(response.status, ownFiles.includes(fileId) ? 200 : 403, `${subject} ${fileId}${suffix}: ${JSON.stringify(response.body)}`);
      if (!ownFiles.includes(fileId)) assert.equal(response.body.error, "forbidden");
      else if (suffix) assert.match(response.body.url, /X-Amz-Signature=/);
    }
  }
  // A combined delivery grants this rider both assigned jobs, but not unattributed legacy files.
  await database.query("UPDATE order_jobs SET rider_id = 'user_rider' WHERE order_id = $1", [orderId]);
  await database.query("UPDATE orders SET rider_id = 'user_rider' WHERE id = $1", [orderId]);
  const combined = await call(`/orders/${orderId}`, { subject: "clerk_rider" });
  assert.deepEqual(combined.body.order.artworkFileIds, ["file_art", "file_art_second"]);
  assert.equal((await call("/files/file_art_second/download-url", { subject: "clerk_rider" })).status, 200);
  assert.equal((await call("/files/file_art_legacy/download-url", { subject: "clerk_rider" })).status, 403);
});

for (const [groupCount, fulfillmentMode, dateMode] of [[2, 'delivery'], [3, 'delivery'], [2, 'pickup'], [3, 'pickup'],
  [2, 'delivery', 'same-shop'], [2, 'pickup', 'same-shop'], [2, 'delivery', 'across-shops']]) {
  test(`multi-shop ${groupCount} ${fulfillmentMode} ${dateMode || 'single-date'} groups persist one payment and receipt, with independent payouts and refunds`, { skip: !DATABASE_URL }, async (t) => {
    const database = createDatabase({ DATABASE_URL });
    t.after(() => database.close());
    await fixture(database);
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.settings.downpaymentPercent = 75;
      store.settings.hubPickup.feeMinor = 2501;
      if (groupCount === 3) {
        const copy = (rows, key, from, to) => rows.push({ ...structuredClone(rows.find((row) => row[key] === from)), [key]: to });
        copy(store.users, 'id', 'supplier_b', 'supplier_c');
        Object.assign(store.users.at(-1), { clerkUserId: 'clerk_supplier_c', email: 'c@gridgo.test' });
        copy(store.userRoleMemberships, 'userId', 'supplier_b', 'supplier_c');
        copy(store.supplierProfiles, 'userId', 'supplier_b', 'supplier_c');
        copy(store.approvalCases, 'userId', 'supplier_b', 'supplier_c');
        store.approvalCases.at(-1).id = 'case_c';
        const service = store.supplierServices.find((row) => row.supplierId === 'supplier_b');
        store.supplierServices.push({ ...structuredClone(service), id: 'service_c', supplierId: 'supplier_c' });
        store.supplierServiceFileFormats.push({ supplierServiceId: 'service_c', formatCode: 'pdf' });
        store.files.push({ ...structuredClone(store.files.find((file) => file.fileId === 'photo_supplier_b')),
          fileId: 'photo_supplier_c', ownerId: 'supplier_c', objectKey: 'supplier_c/photo.jpg' });
        store.catalogItemPhotos.push({ catalogItemId: 'item_supplier_c', fileId: 'photo_supplier_c', sortOrder: 0, createdAt: AT });
        store.catalogItems.push({ ...structuredClone(store.catalogItems.find((row) => row.id === 'item_supplier_b')),
          id: 'item_supplier_c', supplierId: 'supplier_c', supplierServiceId: 'service_c' });
      }
      store.files.push({ fileId: 'file_refund_qr', ownerId: 'user_client', purpose: 'refund_qr', state: 'ready',
        originalFilename: 'destination.png', declaredContentType: 'image/png', detectedContentType: 'image/png',
        objectKey: 'client/refund.png', size: 100, createdAt: AT, references: [] });
      await saveStore(database, store);
    });
    const instance = await startApi();
    t.after(async () => { instance.child.kill('SIGTERM'); await new Promise((resolve) => instance.child.once('exit', resolve)); });
    const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
    const post = (pathname, body = {}, subject = 'clerk_ops') => call(pathname, { method: 'POST', subject, body });
    const deadline = new Date(Date.now() + 90 * 86400000).toISOString();
    const created = await post('/me/carts', { fulfillmentMode, deadline,
      defaultDropoff: { lat: 7.08, lng: 125.62, label: 'Destination' } }, 'clerk_client');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const cartId = created.body.cart.id;
    for (const [index, suffix] of (dateMode === 'same-shop' ? ['a', 'a'] : ['a', 'b', 'c'].slice(0, groupCount)).entries()) {
      const lineDate = new Date(Date.parse(deadline) + index * 86400000).toISOString();
      // The later product at the same shop is delivered separately, so it is its own group.
      const separate = dateMode === 'same-shop' && index > 0 ? { separateDelivery: true } : {};
      let selection = {};
      if (fulfillmentMode === 'pickup') {
        const match = await post('/me/matches', { subcategoryCode: 'flyers', cartId, fulfillmentMode, ...separate, ...(dateMode ? { deadline: lineDate } : {}) }, 'clerk_client');
        assert.equal(match.status, 200, JSON.stringify(match.body));
        const listing = [...match.body.listings, ...match.body.otherListings].find(row => row.id === `item_supplier_${suffix}`);
        assert.ok(listing, JSON.stringify(match.body));
        selection = { selectToken: listing.selectToken, matchRequestId: match.body.matchRequestId };
      }
      const added = await post(`/me/carts/${cartId}/lines`, { catalogItemId: `item_supplier_${suffix}`, quantity: 1, optionIds: [], artworkFileId: 'file_art', ...selection, ...separate, ...(dateMode ? { deadline: lineDate } : {}) }, 'clerk_client');
      assert.equal(added.status, 201, JSON.stringify(added.body));
    }
    // A failure in a later group must roll back earlier groups and file bindings.
    await database.transaction(async () => {
      const store = await loadStore(database);
      const tooSoon = new Date(Date.now() + 2 * 86400000).toISOString();
      store.carts.find((cart) => cart.id === cartId).deadline = tooSoon;
      for (const line of store.cartLines.filter(line => line.cartId === cartId && line.deadline)) line.deadline = tooSoon;
      const service = store.supplierServices.find((row) => row.supplierId === (dateMode === 'same-shop' ? 'supplier_a' : 'supplier_b'));
      service.turnaroundHours = 500;
      service.standardTurnaroundHours = 500;
      await saveStore(database, store);
    });
    const late = await post(`/me/carts/${cartId}/checkout`, { payment: { method: 'qr_manual', reference: 'TOO-LATE', proofFileId: 'file_qr' } }, 'clerk_client');
    assert.equal(late.body.error, 'deadline_not_met', JSON.stringify(late.body));
    assert.equal(Number((await database.query('SELECT count(*) FROM orders')).rows[0].count), 0);
    assert.equal(Number((await database.query('SELECT count(*) FROM order_invoices')).rows[0].count), 0);
    await database.transaction(async () => {
      const store = await loadStore(database);
      const cart = store.carts.find((row) => row.id === cartId);
      assert.equal(cart.state, 'draft');
      cart.deadline = deadline;
      for (const [index, line] of store.cartLines.filter(line => line.cartId === cartId).entries()) {
        if (line.deadline) line.deadline = new Date(Date.parse(deadline) + (dateMode ? index : 0) * 86400000).toISOString();
      }
      const service = store.supplierServices.find((row) => row.supplierId === (dateMode === 'same-shop' ? 'supplier_a' : 'supplier_b'));
      service.turnaroundHours = 24;
      service.standardTurnaroundHours = 24;
      await saveStore(database, store);
    });
    const before = (await call(`/me/carts/${cartId}`)).body.cart;
    const secondLine = before.lines[1].id;
    assert.equal((await call(`/me/carts/${cartId}/lines/${secondLine}`, { method: 'PATCH', body: { artworkFileId: null } })).status, 200);
    const missing = await post(`/me/carts/${cartId}/checkout`, { payment: { method: 'qr_manual', reference: 'MISSING-ART', proofFileId: 'file_qr' } }, 'clerk_client');
    assert.equal(missing.body.error, 'artwork_required');
    assert.equal(Number((await database.query('SELECT count(*) FROM orders')).rows[0].count), 0);
    assert.equal((await call(`/me/carts/${cartId}/lines/${secondLine}`, { method: 'PATCH', body: { artworkFileId: 'file_art' } })).status, 200);
    const placed = await post(`/me/carts/${cartId}/checkout`, { payment: { method: 'qr_manual', reference: 'BASKET-ONE', proofFileId: 'file_qr' } }, 'clerk_client');
    assert.equal(placed.status, 201, `${JSON.stringify(placed.body)}\n${instance.output()}`);
    const { basket, invoice } = placed.body;
    const [first, second] = basket.groups.map((group) => group.orderId);
    assert.equal(basket.groups.length, groupCount);
    if (dateMode) {
      const dates = [deadline, new Date(Date.parse(deadline) + 86400000).toISOString()];
      assert.equal(basket.deadline, null);
      assert.deepEqual(basket.groups.map(group => group.deadline), dates);
      assert.deepEqual(invoice.groups.map(group => group.deadline), dates);
      const persistedDates = await loadStore(database);
      assert.deepEqual(persistedDates.cartLines.filter(line => line.cartId === cartId).map(line => line.deadline), dates);
      for (const [index, group] of basket.groups.entries()) {
        assert.equal(persistedDates.orders.find(order => order.id === group.orderId).deadline, dates[index]);
        assert.equal(persistedDates.orderJobs.find(job => job.orderId === group.orderId).deadline, dates[index]);
      }
      await assert.rejects(database.query("UPDATE orders SET data=jsonb_set(data,'{deadline}',to_jsonb('2030-01-01'::text)) WHERE id=$1", [first]), /group deadline is immutable/);
    }
    assert.equal(basket.totalMinor, before.clientQuote.totalMinor);
    assert.equal((await call(`/orders/${first}`, { subject: 'clerk_supplier_a' })).status, 403);
    const expectedPickup = groupCount === 2 ? [1251, 1250] : [834, 834, 833];
    if (fulfillmentMode === 'pickup') {
      assert.equal(basket.pickupFeeMinor, 2501);
      assert.equal(invoice.pickupFeeMinor, 2501);
      assert.deepEqual(before.groups.map(group => group.pickupFeeMinor), expectedPickup);
      assert.deepEqual(basket.groups.map(group => group.pickupFeeMinor), expectedPickup);
      assert.deepEqual(invoice.groups.map(group => group.pickupFeeMinor), expectedPickup);
      const stored = await loadStore(database);
      assert.equal(stored.baskets[0].pickupFeeMinor, 2501);
      assert.deepEqual(stored.baskets[0].orderIds.map(id => stored.orders.find(order => order.id === id).pickupFeeMinor), expectedPickup);
      assert.ok(stored.orders.every(order => order.riderPayoutMinor === 0));
      assert.ok(stored.orderJobs.every(job => job.deliveryFeeMinor === 0));
      await assert.rejects(database.query('UPDATE order_baskets SET pickup_fee_minor=2502 WHERE id=$1', [basket.id]), /basket snapshot/);
      await database.transaction(async () => {
        const current = await loadStore(database);
        current.settings.hubPickup.feeMinor = 9000;
        await saveStore(database, current);
      });
      assert.equal((await call(`/baskets/${basket.id}`)).body.basket.pickupFeeMinor, 2501);
    }
    const intake = await loadStore(database);
    assert.equal(JSON.stringify(intake.orderInvoices).includes("downloadUrl"), false);
    assert.equal(intake.notifications.filter(row => row.type === 'ops_job_needs_qa' && row.userId === 'user_ops').length, groupCount);
    assert.equal(basket.payment.amountMinor, invoice.totalMinor);
    assert.equal((await post(`/orders/${first}/payments/initial/confirm`)).body.error, 'basket_payment_required');
    assert.equal((await call(`/baskets/${basket.id}`, { subject: 'clerk_supplier_a' })).status, 403);
    assert.equal((await post(`/baskets/${basket.id}/payment/confirm`, {}, 'clerk_client')).status, 403);
    assert.equal((await post(`/baskets/${basket.id}/payment/reject`, { reason: 'Reference needs correction' })).status, 200);
    assert.equal((await post(`/baskets/${basket.id}/payment/submit`, { method: 'qr_manual', proofFileId: 'file_qr', reference: 'BASKET-CORRECTED' }, 'clerk_client')).status, 200);
    const confirmed = await post(`/baskets/${basket.id}/payment/confirm`);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.ok(confirmed.body.basket.groups.every((group) => group.state === 'needs_qa'));
    assert.equal((await post(`/baskets/${basket.id}/payment/confirm`)).status, 409);
    for (const group of basket.groups) {
      const receipt = await call(`/orders/${group.orderId}/invoice`);
      assertSameInvoiceSnapshot(receipt.body.invoice, invoice);
    }
    const ops = await call(`/baskets/${basket.id}`, { subject: 'clerk_ops' });
    assert.equal(ops.body.basket.groups[0].order.supplierId, 'supplier_a');
    assert.equal(ops.body.basket.groups[0].order.payoutMilestones.length, 3);
    const clientRead = await call(`/orders/${first}`);
    assert.equal(clientRead.body.order.supplierId, undefined);
    assert.equal(clientRead.body.order.payoutMilestones, undefined);
    for (const [state, actor] of [['supplier_assigned', 'clerk_ops'], ['payment_authorized', 'clerk_supplier_a'], ['production', 'clerk_supplier_a']]) {
      const moved = await post(`/orders/${first}/transition`, { state }, actor);
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
    }
    await attachProofDirectly(database, first, 'production_started');
    const released = await post(`/orders/${first}/milestones/production_started/release`);
    assert.equal(released.status, 200, JSON.stringify(released.body));
    let persisted = await loadStore(database);
    assert.equal(persisted.orders.find((order) => order.id === first).payoutMilestones[0].status, 'released');
    assert.ok(persisted.orders.find((order) => order.id === second).payoutMilestones.every((stage) => stage.status !== 'released'));
    assert.equal(persisted.orderInvoices.length, 1);
    assert.equal(persisted.baskets.length, 1);
    assert.equal(persisted.orders.reduce((sum, order) => sum + order.payments.initial.amountMinor, 0), basket.totalMinor);

    const refundCall = async (pathname, body, subject = 'clerk_ops') => {
      const response = await fetch(`${instance.api}${pathname}`, { method: 'POST',
        headers: { Authorization: `Bearer ${token(subject)}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(body) });
      const result = await response.json();
      assert.ok(response.ok, JSON.stringify(result));
      return result.refund;
    };
    if (groupCount === 2) {
      const assigned = await post(`/orders/${second}/transition`, { state: 'supplier_assigned' });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      assert.equal(assigned.body.order.shopAcceptance.workingMinutes, 60);
      const declined = await post(`/orders/${second}/decline`, { reason: 'Unable to fulfil this group' }, dateMode === 'same-shop' ? 'clerk_supplier_a' : 'clerk_supplier_b');
      assert.equal(declined.status, 200, JSON.stringify(declined.body));
      assert.equal((await loadStore(database)).orders.find((order) => order.id === first).state, 'production');
    }
    let refund = await refundCall(`/orders/${second}/refund-requests`, { kind: 'cancellation', reason: 'Cancel this group only',
      destination: { qrFileId: 'file_refund_qr', provider: 'other', accountName: 'Account holder', ownershipConfirmed: true } }, 'clerk_client');
    refund = await refundCall(`/refund-requests/${refund.id}/review`, { expectedVersion: refund.version,
      destinationVerified: true, reason: 'Destination verified' });
    const secondTotal = basket.groups[1].totalMinor;
    refund = await refundCall(`/refund-requests/${refund.id}/settle`, { expectedVersion: refund.version,
      shopEntitlementMinor: 0, riderEntitlementMinor: 0, totalMinor: secondTotal, workStopped: true,
      shopAgreement: 'No work performed', deliveryEvidence: 'No trip performed', reason: 'Full group refund' });
    assert.equal(refund.settlement.totalMinor, secondTotal);
    if (fulfillmentMode === 'pickup') assert.equal(refund.settlement.deliveryMinor, expectedPickup[1]);
    persisted = await loadStore(database);
    assert.equal(persisted.orders.find((order) => order.id === second).state, 'cancelled');
    assert.equal(persisted.orders.find((order) => order.id === first).state, 'production');
    assert.equal(persisted.orders.find((order) => order.id === first).payoutMilestones[0].status, 'released');
    assertSameInvoiceSnapshot((await call(`/baskets/${basket.id}/invoice`)).body.invoice, invoice);
    await assert.rejects(database.transaction(async () => {
      await database.query("UPDATE order_payments SET status='not_submitted' WHERE order_id=$1 AND code='initial'", [first]);
    }), /basket payment/);
  });
}
test('checkout checks links for released clients, refuses every failed or inconclusive verdict, and rolls back', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier_a', formatCode: 'canva_link' });
    await saveStore(database, store);
  });
  let mode = 'missing';
  let probes = 0;
  const provider = http.createServer((_req, res) => {
    probes++;
    if (mode === 'unreachable') { res.destroy(); return; }
    const status = { missing: 404, private: 401, challenged: 403, unknown: 200, passed: 200 }[mode];
    res.writeHead(status, { 'content-type': mode === 'passed' ? 'application/pdf' : 'text/html' });
    res.end(mode === 'passed' ? readFileSync(new URL('./fixtures/artwork-check/page.pdf', import.meta.url)) : '<html>Unavailable artwork</html>');
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)); });
  const instance = await startApi({ preload: './tests/helpers/artwork-link-transport.mjs', extraEnv: { ARTWORK_TEST_PORT: String(provider.address().port) } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const cartId = (await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'pickup' } })).body.cart.id;
  const links = [{ formatCode: 'canva_link', url: 'https://www.canva.com/design/ABC/view' }];
  const added = await call(`/me/carts/${cartId}/lines`, { method: 'POST', body: { catalogItemId: 'item_supplier_a', optionIds: [], quantity: 1, artworkFileId: 'file_art', artworkLinks: links } });
  assert.equal(added.status, 201);
  const checkout = () => call(`/me/carts/${cartId}/checkout`, { method: 'POST', body: { payment: { method: 'qr_manual', proofFileId: 'file_qr', reference: 'ARTWORK-GATE' }, artworkCheck: { ok: true } } });
  for (mode of ['missing', 'private', 'challenged', 'unknown', 'unreachable']) {
    if (mode === 'missing') {
      const check = await call('/artwork/link-check', { method: 'POST', body: links[0] });
      assert.equal(check.status, 200);
      assert.equal(check.body.ok, false);
      assert.match(check.body.message, /Make the link viewable by anyone with the link, then retry\.$/);
      assert.doesNotMatch(check.body.message, /or upload the file instead/i);
    }
    const result = await checkout();
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error, 'artwork_link_check_failed');
    assert.equal(result.body.lineId, added.body.cart.lines[0].id);
    assert.equal(result.body.field, 'artwork');
    assert.match(result.body.message, /viewable by anyone with the link/);
    assert.match(result.body.message, /upload the file instead/);
    const store = await loadStore(database);
    assert.equal(store.orders.length, 0);
    assert.equal(store.orderJobs.length, 0);
    assert.equal(store.orderInvoices.length, 0);
    assert.equal(store.notifications.length, 0);
    assert.equal(store.carts[0].state, 'draft');
    assert.deepEqual(store.files.find(f => f.fileId === 'file_qr').references, []);
  }
  const lineId = added.body.cart.lines[0].id;
  await call(`/me/carts/${cartId}/lines/${lineId}`, { method: 'PATCH', body: { artworkLinks: [], artworkFileId: 'file_art' } });
  // An existing upload without a verdict is explicit reupload guidance, never a silent QA order.
  for (const verdict of [undefined, { status: 'failed', reason: 'artwork_file_unreadable', message: 'The artwork could not be read. Export and upload it again.' }]) {
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.files.find(f => f.fileId === 'file_art').artworkCheck = verdict;
      await saveStore(database, store);
    });
    const result = await checkout();
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'artwork_file_check_failed');
    assert.equal(result.body.fileId, 'file_art');
    assert.match(result.body.message, /[Uu]pload/);
    assert.equal((await loadStore(database)).orders.length, 0);
  }
  await call(`/me/carts/${cartId}/lines/${lineId}`, { method: 'PATCH', body: { artworkFileId: null } });
  const empty = await checkout();
  assert.equal(empty.body.error, 'artwork_required');
  await call(`/me/carts/${cartId}/lines/${lineId}`, { method: 'PATCH', body: { artworkLinks: links } });
  mode = 'passed';
  const placed = await checkout();
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  assert.equal(placed.body.order.fileCheck.status, 'pending');
  assert.ok(probes >= 5, 'checks happen without a client call to link-check');
  const store = await loadStore(database);
  assert.equal(store.notifications.some(n => n.appRole === 'supplier'), false);
  assert.ok(store.notifications.some(n => n.appRole === 'ops_admin' && n.type === 'ops_job_needs_qa'));
});

test('checkout provider wait holds no domain lock and a concurrent artwork change invalidates the verdict', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier_a', formatCode: 'canva_link' });
    await saveStore(database, store);
  });
  let reached, release;
  const reachedProvider = new Promise(resolve => { reached = resolve; });
  const releasedProvider = new Promise(resolve => { release = resolve; });
  const provider = http.createServer(async (_req, res) => {
    reached(); await releasedProvider;
    res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(readFileSync(new URL('./fixtures/artwork-check/page.pdf', import.meta.url)));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)); });
  const instance = await startApi({ preload: './tests/helpers/artwork-link-transport.mjs', extraEnv: { ARTWORK_TEST_PORT: String(provider.address().port) } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const cartId = (await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'pickup' } })).body.cart.id;
  await call(`/me/carts/${cartId}/lines`, { method: 'POST', body: { catalogItemId: 'item_supplier_a', optionIds: [], quantity: 1, artworkLinks: [{ formatCode: 'canva_link', url: 'https://www.canva.com/design/ABC/view' }] } });
  const placing = call(`/me/carts/${cartId}/checkout`, { method: 'POST', body: { payment: { method: 'qr_manual', proofFileId: 'file_qr', reference: 'CONCURRENT-ARTWORK' } } });
  await Promise.race([reachedProvider, placing.then(result => { throw new Error(JSON.stringify(result)); })]);
  try {
    assert.equal((await database.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', ['gridgo-domain-mutation'])).rows[0].acquired, true);
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.cartLines[0].artworkLinks[0].url = 'https://www.canva.com/design/CHANGED/view';
      await saveStore(database, store);
    });
  } finally { release(); }
  const result = await placing;
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.error, 'artwork_check_required');
  assert.equal((await loadStore(database)).orders.length, 0);
});

test('artwork uploads persist their automatic verdict and checkout refuses a corrupted upload', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  const objects = new Map();
  const storage = http.createServer((req, res) => {
    if (req.url.includes('location')) { res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<LocationConstraint></LocationConstraint>'); return; }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => { objects.set(req.url, Buffer.concat(chunks)); res.writeHead(200, { ETag: '"fixture"' }); res.end(); });
      return;
    }
    res.writeHead(200, { 'Content-Length': objects.get(req.url)?.length || 0 }); res.end();
  });
  await new Promise(resolve => storage.listen(0, '127.0.0.1', resolve));
  t.after(() => { storage.closeAllConnections(); return new Promise(resolve => storage.close(resolve)); });
  const storageUrl = `http://127.0.0.1:${storage.address().port}`;
  const instance = await startApi({ extraEnv: { MINIO_ENDPOINT: storageUrl, MINIO_PUBLIC_URL: storageUrl } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const upload = async bytes => {
    const form = new FormData();
    form.set('purpose', 'artwork');
    form.set('file', new Blob([bytes], { type: 'application/pdf' }), 'design.pdf');
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await fetch(`${instance.api}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token('clerk_client')}` }, body: form });
      const body = await response.json();
      if (body.error === 'storage_initializing') {
        await new Promise(resolve => setTimeout(resolve, 25));
        continue;
      }
      assert.equal(response.status, 201, JSON.stringify(body) + instance.output());
      return body.file;
    }
    assert.fail(`Storage recovery did not finish: ${instance.output()}`);
  };
  const invalid = await upload(Buffer.from('%PDF-1.7 truncated'));
  assert.equal(invalid.artworkCheck.status, 'failed');
  assert.equal((await call(`/files/${invalid.fileId}`)).body.file.artworkCheck.status, 'failed');
  const cartId = (await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'pickup' } })).body.cart.id;
  const added = await call(`/me/carts/${cartId}/lines`, { method: 'POST', body: { catalogItemId: 'item_supplier_a', optionIds: [], quantity: 1, artworkFileId: invalid.fileId } });
  const checkout = () => call(`/me/carts/${cartId}/checkout`, { method: 'POST', body: { payment: { method: 'qr_manual', proofFileId: 'file_qr', reference: 'FILE-CHECK' } } });
  assert.equal((await checkout()).body.error, 'artwork_file_check_failed');
  const valid = await upload(readFileSync(new URL('./fixtures/artwork-check/page.pdf', import.meta.url)));
  assert.equal(valid.artworkCheck.status, 'passed');
  assert.equal((await loadStore(database)).files.find(file => file.fileId === valid.fileId).artworkCheck.status, 'passed');
  await call(`/me/carts/${cartId}/lines/${added.body.cart.lines[0].id}`, { method: 'PATCH', body: { artworkFileId: valid.fileId } });
  assert.equal((await checkout()).status, 201);
});

test("hub pickup settings are Super Admin-only and early choices survive PostgreSQL round trips", async (t) => {
  const database = createDatabase();
  await fixture(database);
  t.after(() => database.close());
  const { api, child } = await startApi();
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  });
  const patch = (body, subject = "clerk_ops") => request(api, "/settings", { method: "PATCH", subject, body });
  const initial = await request(api, "/settings", { subject: "clerk_client" });
  assert.equal(initial.body.settings.hubPickup.feeMinor, 0);
  assert.equal(initial.body.settings.hubPickup.schedule, null);
  assert.equal((await loadStore(database)).settings.hubPickup.schedule, null);
  const hubPickup = { feeMinor: 2500, schedule: { utcOffsetMinutes: 480,
    week: [1, 3, 5].map((weekday) => ({ weekday, opensMinute: 540, closesMinute: 1020 })), closures: [] } };
  for (const subject of ["clerk_client", "clerk_supplier_a", "clerk_rider", "clerk_ops"]) {
    assert.equal((await patch({ expectedVersion: initial.body.version, reason: "Configure pickup", hubPickup }, subject)).status, 403);
  }
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.userRoleMemberships.push({ userId: "user_ops", role: "super_admin", createdAt: AT });
    await saveStore(database, store);
  });
  for (const bad of [null, { feeMinor: -1, schedule: null }, { feeMinor: 1.5, schedule: null },
    { feeMinor: "0", schedule: null }, { feeMinor: Number.MAX_SAFE_INTEGER + 1, schedule: null },
    { feeMinor: 0, schedule: {} }]) {
    assert.equal((await patch({ expectedVersion: initial.body.version, reason: "Invalid pickup", hubPickup: bad })).status, 400);
  }
  assert.equal((await patch({ expectedVersion: initial.body.version - 1, reason: "Configure pickup", hubPickup })).body.error, "settings_version_conflict");
  assert.equal((await patch({ expectedVersion: initial.body.version, hubPickup })).body.error, "settings_reason_required");
  const configured = await patch({ expectedVersion: initial.body.version, reason: "Configure pickup", hubPickup });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  assert.equal(configured.body.settings.hubPickup.feeMinor, 2500);
  const unrelated = await patch({ expectedVersion: configured.body.version, reason: "Window update", issueWindowHours: 48 });
  assert.equal(unrelated.status, 200);
  assert.deepEqual(unrelated.body.settings.hubPickup, configured.body.settings.hubPickup);

  const post = (path, body) => request(api, path, { method: "POST", subject: "clerk_client", body });
  const orders = [];
  for (const fulfillmentMode of ["delivery", "pickup"]) {
    const dropoff = { lat: 7.28, lng: 125.62, label: "Recipient" };
    const match = await post("/me/matches", { subcategoryCode: "flyers", fulfillmentMode, dropoff });
    assert.equal(match.status, 200, JSON.stringify(match.body));
    const selected = match.body.listings[0];
    const created = await post("/me/carts", {});
    const cartId = created.body.cart.id;
    const added = await post(`/me/carts/${cartId}/lines`, {
      selectToken: selected.selectToken, matchRequestId: match.body.matchRequestId,
      optionIds: [], quantity: 1, artworkFileId: "file_art",
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const read = await request(api, `/me/carts/${cartId}`, { subject: "clerk_client" });
    assert.deepEqual(read.body.cart.requestFulfillment, match.body.requestFulfillment);
    const quote = await request(api, `/me/carts/${cartId}/quote`, { subject: "clerk_client" });
    assert.equal(quote.body.quote.deliveryFeeMinor, selected.deliveryFeeMinor);
    assert.equal(quote.body.quote.totalMinor, quote.body.quote.clientItemSubtotalMinor + quote.body.quote.deliveryFeeMinor);
    assert.equal(quote.body.quote.pickupFeeMinor, fulfillmentMode === "pickup" ? 2500 : undefined);
    for (const field of ["supplierSubtotalMinor", "shop", "shopName", "pickup"]) {
      assert.equal(Object.hasOwn(quote.body.quote, field), false, field);
    }
    const changed = await request(api, `/me/carts/${cartId}/fulfillment`, { method: "PUT", subject: "clerk_client",
      body: { fulfillmentMode: fulfillmentMode === "pickup" ? "delivery" : "pickup" } });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error, "request_fulfillment_locked");
    const checked = await post(`/me/carts/${cartId}/checkout`, { payment: {
      method: "qr_manual", proofFileId: fulfillmentMode === "pickup" ? "file_qr_2" : "file_qr", reference: `TEST-${fulfillmentMode}`,
    } });
    assert.equal(checked.status, 201, JSON.stringify(checked.body));
    assert.equal(checked.body.order.deliveryFeeMinor, selected.deliveryFeeMinor);
    assert.equal(checked.body.order.totalMinor, quote.body.quote.totalMinor);
    assert.equal(checked.body.invoice.clientItemSubtotalMinor, quote.body.quote.clientItemSubtotalMinor);
    orders.push(checked.body.order);
    const saved = await loadStore(database);
    const order = saved.orders.find((row) => row.id === checked.body.order.id);
    assert.deepEqual(order.requestFulfillment, match.body.requestFulfillment);
    assert.equal(order.totalMinor, order.supplierSubtotalMinor + order.serviceFeeMinor + order.deliveryFeeMinor);
    assert.equal(order.paymentAllocations.reduce((sum, row) => sum + row.amountMinor, 0), order.totalMinor);
    if (fulfillmentMode === "pickup") {
      assert.equal(order.pickupFeeMinor, 2500);
      assert.equal(order.riderPayoutMinor, 0);
      assert.equal(order.platformDeliveryShareMinor, 2500);
      const confirmed = await request(api, `/orders/${order.id}/payments/initial/confirm`, {
        method: "POST", subject: "clerk_ops", body: {},
      });
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      const assigned = await request(api, `/orders/${order.id}/transition`, {
        method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" },
      });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      assert.equal(assigned.body.order.pickupFeeMinor, 2500);
      await assert.rejects(database.query(`UPDATE orders SET data=jsonb_set(data,'{pickupFeeMinor}','3000') WHERE id=$1`, [order.id]),
        (error) => error.constraint === "orders_request_fulfillment_immutable");
    }
  }
  const changed = await patch({ expectedVersion: unrelated.body.version, reason: "Later fee", hubPickup: { ...hubPickup, feeMinor: 9000 } });
  assert.equal(changed.status, 200);
  const saved = await loadStore(database);
  assert.equal(saved.orders.find((row) => row.id === orders[1].id).pickupFeeMinor, 2500);
  assert.ok(saved.auditLog.some((row) => row.action === "settings.operational_update" && row.detail.current.hubPickup.feeMinor === 2500));
});

test('shop acceptance timeout is enforced by HTTP before the lifecycle sweep and cannot release payouts', { skip: !DATABASE_URL }, async (t) => {
  const { call, orderId, database } = await placedOrder(t);
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: 'POST', subject: 'clerk_ops', body: {} });
  const assignment = await call(`/orders/${orderId}/transition`, { method: 'POST', subject: 'clerk_ops', body: { state: 'supplier_assigned' } });
  assert.equal(assignment.status, 200);
  assert.equal(assignment.body.order.shopAcceptance.workingMinutes, 60);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders[0].shopAcceptance.deadlineAt = '2020-01-01T00:00:00.000Z';
    await saveStore(database, store);
  });
  const accept = await call(`/orders/${orderId}/transition`, { method: 'POST', subject: 'clerk_supplier_a', body: { state: 'payment_authorized' } });
  assert.equal(accept.status, 409, JSON.stringify(accept.body));
  assert.equal(accept.body.error, 'shop_acceptance_expired');
  const events = await call('/ops/shop-failures?supplierId=supplier_a', { subject: 'clerk_ops' });
  assert.equal(events.body.events[0].kind, 'timed_out');
  assert.equal(events.body.events[0].stage, 'supplier_assigned');
  assert.equal((await call('/ops/shop-failures', { subject: 'clerk_client' })).status, 403);
  const blocked = await call(`/orders/${orderId}/transition`, { method: 'POST', subject: 'clerk_ops', body: { state: 'supplier_assigned' } });
  assert.equal(blocked.body.error, 'shop_recovery_pending');
});

test('lifecycle sweep auto-declines once without a supplier request', { skip: !DATABASE_URL }, async (t) => {
  const { call, orderId, database } = await placedOrder(t, { extraEnv: { GRIDGO_LIFECYCLE_INTERVAL_MS: '1000' } });
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: 'POST', subject: 'clerk_ops', body: {} });
  await call(`/orders/${orderId}/transition`, { method: 'POST', subject: 'clerk_ops', body: { state: 'supplier_assigned' } });
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.orders[0].shopAcceptance.deadlineAt = '2020-01-01T00:00:00.000Z';
    await saveStore(database, store);
  });
  // Poll durable state while the isolated API's real lifecycle timer runs.
  for (let attempt = 0; attempt < 30; attempt++) {
    const store = await loadStore(database);
    if (store.orders[0].shopFailureEvents?.length) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal((await loadStore(database)).orders[0].shopFailureEvents.length, 1);
});

test('replacement preserves an applied original-shop penalty ledger and resets only unpaid stages', { skip: !DATABASE_URL }, async (t) => {
  const { assessProductionLapses } = await import('../src/production-penalties.js');
  const { call, orderId, database } = await placedOrder(t, { catalogItemId: 'item_supplier_b' });
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: 'POST', subject: 'clerk_ops', body: {} });
  await database.transaction(async () => {
    const store = await loadStore(database), order = store.orders[0];
    store.catalogItems.find((row) => row.id === 'item_supplier_a').name = store.orderLineItems[0].itemNameSnapshot;
    store.settings.productionPenalty.deductionsEnabled = true;
    order.fileCheck.status = 'passed';
    order.state = 'production'; order.readyBy = '2026-01-01T00:00:00.000Z';
    const createId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
    // Thu/Fri/Sat contribute 30 shop hours: enough for an unfinished severe lapse.
    assessProductionLapses(store, { at: '2026-01-05T00:00:00.000Z', createId });
    assessProductionLapses(store, { at: '2026-01-05T00:01:00.000Z', createId });
    await saveStore(database, store);
  });
  const before = (await loadStore(database)).productionLapses[0];
  assert.ok(before.deductionMinor > 0);
  const cancel = await call(`/orders/${orderId}/shop-cancel`, { method: 'POST', subject: 'clerk_supplier_b', body: { reason: 'Unable to finish' } });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const accept = await call(`/orders/${orderId}/shop-recovery/accept`, { method: 'POST', subject: 'clerk_client', body: { recoveryId: cancel.body.recovery.id } });
  assert.equal(accept.status, 200, JSON.stringify(accept.body));
  const store = await loadStore(database);
  assert.deepEqual(store.productionLapses[0], before);
  assert.ok(store.orders[0].payoutMilestones.every((row) => !row.productionDeductionMinor));
  assert.equal(store.orders[0].supplierId, 'supplier_a');
  assert.equal(store.orders[0].shopClock.supplierId, 'supplier_a');
  assert.equal(store.orderJobs[0].supplierId, 'supplier_a');
  await database.transaction(async () => {
    const current = await loadStore(database);
    current.orders[0].state = 'production';
    current.orders[0].readyBy = '2026-01-04T00:00:00.000Z';
    const createId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
    // Sunday is closed; Mon/Tue/Wed contribute another 30 shop hours.
    assessProductionLapses(current, { at: '2026-01-08T00:00:00.000Z', createId });
    assessProductionLapses(current, { at: '2026-01-08T00:01:00.000Z', createId });
    await saveStore(database, current);
  });
  const later = await loadStore(database);
  assert.equal(later.productionLapses.length, 2);
  assert.deepEqual(later.productionLapses.find((row) => row.supplierId === 'supplier_b'), before);
  assert.ok(later.productionLapses.find((row) => row.supplierId === 'supplier_a').deductionMinor > 0);
});

test("signed catalogue reads protect full shop details and quotes expose client amounts only", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase();
  t.after(() => database.close());
  await fixture(database);
  const { api, child } = await startApi();
  t.after(() => child.kill("SIGTERM"));
  for (const pathname of ["/ops/catalog/shops", "/ops/catalog/shops/supplier_a", "/ops/catalog/items/item_supplier_a", "/me/catalog-preview"]) {
    assert.equal((await request(api, pathname)).status, 401, pathname);
    assert.equal((await request(api, pathname, { subject: "clerk_client" })).status, 403, pathname);
  }
  for (const pathname of ["/ops/catalog/shops", "/ops/catalog/shops/supplier_a", "/ops/catalog/items/item_supplier_a"]) {
    assert.equal((await request(api, pathname, { subject: "clerk_supplier_a" })).status, 403);
    const ops = await request(api, pathname, { subject: "clerk_ops" });
    assert.equal(ops.status, 200, JSON.stringify(ops.body));
    if (ops.body.item) assert.equal(ops.body.item.basePriceMinor, 10000);
    else assert.ok((ops.body.shop || ops.body.shops[0]).shop.lat);
  }
  const preview = await request(api, "/me/catalog-preview", { subject: "clerk_supplier_a" });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.shop.supplierId, "supplier_a");
  assert.equal(preview.body.shop.services[0].items[0].basePriceMinor, 10000);
  const own = await request(api, "/me/catalog-items/item_supplier_a", { subject: "clerk_supplier_a" });
  assert.equal(own.body.item.basePriceMinor, 10000);
  const publicItem = await request(api, "/catalog/items/item_supplier_a");
  assert.equal(publicItem.body.item.clientBasePriceMinor, 11000);
  assert.equal(publicItem.body.item.basePriceMinor, 10000, "legacy fields survive phase one");
  const quoteInput = { catalogItemId: "item_supplier_a", quantity: 2 };
  assert.equal((await request(api, "/me/catalog-quotes", { method: "POST", body: quoteInput })).status, 401);
  assert.equal((await request(api, "/me/catalog-quotes", { method: "POST", subject: "clerk_supplier_a", body: quoteInput })).status, 403);
  const priced = await request(api, "/me/catalog-quotes", { method: "POST", subject: "clerk_client", body: quoteInput });
  assert.equal(priced.status, 200);
  assert.equal(priced.body.quote.clientLineSubtotalMinor, 22000);
  for (const field of ["basePriceMinor", "lineSubtotalMinor", "unitRateMinor", "shop", "shopName", "pickup", "supplierSubtotalMinor"]) {
    assert.equal(JSON.stringify(priced.body).includes(`"${field}"`), false, field);
  }
  const cart = (await request(api, "/me/carts", { method: "POST", subject: "clerk_client", body: {} })).body.cart;
  await request(api, `/me/carts/${cart.id}/lines`, {
    method: "POST", subject: "clerk_client", body: { ...quoteInput, optionIds: [] },
  });
  const quotePath = `/me/carts/${cart.id}/quote`;
  assert.equal((await request(api, quotePath)).status, 401);
  assert.equal((await request(api, quotePath, { subject: "clerk_supplier_a" })).status, 403);
  const previewQuote = await request(api, quotePath, {
    method: "POST", subject: "clerk_client", body: { fulfillmentMode: "pickup" },
  });
  assert.equal(previewQuote.body.quote.totalMinor, 22000);
  const savedCart = (await request(api, `/me/carts/${cart.id}`, { subject: "clerk_client" })).body.cart;
  assert.equal(savedCart.fulfillmentMode, "delivery");
  assert.equal(savedCart.clientQuote.totalMinor, null);
  assert.equal(Math.floor(savedCart.version / 2 ** 32), 2); // one edit, above the bits that name its amounts
});

for (const groupCount of [1, 2]) {
  test(`organization money HTTP persists ${groupCount} discounted group(s), statements and fee floor`, { skip: !DATABASE_URL }, async (t) => {
    const database = createDatabase({ DATABASE_URL });
    t.after(() => database.close());
    await fixture(database);
    await database.transaction(async () => {
      const store = await loadStore(database);
      Object.assign(store.users.find(row => row.id === 'user_client'), { accountType: 'organization', orgName: 'Organization fixture' });
      store.organizationAccounts = [{ userId: 'user_client', nameKey: 'organization fixture', schoolKey: 'test school',
        currentOfficer: { id: 'officer_original', fullName: 'Original Officer', verifiedAt: AT } }];
      store.approvalCases.push({ id: 'case_org', userId: 'user_client', kind: 'business_client', status: 'approved',
        version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
      store.users.find(row => row.id === 'user_ops').role = 'super_admin';
      store.userRoleMemberships.push({ userId: 'user_ops', role: 'super_admin', createdAt: AT });
      await saveStore(database, store);
    });
    const instance = await startApi();
    t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
    const call = (path, options = {}) => request(instance.api, path, { subject: 'clerk_client', ...options });
    const created = await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'delivery',
      deadline: new Date(Date.now() + 90 * 86400000).toISOString(), defaultDropoff: { lat: 7.08, lng: 125.62, label: 'Destination' } } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const cartId = created.body.cart.id;
    for (const suffix of ['a', 'b'].slice(0, groupCount)) {
      assert.equal((await call(`/me/carts/${cartId}/lines`, { method: 'POST', body: {
        catalogItemId: `item_supplier_${suffix}`, quantity: 1, optionIds: [], artworkFileId: 'file_art',
      } })).status, 201);
    }
    const checkout = await call(`/me/carts/${cartId}/checkout`, { method: 'POST', body: {
      payment: { method: 'qr_manual', reference: 'ORG-MONEY', proofFileId: 'file_qr' },
    } });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    assert.equal(checkout.body.invoice.organizationDiscountMinor, groupCount === 1 ? 500 : 1500);
    assert.ok(!JSON.stringify(checkout.body).includes('serviceFeeMinor'));
    let store = await loadStore(database);
    assert.deepEqual(store.orders.map(row => row.organizationDiscountMinor).sort((a,b) => a-b), groupCount === 1 ? [500] : [500, 1000]);
    const order = store.orders[0];
    await assert.rejects(database.query("UPDATE orders SET data=jsonb_set(data, '{organizationDiscountMinor}', '1') WHERE id=$1", [order.id]), { code: '23514' });
    await assert.rejects(database.query("UPDATE orders SET data=data - 'organizationDiscountMinor' WHERE id=$1", [order.id]), { code: '23514' });
    const settings = await call('/settings', { subject: 'clerk_ops' });
    for (const patch of [{ serviceFeeRateBps: 499 }, { organizationDiscountRateBps: 1001 }]) {
      const refused = await call('/settings', { method: 'PATCH', subject: 'clerk_ops', body: {
        expectedVersion: settings.body.version, reason: 'Validate fee coverage', ...patch,
      } });
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.equal(refused.body.error, 'organization_discount_exceeds_service_fee');
    }
    const closedAt = '2026-10-03T12:00:00.000Z';
    await database.transaction(async () => {
      store = await loadStore(database);
      for (const row of store.orders) {
        row.state = 'completed';
        row.timeline.push({ state: 'completed', at: closedAt, by: 'system' });
      }
      await saveStore(database, store);
    });
    await database.transaction(async () => {
      const current = await loadStore(database);
      current.approvalCases.find(row => row.id === 'case_org').status = 'pending';
      current.organizationAccounts[0].currentOfficer = { id: 'officer_new', fullName: 'Current Officer', verifiedAt: AT };
      await saveStore(database, current);
    });
    const statementPath = '/me/organization/statements?from=2026-10-01&to=2026-10-31';
    const report = await call(statementPath);
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.statement.orderCount, groupCount);
    assert.equal(report.body.statement.discountEarnedMinor, groupCount === 1 ? 500 : 1500);
    assert.equal(report.body.statement.totalSpendMinor, checkout.body.invoice.totalMinor);
    assert.equal(report.body.statement.orders[0].officerOfRecord, 'Original Officer');
    assert.equal((await call(statementPath, { subject: 'clerk_supplier_a' })).status, 403);
    assert.equal((await request(instance.api, statementPath)).status, 401);
    for (const format of ['csv', 'pdf']) {
      const response = await fetch(`${instance.api}${statementPath}&format=${format}`, { headers: { Authorization: `Bearer ${token('clerk_client')}` } });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-disposition'), /attachment/);
      assert.match(response.headers.get('cache-control'), /no-store/);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.length > 200);
      if (format === 'pdf') assert.equal(bytes.toString('ascii', 0, 5), '%PDF-');
      else assert.match(bytes.toString(), /Not a tax document/);
    }
    const dashboard = await call('/ops/organizations/user_client/statements?from=2026-10-01&to=2026-10-31', { subject: 'clerk_ops' });
    assert.deepEqual(dashboard.body, report.body);
    await database.query("UPDATE approval_cases SET status='suspended', suspension_reason='Verification review' WHERE id='case_org'");
    assert.equal((await call(statementPath)).status, 403);
  });
}

 test("document page ranges persist through cart, checkout and supplier reads", { skip: !DATABASE_URL }, async t => {
  const { call, database, orderId } = await placedOrder(t, { pageRange: "1-4, 4, 8" });
  const expected = { total: 30, range: "1-4, 8", printed: 5 };
  const store = await loadStore(database);
  assert.deepEqual(store.cartLines[0].documentPages, expected);
  assert.deepEqual(store.cartLines[0].measurement, { pages: 5 });
  assert.deepEqual(store.orderLineItems[0].documentPages, expected);
  assert.equal(store.orderLineItems[0].lineSubtotalMinor, 1500);
  assert.equal(store.orders[0].supplierPlatformPayoutMinor, 1500);
  assert.equal((await call(`/orders/${orderId}/payments/initial/confirm`, { method: "POST", subject: "clerk_ops" })).status, 200);
  assert.equal((await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "supplier_assigned" } })).status, 200);
  const job = await call(`/orders/${orderId}`, { subject: "clerk_supplier_a" });
  assert.equal(job.status, 200);
  assert.deepEqual(job.body.order.productionItems[0].documentPages, expected);
});

test('DOCX upload, PDF/DOCX listing override and per-page checkout retain inspected or entered counts', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    Object.assign(store.catalogItems.find(row => row.id === 'item_supplier_a'), { pricingUnit: 'per_page', basePriceMinor: 300 });
    store.catalogOptionGroups.push({ id: 'docx_size', catalogItemId: 'item_supplier_a', name: 'Size', kind: 'spec', required: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
    store.catalogOptions.push({ id: 'docx_a4', optionGroupId: 'docx_size', label: 'A4', priceModifierMinor: 0, active: true, sortOrder: 0, createdAt: AT, updatedAt: AT });
    await saveStore(database, store);
  });
  // Only object storage is simulated. HTTP auth, upload parsing, DB, listing
  // acceptance, pricing and checkout use the production paths.
  const objects = new Map();
  const storage = http.createServer((req, res) => {
    if (req.url.includes('location')) { res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<LocationConstraint></LocationConstraint>'); return; }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => { objects.set(req.url, Buffer.concat(chunks)); res.writeHead(200, { ETag: '"fixture"' }); res.end(); });
      return;
    }
    res.writeHead(200, { 'Content-Length': objects.get(req.url)?.length || 0 }); res.end();
  });
  await new Promise(resolve => storage.listen(0, '127.0.0.1', resolve));
  t.after(() => { storage.closeAllConnections(); return new Promise(resolve => storage.close(resolve)); });
  const storageUrl = `http://127.0.0.1:${storage.address().port}`;
  const instance = await startApi({ extraEnv: { MINIO_ENDPOINT: storageUrl, MINIO_PUBLIC_URL: storageUrl } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const configured = await call('/me/catalog-items/item_supplier_a/file-formats', {
    method: 'PUT', subject: 'clerk_supplier_a', body: { expectedVersion: 1, mode: 'override', formatCodes: ['pdf', 'docx'] },
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  const approved = await call('/ops/catalog-reviews/item_supplier_a/decision', { method: 'POST', subject: 'clerk_ops',
    body: { expectedVersion: configured.body.item.version, status: 'approved', photosUnbranded: true } });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const listing = (await call('/catalog/items/item_supplier_a')).body.item;
  assert.deepEqual(listing.acceptedFormats.map(row => row.code).sort(), ['docx', 'pdf']);
  const registry = await call('/accepted-file-formats');
  assert.equal(registry.body.formats.find(row => row.code === 'docx').uploadable, true);
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const upload = async (bytes, type = mime, name = 'document.docx', status = 201) => {
    const form = new FormData(); form.set('purpose', 'artwork');
    form.set('file', new Blob([bytes], { type }), name);
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await fetch(`${instance.api}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token('clerk_client')}` }, body: form });
      const body = await response.json();
      if (body.error === 'storage_initializing') { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    }
    assert.fail('Storage did not initialize');
  };
  const renamed = await upload(zip([['hello.txt', 'not Word']]), mime, 'renamed.docx', 415);
  assert.equal(renamed.error, 'invalid_file_type');
  const valid = (await upload(docx('7'))).file;
  const unknown = (await upload(docx(null), 'application/octet-stream')).file;
  const jpeg = (await upload(readFileSync(new URL('./fixtures/artwork-check/pixel.jpg', import.meta.url)), 'image/jpeg', 'photo.jpg')).file;
  assert.equal(jpeg.artworkCheck.status, 'passed', 'JPEG refusal must come from listing acceptance, not unreadable bytes');
  assert.equal(valid.artworkCheck.status, 'passed');
  assert.equal(valid.detected.pageCount, 7);
  assert.equal(unknown.artworkCheck.status, 'passed');
  assert.equal(unknown.detected.pageCount, null);
  for (const [file, pages, range, expected] of [
    [valid, 99, '2-4', { total: 7, range: '2-4', printed: 3 }],
    [unknown, 9, '2-4', { total: 9, range: '2-4', printed: 3 }],
  ]) {
    const cartId = (await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'pickup' } })).body.cart.id;
    const lineBody = { catalogItemId: 'item_supplier_a', optionIds: ['docx_a4'], quantity: 2 };
    const add = body => call(`/me/carts/${cartId}/lines`, { method: 'POST', body: { ...lineBody, ...body } });
    assert.equal((await add({ artworkFileId: jpeg.fileId })).body.error, 'artwork_file_format_not_accepted');
    const added = await add({ artworkFileId: file.fileId, measurement: { pages }, pageRange: range });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const lineId = added.body.cart.lines[0].id;
    assert.deepEqual(added.body.cart.lines[0].documentPages, expected);
    const patch = body => call(`/me/carts/${cartId}/lines/${lineId}`, { method: 'PATCH', body });
    assert.equal((await patch({ artworkFileId: jpeg.fileId })).body.error, 'artwork_file_format_not_accepted');
    assert.deepEqual((await patch({ quantity: 3 })).body.cart.lines[0].documentPages, expected);
    if (file === unknown) {
      await patch({ artworkFileId: valid.fileId });
      const replaced = await patch({ artworkFileId: unknown.fileId });
      assert.equal(replaced.body.cart.lines[0].documentPages, null, 'replacement cannot inherit another file count');
      for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal((await patch({ measurement: { pages: invalid } })).status, 400);
      }
      assert.deepEqual((await patch({ measurement: { pages }, pageRange: range })).body.cart.lines[0].documentPages, expected);
    }
    const place = () => call(`/me/carts/${cartId}/checkout`, { method: 'POST', body: {
      payment: { method: 'qr_manual', proofFileId: file === unknown ? 'file_qr_2' : 'file_qr', reference: `DOCX-${file.fileId}` },
    } });
    // A previously saved cart also has to pass the current listing gate.
    await database.transaction(async () => {
      const store = await loadStore(database);
      store.cartLines.find(row => row.id === lineId).artworkFileId = jpeg.fileId;
      await saveStore(database, store);
    });
    assert.equal((await place()).body.error, 'artwork_file_format_not_accepted');
    await patch({ artworkFileId: file.fileId, measurement: { pages }, pageRange: range });
    const checkout = await place();
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    const persisted = (await loadStore(database)).orderLineItems.find(row => row.artworkFileId === file.fileId);
    assert.deepEqual(persisted.documentPages, expected);
    assert.deepEqual(persisted.measurement, { pages: 3 });
    assert.equal(persisted.lineSubtotalMinor, 2700, 'three copies of three selected pages at PHP 3');
    assert.deepEqual(persisted.acceptedFormatCodesSnapshot.sort(), ['docx', 'pdf']);
  }
});

test('outside-hours checkout exposes its review estimate and payment confirmation remains available', { skip: !DATABASE_URL }, async t => {
  const { database, call, orderId } = await placedOrder(t);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.userRoleMemberships.push({ userId: 'user_ops', role: 'super_admin', createdAt: AT });
    await saveStore(database, store);
  });
  const before = await loadStore(database);
  const original = before.orders.find(row => row.id === orderId);
  assert.equal(original.operatingClock.version, 1);
  assert.ok(original.reviewSchedule.reviewCompletesAt);
  const today = new Date(Date.now() + 480 * 60000).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const settings = (await call('/settings', { subject: 'clerk_ops' })).body;
  const closed = await call('/settings', { method: 'PATCH', subject: 'clerk_ops', body: {
    expectedVersion: settings.version, reason: 'Close for staff training',
    operatingHours: { ...settings.settings.operatingHours, schedule: { ...settings.settings.operatingHours.schedule,
      closures: [{ startDay: today, endDay: tomorrow }] } },
  } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const cart = await call('/me/carts', { method: 'POST', subject: 'clerk_client', body: { fulfillmentMode: 'pickup' } });
  const added = await call(`/me/carts/${cart.body.cart.id}/lines`, { method: 'POST', subject: 'clerk_client', body: {
    catalogItemId: 'item_supplier_a', optionIds: [], quantity: 1, artworkFileId: 'file_art',
  } });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.cart.checkoutNotice.code, 'outside_operating_hours');
  assert.equal(added.body.cart.checkoutNotice.readyBy, added.body.cart.groups[0].readyBy);
  const checkout = await call(`/me/carts/${cart.body.cart.id}/checkout`, { method: 'POST', subject: 'clerk_client', body: {
    payment: { method: 'qr_manual', proofFileId: 'file_qr_2', reference: 'CLOSED-OFFICE' },
  } });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
  assert.equal(checkout.body.order.review.label, 'Waiting for review');
  assert.equal(checkout.body.order.review.isOpenNow, false);
  assert.equal(checkout.body.order.review.reviewDelayed, true);
  assert.equal(checkout.body.order.readyBy, added.body.cart.groups[0].readyBy);
  assert.equal(checkout.body.order.operatingClock, undefined);
  const confirm = await call(`/orders/${checkout.body.order.id}/payments/initial/confirm`, { method: 'POST', subject: 'clerk_ops', body: {} });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  const manual = await call(`/orders/${checkout.body.order.id}/transition`, { method: 'POST', subject: 'clerk_ops', body: { state: 'supplier_assigned' } });
  assert.equal(manual.body.error, 'outside_operating_hours');
  const after = (await loadStore(database)).orders.find(row => row.id === orderId);
  assert.equal(after.promiseBy, original.promiseBy);
  assert.deepEqual(after.operatingClock, original.operatingClock);
});

test('artwork previews persist PDF renditions, defer Word, authorize reads, retry failures and lazily render legacy files', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL }); t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: 'preview_admin', clerkUserId: 'clerk_preview_admin', email: 'preview-admin@gridgo.test', name: 'Admin', role: 'super_admin', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'preview_admin', role: 'super_admin', createdAt: AT });
    await saveStore(database, store);
  });
  const objects = new Map(), writes = [];
  let releaseFirstRender;
  const firstRenderBarrier = new Promise(resolve => { releaseFirstRender = resolve; });
  t.after(releaseFirstRender);
  const storage = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://storage');
    if (url.searchParams.has('location')) { res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<LocationConstraint></LocationConstraint>'); return; }
    if (req.method === 'PUT') {
      const chunks = []; req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => { objects.set(url.pathname, Buffer.concat(chunks)); writes.push(url.pathname); res.writeHead(200, { ETag: '"fixture"' }); res.end(); }); return;
    }
    if (req.method === 'DELETE') { objects.delete(url.pathname); res.writeHead(204); res.end(); return; }
    if (['/gridgo-uploads/', '/gridgo-uploads'].includes(url.pathname)) { res.writeHead(200); res.end(); return; }
    const bytes = objects.get(url.pathname);
    if (!bytes) { res.writeHead(404); res.end(); return; }
    // Colour analysis and the preview worker each read the stored original.
    if (req.method === 'GET' && url.pathname.endsWith('.pdf')) {
      await firstRenderBarrier;
    }
    res.writeHead(200, { 'Content-Length': bytes.length }); res.end(req.method === 'HEAD' ? undefined : bytes);
  });
  await new Promise(resolve => storage.listen(0, '127.0.0.1', resolve));
  t.after(() => { storage.closeAllConnections(); return new Promise(resolve => storage.close(resolve)); });
  const storageUrl = `http://127.0.0.1:${storage.address().port}`;
  const instance = await startApi({ extraEnv: { MINIO_ENDPOINT: storageUrl, MINIO_PUBLIC_URL: storageUrl,
    NOTIFICATION_HEARTBEAT_MS: '100' } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const upload = async (bytes, type, name, expectedStatus = 201) => {
    const form = new FormData(); form.set('purpose', 'artwork'); form.set('file', new Blob([bytes], { type }), name);
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await fetch(`${instance.api}/files`, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { Authorization: `Bearer ${token('clerk_client')}` }, body: form });
      const body = await response.json();
      if (body.error === 'storage_initializing') { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
      assert.equal(response.status, expectedStatus, JSON.stringify(body)); return expectedStatus === 201 ? body.file : body;
    }
    assert.fail('Storage did not initialize');
  };
  const expectedWrites = [];
  for (const [bytes, type, name] of [
    [previewPdf(), 'application/pdf', 'two-pages.pdf'],
    [readFileSync(new URL('./fixtures/artwork-check/pixel.jpg', import.meta.url)), 'image/jpeg', 'art.jpg'],
  ]) {
    const file = await upload(bytes, type, name);
    assert.equal(file.state, 'ready');
    assert.equal(file.preview.status, type === 'application/pdf' ? 'pending' : 'ready', JSON.stringify(file));
    assert.ok(!JSON.stringify(file).includes('objectKey'));
    const record = (await loadStore(database)).files.find(row => row.fileId === file.fileId);
    const original = `/gridgo-uploads/${record.objectKey}`;
    const rendition = `${original}.preview-v1.png`;
    expectedWrites.push(original);
    assert.deepEqual(writes, expectedWrites);
    let refresh;
    if (type === 'application/pdf') {
      const stream = await fetch(`${instance.api}/notifications/stream`, {
        headers: { Authorization: `Bearer ${token('clerk_client')}` }, signal: AbortSignal.timeout(10_000),
      });
      assert.equal(stream.status, 200);
      const metadata = await call(`/files/${file.fileId}`);
      assert.equal(metadata.body.file.preview.status, 'pending');
      refresh = (async () => {
        const reader = stream.body.getReader();
        const want = `"resource":"files","id":"${file.fileId}"`;
        const decoder = new TextDecoder();
        let data = '';
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) assert.fail('Expected preview invalidation');
            data += decoder.decode(next.value, { stream: true });
            if (data.includes(want)) return;
          }
        } finally { await reader.cancel(); }
      })();
    }
    releaseFirstRender();
    const signed = await call(file.preview.downloadUrlPath);
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    const rendered = Buffer.from(await (await fetch(signed.body.url)).arrayBuffer());
    if (type !== 'image/jpeg') assert.equal(rendered.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    else assert.deepEqual(rendered, bytes);
    if (type === 'application/pdf') expectedWrites.push(rendition);
    assert.deepEqual(writes, expectedWrites);
    if (refresh) await refresh;
    assert.equal((await call(file.preview.downloadUrlPath)).status, 200);
    assert.deepEqual(writes, expectedWrites, 'cached reads never reconvert');
    assert.equal((await call(file.preview.downloadUrlPath, { subject: 'clerk_supplier_b' })).status, 403);
    assert.equal((await call(file.preview.retryPath, { method: 'POST', subject: 'clerk_supplier_b', body: {} })).status, 403);
    assert.equal((await call(file.preview.downloadUrlPath, { subject: undefined })).status, 401);
    assert.deepEqual(writes, expectedWrites, 'denied requests never render');
    if (type === 'application/pdf') {
      // Legacy row: no cached metadata, the original already exists in MinIO.
      await database.transaction(async () => {
        const store = await loadStore(database); delete store.files.find(row => row.fileId === file.fileId).preview;
        await saveStore(database, store);
      });
      objects.delete(rendition);
      const lazy = await Promise.all([call(file.preview.downloadUrlPath), call(file.preview.downloadUrlPath)]);
      assert.ok(lazy.every(result => result.status === 200), JSON.stringify(lazy));
      expectedWrites.push(rendition);
      assert.deepEqual(writes, expectedWrites, 'concurrent legacy reads render once');
      objects.delete(rendition);
      assert.equal((await call(file.preview.downloadUrlPath)).body.error, 'storage_object_missing');
      // Advance the bounded retry interval without slowing the suite.
      await database.transaction(async () => {
        const store = await loadStore(database); store.files.find(row => row.fileId === file.fileId).preview.attemptedAt = AT;
        await saveStore(database, store);
      });
      assert.equal((await call(file.preview.retryPath, { method: 'POST', body: {} })).status, 200);
      expectedWrites.push(rendition);
      assert.deepEqual(writes, expectedWrites, 'retry restores the missing rendition once');
      const deleted = await call(`/files/${file.fileId}`, { method: 'DELETE', subject: 'clerk_preview_admin', body: { reason: 'Preview deletion regression test' } });
      assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
      assert.ok(!objects.has(original));
      assert.ok(!objects.has(rendition));
      assert.equal((await call(file.preview.downloadUrlPath)).status, 404);
    }
  }
  for (const [type, name] of [
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'art.docx'],
  ]) {
    const bytes = docx(null), count = writes.length;
    const word = await upload(bytes, type, name);
    assert.equal(writes.length, count + 1, 'Word upload writes only the original');
    assert.equal(word.preview.status, 'unsupported');
    assert.equal(word.preview.error, 'preview_word_not_available');
    for (const [pathname, method] of [[word.preview.downloadUrlPath, 'GET'], [word.preview.retryPath, 'POST']]) {
      const response = await call(pathname, { method, ...(method === 'POST' ? { body: {} } : {}) });
      assert.equal(response.status, 422);
      assert.equal(response.body.error, 'preview_word_not_available');
      assert.equal(response.body.message, 'Preview not available for Word files yet - open the original');
      assert.equal((await call(pathname, { method, subject: 'clerk_supplier_b' })).status, 403);
      assert.equal((await call(pathname, { method, subject: undefined })).status, 401);
    }
    assert.equal(writes.length, count + 1, 'Word reads and Retry never generate a rendition');
    const original = await call(`/files/${word.fileId}/download-url`);
    assert.equal(original.status, 200);
    assert.deepEqual(Buffer.from(await (await fetch(original.body.url)).arrayBuffer()), bytes);
  }
  // Filename/declared MIME cannot opt Word bytes into the PDF renderer.
  const writesBeforeMismatch = writes.length;
  const disguised = await upload(docx(null), 'application/pdf', 'disguised.pdf', 415);
  assert.equal(disguised.error, 'invalid_file_type');
  assert.equal(disguised.reason, 'file_type_mismatch');
  assert.equal(writes.length, writesBeforeMismatch, 'disguised Word is rejected before storing or rendering');
  const broken = await upload(Buffer.from('%PDF-1.4 broken\n%%EOF'), 'application/pdf', 'broken.pdf');
  assert.equal(broken.preview.status, 'pending');
  const settleUntil = Date.now() + 15_000;
  while ((await call(`/files/${broken.fileId}`)).body.file.preview.status === 'pending' && Date.now() < settleUntil) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await call(`/files/${broken.fileId}`)).body.file.preview.status, 'failed');
  assert.equal((await call(`/files/${broken.fileId}/download-url`)).status, 200, 'original remains available');
  assert.equal((await call(broken.preview.retryPath, { method: 'POST', body: {} })).status, 429);
  assert.equal((await call(`/files/${broken.fileId}/preview-failure`, { method: 'POST', body: { reason: 'image_load_failed' } })).status, 200);
  assert.equal((await call(`/files/${broken.fileId}/preview-failure`, { method: 'POST', body: { reason: 'arbitrary private text' } })).status, 400);
  assert.match(instance.output(), /artwork_preview_failed.*preview_rasterization_failed/);
  assert.match(instance.output(), /artwork_preview_failed.*storage_object_missing/);
  assert.match(instance.output(), /artwork_preview_failed.*client_read.*image_load_failed/);
});

test('bracket settings preview, staff privacy, compare-and-swap and scheduled changes are audited', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL }); t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id:'user_super',clerkUserId:'clerk_super',email:'super@gridgo.test',name:'Super',role:'super_admin',createdAt:AT });
    store.userRoleMemberships.push({userId:'user_super',role:'super_admin',createdAt:AT});
    await saveStore(database,store);
  });
  const instance = await startApi();
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit',resolve)); });
  const call = (path,subject,method='GET',body) => request(instance.api,path,{subject,method,body});
  const current = (await call('/settings','clerk_super')).body;
  const brackets = [{upToMinor:200000,rateBps:4500},{upToMinor:2000000,rateBps:2500},{upToMinor:null,rateBps:1500}];
  const body = {expectedVersion:current.version,reason:'Bracket rollout',serviceFeeBrackets:brackets};
  assert.equal((await call('/settings','clerk_ops','PATCH',body)).status,403);
  assert.equal((await call('/settings/service-fee/preview','clerk_client','POST',body)).status,403);
  const preview = await call('/settings/service-fee/preview','clerk_ops','POST',body);
  assert.equal(preview.status,200,JSON.stringify(preview.body));
  assert.deepEqual(preview.body.examples.map(row=>row.next.grossServiceFeeMinor),[22500,89955,90000,165000,540000,990000]);
  assert.equal((await call('/settings','clerk_client')).body.settings.serviceFeeSchedule,undefined);
  const effectiveFrom = new Date(Date.now()+86400000).toISOString();
  const patch = await call('/settings','clerk_super','PATCH',{...body,serviceFeeEffectiveFrom:effectiveFrom});
  assert.equal(patch.status,200,JSON.stringify(patch.body));
  assert.equal(patch.body.version,current.version+1);
  assert.equal(patch.body.settings.scheduledServiceFee.effectiveFrom,effectiveFrom);
  assert.equal((await call('/settings','clerk_super','PATCH',body)).status,409);
  assert.equal((await call('/settings','clerk_super','PATCH',{...body,expectedVersion:patch.body.version,serviceFeeBrackets:[]})).status,400);
  const stored = await loadStore(database);
  assert.ok(stored.auditLog.some(row=>row.action==='settings.operational_update' && row.detail.current.scheduledServiceFee.effectiveFrom===effectiveFrom));
});

test('bracket checkout persists locked groups and immutable working, keeps client invoices private and refunds fee-based', { skip: !DATABASE_URL }, async t => {
  const database=createDatabase({DATABASE_URL});t.after(()=>database.close());
  await fixture(database,{brackets:true});
  const instance=await startApi();
  t.after(async()=>{instance.child.kill('SIGTERM');await new Promise(resolve=>instance.child.once('exit',resolve));});
  const call=(path,options={})=>request(instance.api,path,{subject:'clerk_client',...options});
  const created=await call('/me/carts',{method:'POST',body:{fulfillmentMode:'delivery',
    deadline:new Date(Date.now()+90*86400000).toISOString(),defaultDropoff:{lat:7.08,lng:125.62,label:'Destination'}}});
  const path=`/me/carts/${created.body.cart.id}`;
  for (const [shop,quantity] of [['a',50],['b',25]]) {
    const added=await call(`${path}/lines`,{method:'POST',body:{catalogItemId:`item_supplier_${shop}`,quantity,optionIds:[],artworkFileId:'file_art'}});
    assert.equal(added.status,201,JSON.stringify(added.body));
  }
  let stored=await loadStore(database);
  assert.ok(stored.cartLines.every(line=>line.serviceFeeSnapshot.schedule.version===2));
  // A subsequent settings update cannot alter either stored group schedule.
  await database.transaction(async()=>{stored.settings.serviceFeeSchedule.brackets=[{upToMinor:null,rateBps:1000}];await saveStore(database,stored);});
  const cart=await call(path);
  assert.deepEqual(cart.body.cart.groups.map(g=>g.clientItemSubtotalMinor),[665000,665000]);
  const checkout=await call(`${path}/checkout`,{method:'POST',body:{payment:{method:'qr_manual',reference:'BRACKETS',proofFileId:'file_qr'}}});
  assert.equal(checkout.status,201,JSON.stringify(checkout.body));
  for (const key of ['serviceFeeSchedule','serviceFeeWorking','serviceFeeMinor','grossServiceFeeMinor']) assert.equal(JSON.stringify(checkout.body).includes(`"${key}"`),false,key);
  assert.equal(checkout.body.invoice.clientItemSubtotalMinor,1330000);
  stored=await loadStore(database);
  assert.deepEqual(stored.orders.map(o=>o.grossServiceFeeMinor),[165000,165000]);
  const order=stored.orders[0];
  assert.equal(order.serviceFeeRateBps,null);
  assert.equal(order.serviceFeeWorking[1].amountMinor,75000);
  assert.equal(order.payoutMilestones.reduce((sum,m)=>sum+m.amountMinor,0),500000);
  const staff=await call(`/orders/${order.id}`,{subject:'clerk_ops'});
  assert.equal(staff.body.order.serviceFeeWorking[1].amountMinor,75000);
  const invoice=await call(`/baskets/${checkout.body.basket.id}/invoice`);
  assert.equal(invoice.body.invoice.clientItemSubtotalMinor,1330000);
  assert.equal(invoice.body.invoice.lines.reduce((sum,line)=>sum+line.clientAmountMinor,0),1330000);
  await assert.rejects(database.query("UPDATE orders SET data=jsonb_set(data,'{serviceFeeSchedule,brackets,0,rateBps}','1') WHERE id=$1",[order.id]),{code:'23514'});
  await assert.rejects(database.query("UPDATE orders SET data=data-'serviceFeeSchedule' WHERE id=$1",[order.id]),{code:'23514'});
});

test('multiple artwork attachments survive checkout with labels, order, checks and scoped downloads', { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  await database.transaction(async () => {
    const store = await loadStore(database);
    const original = store.files.find(file => file.fileId === 'file_art');
    for (const fileId of ['file_back', 'file_logo']) store.files.push({ ...structuredClone(original), fileId, objectKey: `client/${fileId}.pdf` });
    store.supplierServiceFileFormats.push({ supplierServiceId: 'service_supplier_a', formatCode: 'canva_link' });
    await saveStore(database, store);
  });
  let denied = false;
  const seen = new Set();
  const provider = http.createServer((req, res) => {
    seen.add(req.url);
    if (req.method === 'HEAD' && req.url.includes('/client/')) { res.writeHead(200, { 'Content-Length': 10 }); res.end(); return; }
    res.writeHead(denied && req.url.includes('BACK') ? 401 : 200, { 'content-type': 'application/pdf' });
    res.end(readFileSync(new URL('./fixtures/artwork-check/page.pdf', import.meta.url)));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)); });
  const storageUrl = `http://127.0.0.1:${provider.address().port}`;
  const instance = await startApi({ preload: './tests/helpers/artwork-link-transport.mjs', extraEnv: {
    ARTWORK_TEST_PORT: String(provider.address().port), MINIO_ENDPOINT: storageUrl, MINIO_PUBLIC_URL: storageUrl,
  } });
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const cartId = (await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'pickup' } })).body.cart.id;
  const attachments = [
    { kind: 'link', formatCode: 'canva_link', url: 'https://www.canva.com/design/FRONT/view', label: 'Front design' },
    { kind: 'file', fileId: 'file_art', label: 'Front' },
    { kind: 'file', fileId: 'file_back', label: 'Back' },
    { kind: 'link', formatCode: 'canva_link', url: 'https://www.canva.com/design/BACK/view', label: 'Back design' },
  ];
  const add = await call(`/me/carts/${cartId}/lines`, { method: 'POST', body: {
    catalogItemId: 'item_supplier_a', optionIds: [], quantity: 1, artworkAttachments: attachments,
  } });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  const line = add.body.cart.lines[0];
  const bare = entries => entries.map(({ downloadUrl, downloadUrlExpiresAt, ...entry }) => entry);
  assert.deepEqual(bare(line.artworkAttachments), attachments);
  assert.equal(line.artworkFileId, 'file_art');
  assert.equal(line.artworkPreviewFileId, 'file_art');
  const patch = body => call(`/me/carts/${cartId}/lines/${line.id}`, { method: 'PATCH', body });
  assert.deepEqual(bare((await call(`/me/carts/${cartId}`)).body.cart.lines[0].artworkAttachments), attachments);
  assert.equal((await patch({ artworkAttachments: Array(11).fill(attachments[1]) })).body.error, 'artwork_attachment_limit_exceeded');
  assert.equal((await patch({ artworkAttachments: [{ kind: 'file', fileId: 'file_qr' }] })).status, 409);
  const checkout = () => call(`/me/carts/${cartId}/checkout`, { method: 'POST', body: { payment: { method: 'qr_manual', proofFileId: 'file_qr', reference: 'MULTI-ART' } } });
  await patch({ artworkAttachments: [] });
  assert.equal((await checkout()).body.error, 'artwork_required');
  const ten = Array.from({ length: 10 }, (_, index) => ({ kind: 'file', fileId: 'file_art', label: `Part ${index + 1}` }));
  assert.equal((await patch({ artworkAttachments: ten })).status, 200);
  assert.deepEqual((await loadStore(database)).cartLines[0].artworkAttachments, ten);
  assert.equal((await patch({ artworkLinks: [{ formatCode: 'canva_link', url: 'https://www.canva.com/design/EXTRA/view' }] })).body.error, 'artwork_attachment_limit_exceeded');
  await assert.rejects(database.query("UPDATE client_cart_lines SET artwork_attachments = $1 WHERE id = $2", [JSON.stringify(Array(11).fill(ten[0])), line.id]), { code: '23514' });
  assert.equal((await patch({ artworkAttachments: attachments })).status, 200);
  denied = true;
  assert.equal((await checkout()).body.error, 'artwork_link_check_failed');
  assert.equal((await loadStore(database)).orders.length, 0);
  denied = false;
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.files.find(file => file.fileId === 'file_back').artworkCheck.status = 'failed';
    await saveStore(database, store);
  });
  assert.equal((await checkout()).body.error, 'artwork_file_check_failed');
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.files.find(file => file.fileId === 'file_back').artworkCheck.status = 'passed';
    await saveStore(database, store);
  });
  // Released app replaces only its primary upload; secondary files and links survive.
  const legacy = await patch({ artworkFileId: 'file_logo' });
  attachments[1].fileId = 'file_logo';
  assert.deepEqual(bare(legacy.body.cart.lines[0].artworkAttachments), attachments);
  const placed = await checkout();
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const orderId = placed.body.order.id;
  const store = await loadStore(database);
  assert.deepEqual(store.orderLineItems[0].artworkAttachments, attachments);
  assert.deepEqual(store.orderInvoices[0].snapshot.lines[0].artworkAttachments, attachments);
  assert.ok(seen.has('/design/FRONT/view') && seen.has('/design/BACK/view'));
  assert.equal((await call(`/orders/${orderId}`, { subject: 'clerk_supplier_a' })).status, 403);
  const pendingReview = await call(`/orders/${orderId}`, { subject: 'clerk_ops' });
  assert.deepEqual(bare(pendingReview.body.order.productionItems[0].artworkAttachments), attachments);
  assert.match(pendingReview.body.order.productionItems[0].artworkAttachments[2].downloadUrl, /X-Amz-Signature=/);
  await call(`/orders/${orderId}/payments/initial/confirm`, { method: 'POST', subject: 'clerk_ops', body: {} });
  await call(`/orders/${orderId}/transition`, { method: 'POST', subject: 'clerk_ops', body: { state: 'supplier_assigned' } });
  for (const subject of ['clerk_client', 'clerk_ops', 'clerk_supplier_a']) {
    const response = await call(`/orders/${orderId}`, { subject });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const actual = response.body.order.productionItems[0].artworkAttachments;
    assert.deepEqual(bare(actual), attachments);
    for (const attachment of actual.filter(entry => entry.kind === 'file')) {
      assert.match(attachment.downloadUrl, /X-Amz-Signature=/);
      const download = await call(`/files/${attachment.fileId}/download-url`, { subject });
      assert.equal(download.status, 200, JSON.stringify(download.body));
    }
  }
  const jobs = (await call('/jobs', { subject: 'clerk_supplier_a' })).body.jobs;
  assert.deepEqual(bare(jobs.find(order => order.id === orderId).productionItems[0].artworkAttachments), attachments);
  const invoice = (await call(`/orders/${orderId}/invoice`)).body.invoice;
  assert.deepEqual(bare(invoice.lines[0].artworkAttachments), attachments);
  assert.match(invoice.lines[0].artworkAttachments[2].downloadUrl, /X-Amz-Signature=/);
  assert.equal((await call('/files/file_back/download-url', { subject: 'clerk_supplier_b' })).status, 403);
  await assert.rejects(database.query("UPDATE order_line_items SET artwork_attachments = '[]' WHERE order_id = $1", [orderId]), { code: '23514' });
});

test('saved address deletion preserves an existing order and an open cart through checkout', { skip: !DATABASE_URL }, async t => {
  const { call, database, orderId, address } = await placedOrder(t);
  const client = { subject: 'clerk_client' };
  const addressId = address.body.address.id;
  const destination = { ...address.body.address.point, label: address.body.address.addressLine };
  const orderBefore = await call(`/orders/${orderId}`, client);
  const invoiceBefore = await call(`/orders/${orderId}/invoice`, client);
  const cart = await call('/me/carts', { ...client, method: 'POST', body: { fulfillmentMode: 'delivery', defaultDropoff: destination } });
  assert.equal(cart.status, 201);
  const cartId = cart.body.cart.id;
  const added = await call(`/me/carts/${cartId}/lines`, { ...client, method: 'POST', body: {
    catalogItemId: 'item_supplier_a', quantity: 1, optionIds: [], artworkFileId: 'file_art', dropoff: destination,
  } });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const cartBefore = await call(`/me/carts/${cartId}`, client);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: 'other_client', clerkUserId: 'clerk_other_client', email: 'other@example.test', name: 'Other client', role: 'client', accountType: 'individual', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'other_client', role: 'client', createdAt: AT });
    await saveStore(database, store);
  });
  const endpoint = `/me/addresses/${addressId}`;
  assert.equal((await call(endpoint, { method: 'DELETE' })).status, 401);
  assert.equal((await call(endpoint, { method: 'DELETE', subject: 'clerk_supplier_a' })).status, 403);
  const foreign = await call(endpoint, { method: 'DELETE', subject: 'clerk_other_client' });
  const missing = await call('/me/addresses/missing', { ...client, method: 'DELETE' });
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign.body, missing.body);
  const deleted = await call(endpoint, { ...client, method: 'DELETE' });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(deleted.body, { ok: true, defaultCleared: true });
  assert.deepEqual((await call('/me/addresses', client)).body, { addresses: [] });
  assert.equal((await call(endpoint, { ...client, method: 'DELETE' })).status, 404);
  const reuse = await call('/me/matches', { ...client, method: 'POST', body: { subcategoryCode: 'flyers', addressId } });
  assert.equal(reuse.status, 404);
  assert.equal(reuse.body.error, 'address_not_found');
  assert.deepEqual((await call(`/orders/${orderId}`, client)).body.order.dropoff, orderBefore.body.order.dropoff);
  assertSameInvoiceSnapshot((await call(`/orders/${orderId}/invoice`, client)).body.invoice, invoiceBefore.body.invoice);
  const cartAfter = await call(`/me/carts/${cartId}`, client);
  assert.deepEqual(cartAfter.body.cart.defaultDropoff, destination);
  assert.deepEqual(cartAfter.body.cart.lines[0].dropoff, cartBefore.body.cart.lines[0].dropoff);
  const checkout = await call(`/me/carts/${cartId}/checkout`, { ...client, method: 'POST', body: {
    payment: { method: 'qr_manual', proofFileId: 'file_qr_2', reference: 'ADDRESS-DELETE' },
  } });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
  assert.deepEqual(checkout.body.order.jobs[0].dropoff, destination);
  const persisted = await loadStore(database);
  assert.deepEqual(persisted.orders.find(row => row.id === checkout.body.order.id).dropoff, destination);
  assert.deepEqual(persisted.orders.find(row => row.id === orderId).dropoff, orderBefore.body.order.dropoff);
  const retained = persisted.clientAddresses.find(row => row.id === addressId);
  assert.ok(retained.deletedAt);
  assert.equal(retained.isDefault, false);
  assert.equal(persisted.auditLog.filter(row => row.action === 'client_address.delete' && row.entityId === addressId).length, 1);
});

test('Founding User five-step invite path through real checkout, payment, handover and survey HTTP', { skip: !DATABASE_URL }, async t => {
  const { call, database, orderId } = await placedOrder(t);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: 'tester_inviter', clerkUserId: 'clerk_inviter', email: 'inviter@gridgo.test', name: 'Inviter', role: 'client', accountType: 'individual', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'tester_inviter', role: 'client', createdAt: AT });
    await saveStore(database, store);
  });
  const post = async (path, subject, body = {}) => {
    const response = await call(path, { method: 'POST', subject, body });
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(response.body)}`); return response.body;
  };
  const progress = async () => (await call('/me/founding-tester', { subject: 'clerk_client' })).body.foundingTester;
  const code = (await post('/me/founding-tester/invite', 'clerk_inviter', { installationId: '00000000-0000-4000-8000-000000000001' })).invites.code;
  await post('/ops/tester-invites', 'clerk_ops', { code, email: 'client@gridgo.test' });
  assert.deepEqual((await progress()).missions, { added: true, placed: false, tracked: false, received: false, rated: false });
  await post(`/orders/${orderId}/payments/initial/confirm`, 'clerk_ops');
  assert.equal((await progress()).completedCount, 2);
  await post(`/orders/${orderId}/tester-tracking`, 'clerk_client', { installationId: '00000000-0000-4000-8000-000000000002' });
  assert.equal((await progress()).completedCount, 3);
  for (const [state, subject] of [['supplier_assigned', 'clerk_ops'], ['payment_authorized', 'clerk_supplier_a'], ['production', 'clerk_supplier_a']]) {
    await post(`/orders/${orderId}/transition`, subject, { state });
  }
  await finishProductionAndReview(database, orderId, call);
  await post(`/orders/${orderId}/transition`, 'clerk_supplier_a', { state: 'ready_for_dispatch' });
  await dispatchAndDeliver({ call, database, orderId });
  assert.equal((await progress()).completedCount, 4);
  await post(`/orders/${orderId}/survey`, 'clerk_client', { fulfillmentStars: 5, easeStars: 4, priceFeeling: 3 });
  const complete = await progress();
  assert.equal(complete.completedCount, 5); assert.equal(complete.label, 'Founding User');
  assert.equal(complete.reward.valueMinor, 1500);
  await post(`/orders/${orderId}/survey`, 'clerk_client', { fulfillmentStars: 5, easeStars: 4, priceFeeling: 3 });
  const stored = await loadStore(database);
  assert.equal(stored.vouchers.length, 3, 'one mission voucher and both referral vouchers, once');
  assert.equal(stored.testerRewards.filter(r => r.kind === 'referral' && r.status === 'issued').length, 1);
  const wallet = (await call('/me/vouchers?tab=all', { subject: 'clerk_inviter' })).body.vouchers;
  assert.deepEqual(wallet.map(v => v.name), ['Founding User invite reward']);
});

test('separate shop deliveries persist through PostgreSQL, read back on the targeted cart read, and are audited', { skip: !DATABASE_URL }, async t => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  const instance = await startApi();
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise(resolve => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const early = new Date(Date.now() + 30 * 86400000).toISOString();
  const late = new Date(Date.now() + 32 * 86400000).toISOString();
  const cart = (await call('/me/carts', { method: 'POST', body: { fulfillmentMode: 'pickup' } })).body.cart;
  const path = `/me/carts/${cart.id}`;
  for (const [catalogItemId, deadline] of [['item_supplier_a', early], ['item_supplier_a_brochures', late]]) {
    const added = await call(`${path}/lines`, { method: 'POST', body: { catalogItemId, deadline, quantity: 1, optionIds: [] } });
    assert.equal(added.status, 201, JSON.stringify(added.body));
  }
  const merged = (await call(path)).body.cart;
  assert.equal(merged.groups.length, 1);
  assert.equal(merged.groups[0].deadline, early);
  const split = `${path}/groups/${merged.groups[0].id}/deliveries`;
  for (const subject of ['clerk_supplier_a', 'clerk_ops']) {
    assert.equal((await call(split, { method: 'PUT', subject, body: { split: 'by_deadline' } })).status, 403);
  }
  const result = await call(split, { method: 'PUT', body: { split: 'by_deadline' } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.cart.groups.map(group => [group.deadline, group.deliveryNumber, group.shopDeliveryCount]), [[early, 1, 2], [late, 2, 2]]);
  const rows = (await database.query('SELECT id, delivery_key FROM client_cart_lines WHERE cart_id = $1 ORDER BY sort_order', [cart.id])).rows;
  assert.equal(rows[0].delivery_key, null);
  assert.match(rows[1].delivery_key, /^dlv_[0-9a-f]{12}$/);
  const audit = (await database.query("SELECT actor_id, entity_id, data FROM audit_log WHERE action = 'cart.deliveries_set'")).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_id, 'user_client');
  assert.equal(audit[0].entity_id, cart.id);
  assert.deepEqual(audit[0].data.detail.after, rows.map(row => [row.id]));
  const reread = (await call(path)).body.cart;
  assert.deepEqual(reread.groups.map(group => group.lineIds), rows.map(row => [row.id]));
  const combined = await call(split, { method: 'PUT', body: { split: 'none' } });
  assert.equal(combined.body.cart.groups.length, 1);
  assert.equal((await database.query('SELECT count(*)::int AS n FROM client_cart_lines WHERE cart_id = $1 AND delivery_key IS NOT NULL', [cart.id])).rows[0].n, 0);
});

// Operations cancels an order whose payment never came; a receipt waiting on a decision is
// never stranded on a closed order (docs/OPERATIONAL_MODEL_V2_API.md#staff-cancel-before-payment).
async function withSuperAdmin(database) {
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: "user_admin", clerkUserId: "clerk_admin", email: "admin@gridgo.test", name: "Admin", role: "super_admin", createdAt: AT });
    store.userRoleMemberships.push({ userId: "user_admin", role: "super_admin", createdAt: AT });
    await saveStore(database, store);
  });
}
const moneyRows = async (database, orderId) => (await database.query(
  "SELECT code, amount_minor::bigint AS amount, status FROM order_payments WHERE order_id=$1 ORDER BY code", [orderId])).rows;

test("Operations cannot cancel over a pending receipt, and can cancel once the receipt is rejected", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const as = (subject) => (path, body = {}) => call(path, { method: "POST", subject, body });
  const ops = as("clerk_ops");
  const cancel = (subject, body = { state: "cancelled", reason: "The client never paid" }) => as(subject)(`/orders/${orderId}/transition`, body);

  // The receipt from checkout is still waiting: decide it first.
  const waiting = await cancel("clerk_ops");
  assert.equal(waiting.status, 409, JSON.stringify(waiting.body));
  assert.equal(waiting.body.error, "payment_decision_pending");
  assert.equal(waiting.body.installment, "initial");
  assert.equal(waiting.body.basketId, null);
  assert.equal((await loadStore(database)).orders.find(row => row.id === orderId).state, "initial_payment_review");

  assert.equal((await ops(`/orders/${orderId}/payments/initial/reject`, { reason: "No matching transfer arrived" })).status, 200);
  const before = await moneyRows(database, orderId);
  assert.equal((await loadStore(database)).orders.find(row => row.id === orderId).state, "awaiting_initial_payment");

  // A reason is required; the client and the shop cannot use this cancel.
  const blank = await cancel("clerk_ops", { state: "cancelled", reason: "  " });
  assert.equal(blank.status, 400);
  assert.equal(blank.body.error, "cancellation_reason_required");
  for (const subject of ["clerk_client", "clerk_supplier_a", "clerk_rider"]) {
    const refused = await cancel(subject);
    assert.ok([403, 409].includes(refused.status), `${subject} ${JSON.stringify(refused.body)}`);
    assert.notEqual(refused.body.error, "payment_decision_pending");
  }

  const cancelled = await cancel("clerk_ops");
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.order.state, "cancelled");
  assert.equal(cancelled.body.order.cancellationReason, "The client never paid");
  const store = await loadStore(database);
  const order = store.orders.find(row => row.id === orderId);
  assert.equal(order.cancelledBy, "user_ops");
  // No money moves: the payment rows are exactly as the rejection left them.
  assert.deepEqual(await moneyRows(database, orderId), before);
  assert.equal(order.payments.initial.status, "not_submitted");
  const told = store.notifications.filter(row => row.userId === "user_client" && row.orderId === orderId && row.type === "order_cancelled");
  assert.equal(told.length, 1);
  assert.match(told[0].body, /Reason: The client never paid$/);
  // The shop never saw this unpaid order, so it is not told.
  assert.equal(store.notifications.some(row => row.userId === "supplier_a" && row.orderId === orderId && row.type === "shop_job_cancelled"), false);
  const audit = store.auditLog.filter(row => row.entityId === orderId && row.action === "order.transition" && row.after?.state === "cancelled");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId, "user_ops");
  assert.equal(audit[0].reason, "The client never paid");

  // Idempotent: a second cancel changes nothing.
  const again = await cancel("clerk_ops");
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "transition_not_allowed");
  // The closed order takes no new receipt and no decision.
  const late = await as("clerk_client")(`/orders/${orderId}/payments/initial/submit`, { method: "qr_manual", reference: "QR-LATE", proofFileId: "file_qr" });
  assert.equal(late.status, 409);
  assert.equal(late.body.error, "payment_order_cancelled");
  for (const decision of ["confirm", "reject"]) {
    const closed = await ops(`/orders/${orderId}/payments/initial/${decision}`, { reason: "Too late" });
    assert.equal(closed.status, 409, JSON.stringify(closed.body));
    assert.equal(closed.body.error, "payment_order_cancelled");
    assert.equal(closed.body.state, "cancelled");
  }
  assert.equal((await loadStore(database)).orders.find(row => row.id === orderId).state, "cancelled");
});

test("a receipt left pending on an already-cancelled order is refused with a code, not a server error", { skip: !DATABASE_URL }, async (t) => {
  // The shape a cancel from initial_payment_review left behind before this guard.
  const { call, database, orderId } = await placedOrder(t);
  await database.transaction(async () => {
    const store = await loadStore(database);
    Object.assign(store.orders.find(row => row.id === orderId), { state: "cancelled", cancelledAt: AT, cancelledBy: "user_ops", cancellationReason: "Duplicate order" });
    await saveStore(database, store);
  });
  for (const decision of ["confirm", "reject"]) {
    const closed = await call(`/orders/${orderId}/payments/initial/${decision}`, { method: "POST", subject: "clerk_ops", body: { reason: "No transfer" } });
    assert.equal(closed.status, 409, JSON.stringify(closed.body));
    assert.equal(closed.body.error, "payment_order_cancelled");
    assert.equal(closed.body.status, "pending_confirmation");
  }
  const order = (await loadStore(database)).orders.find(row => row.id === orderId);
  assert.equal(order.state, "cancelled");
  assert.equal(order.payments.initial.status, "pending_confirmation");
});

test("Operations and Super Admin cancel every unpaid state; a pending or confirmed payment refuses", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  await withSuperAdmin(database);
  assert.equal((await call(`/orders/${orderId}/payments/initial/reject`, { method: "POST", subject: "clerk_ops", body: { reason: "No transfer" } })).status, 200);
  const baseline = await loadStore(database);
  const original = structuredClone(baseline.orders.find(row => row.id === orderId));
  const reset = async (patch, payments) => database.transaction(async () => {
    const store = await loadStore(database);
    const index = store.orders.findIndex(row => row.id === orderId);
    store.orders[index] = { ...structuredClone(original), ...patch };
    if (payments) store.orders[index].payments.initial = { ...store.orders[index].payments.initial, ...payments };
    await saveStore(database, store);
  });
  const cases = [
    ["draft", "clerk_ops"], ["submitted", "clerk_admin"], ["awaiting_checkout", "clerk_ops"],
    ["awaiting_initial_payment", "clerk_admin"], ["awaiting_downpayment", "clerk_ops"], ["downpayment_review", "clerk_admin"],
  ];
  for (const [state, subject] of cases) {
    await reset({ state });
    const done = await call(`/orders/${orderId}/transition`, { method: "POST", subject, body: { state: "cancelled", reason: `Unpaid at ${state}` } });
    assert.equal(done.status, 200, `${state} ${JSON.stringify(done.body)}`);
    const order = (await loadStore(database)).orders.find(row => row.id === orderId);
    assert.equal(order.state, "cancelled");
    assert.equal(order.cancelledBy, subject === "clerk_ops" ? "user_ops" : "user_admin");
  }
  await reset({ state: "downpayment_review" }, { status: "pending_confirmation", reference: "DP-1", submittedAt: AT });
  const pending = await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "cancelled", reason: "Unpaid" } });
  assert.equal(pending.status, 409);
  assert.equal(pending.body.error, "payment_decision_pending");
  await reset({ state: "awaiting_initial_payment" }, { status: "confirmed", confirmedAt: AT, confirmedBy: "user_ops", confirmationSource: "manual_ops" });
  const paid = await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "cancelled", reason: "Unpaid" } });
  assert.equal(paid.status, 409, JSON.stringify(paid.body));
  assert.equal(paid.body.error, "payment_confirmed_refund_required");
});

test("a cancel racing a receipt or a confirmation never leaves a receipt pending on a cancelled order", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const post = (subject, path, body) => call(path, { method: "POST", subject, body });
  const cancel = () => post("clerk_ops", `/orders/${orderId}/transition`, { state: "cancelled", reason: "The client never paid" });
  const consistent = async () => {
    const order = (await loadStore(database)).orders.find(row => row.id === orderId);
    assert.ok(!(order.state === "cancelled" && order.payments.initial.status === "pending_confirmation"), JSON.stringify(order.payments.initial));
    return order;
  };
  // Cancel against a confirmation of the pending receipt.
  const [cancelled, confirmed] = await Promise.all([cancel(), post("clerk_ops", `/orders/${orderId}/payments/initial/confirm`, {})]);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  // Either the cancel saw the pending receipt, or it ran after the confirm through the paid-order cancel.
  assert.ok((cancelled.status === 409 && cancelled.body.error === "payment_decision_pending") || cancelled.status === 200, JSON.stringify(cancelled.body));
  await consistent();

  // Cancel against the client sending a receipt again after a rejection.
  const second = await placedOrder(t);
  const post2 = (subject, path, body) => second.call(path, { method: "POST", subject, body });
  assert.equal((await post2("clerk_ops", `/orders/${second.orderId}/payments/initial/reject`, { reason: "No transfer" })).status, 200);
  const [stop, resend] = await Promise.all([
    post2("clerk_ops", `/orders/${second.orderId}/transition`, { state: "cancelled", reason: "The client never paid" }),
    post2("clerk_client", `/orders/${second.orderId}/payments/initial/submit`, { method: "qr_manual", reference: "QR-AGAIN", proofFileId: "file_qr" }),
  ]);
  const order = (await loadStore(second.database)).orders.find(row => row.id === second.orderId);
  if (stop.status === 200) {
    assert.equal(resend.body.error, "payment_order_cancelled");
    assert.equal(order.state, "cancelled");
    assert.equal(order.payments.initial.status, "not_submitted");
  } else {
    assert.equal(stop.body.error, "payment_decision_pending");
    assert.equal(resend.status, 200, JSON.stringify(resend.body));
    assert.equal(order.state, "initial_payment_review");
  }
});

test("a pending balance receipt blocks the paid-order cancel until Operations decides it", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t, { downpaymentPercent: 75 });
  const post = (subject, path, body = {}) => call(path, { method: "POST", subject, body });
  assert.equal((await post("clerk_ops", `/orders/${orderId}/payments/initial/confirm`)).status, 200);
  assert.equal((await post("clerk_client", `/orders/${orderId}/payments/final_online/submit`, { method: "qr_manual", reference: "QR-BAL", proofFileId: "file_qr" })).status, 200);
  const cancel = () => post("clerk_ops", `/orders/${orderId}/transition`, { state: "cancelled", reason: "Client asked to stop" });
  const waiting = await cancel();
  assert.equal(waiting.status, 409);
  assert.equal(waiting.body.error, "payment_decision_pending");
  assert.equal(waiting.body.installment, "final_online");
  assert.equal((await post("clerk_ops", `/orders/${orderId}/payments/final_online/reject`, { reason: "No transfer" })).status, 200);
  // The existing paid-order cancel from quality check still works; a refund is filed separately.
  const cancelled = await cancel();
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.order.payments.initial.status, "confirmed");
  // Nothing is waiting any more, so there is nothing to decide.
  const closed = await post("clerk_ops", `/orders/${orderId}/payments/final_online/confirm`);
  assert.equal(closed.status, 409);
  assert.equal(closed.body.error, "payment_not_pending");
  assert.equal((await loadStore(database)).orders.find(row => row.id === orderId).state, "cancelled");
});

test("a basket group cannot be cancelled over the basket receipt; an unpaid group cancel closes the basket payment", { skip: !DATABASE_URL }, async (t) => {
  const database = createDatabase({ DATABASE_URL });
  t.after(() => database.close());
  await fixture(database);
  const instance = await startApi();
  t.after(async () => { instance.child.kill('SIGTERM'); await new Promise((resolve) => instance.child.once('exit', resolve)); });
  const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
  const post = (pathname, body = {}, subject = 'clerk_ops') => call(pathname, { method: 'POST', subject, body });
  const created = await post('/me/carts', { deadline: new Date(Date.now() + 90 * 86400000).toISOString(),
    defaultDropoff: { lat: 7.08, lng: 125.62, label: 'Destination' } }, 'clerk_client');
  const cartId = created.body.cart.id;
  for (const suffix of ['a', 'b']) {
    const added = await post(`/me/carts/${cartId}/lines`, { catalogItemId: `item_supplier_${suffix}`, quantity: 1, optionIds: [], artworkFileId: 'file_art' }, 'clerk_client');
    assert.equal(added.status, 201, JSON.stringify(added.body));
  }
  const placed = await post(`/me/carts/${cartId}/checkout`, { payment: { method: 'qr_manual', reference: 'BASKET-CANCEL', proofFileId: 'file_qr' } }, 'clerk_client');
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const { basket } = placed.body;
  const [first, second] = basket.groups.map(group => group.orderId);
  const cancel = (orderId) => post(`/orders/${orderId}/transition`, { state: 'cancelled', reason: 'The client never paid' });

  const waiting = await cancel(first);
  assert.equal(waiting.status, 409, JSON.stringify(waiting.body));
  assert.equal(waiting.body.error, 'payment_decision_pending');
  assert.equal(waiting.body.basketId, basket.id);
  assert.equal((await post(`/baskets/${basket.id}/payment/reject`, { reason: 'No matching transfer arrived' })).status, 200);

  assert.equal((await cancel(first)).status, 200);
  // One transfer still covers both groups, so it is no longer accepted.
  const resend = await post(`/baskets/${basket.id}/payment/submit`, { method: 'qr_manual', proofFileId: 'file_qr', reference: 'BASKET-AGAIN' }, 'clerk_client');
  assert.equal(resend.status, 409, JSON.stringify(resend.body));
  assert.equal(resend.body.error, 'basket_payment_unavailable');
  assert.equal((await cancel(second)).status, 200);
  const store = await loadStore(database);
  assert.deepEqual([first, second].map(id => store.orders.find(row => row.id === id).state), ['cancelled', 'cancelled']);
  assert.equal(store.baskets.find(row => row.id === basket.id).payment.status, 'not_submitted');
});

// Pinned pending a money decision (PR description): a basket group cancelled under its pending
// shared receipt before payment_decision_pending existed. New cancels cannot make this shape.
for (const decision of ['confirm', 'reject']) {
  test(`a basket ${decision} over a group cancelled before the guard keeps the group cancelled and applies to every group`, { skip: !DATABASE_URL }, async (t) => {
    const database = createDatabase({ DATABASE_URL });
    t.after(() => database.close());
    await fixture(database);
    const instance = await startApi();
    t.after(async () => { instance.child.kill('SIGTERM'); await new Promise((resolve) => instance.child.once('exit', resolve)); });
    const call = (pathname, options = {}) => request(instance.api, pathname, { subject: 'clerk_client', ...options });
    const post = (pathname, body = {}, subject = 'clerk_ops') => call(pathname, { method: 'POST', subject, body });
    const created = await post('/me/carts', { deadline: new Date(Date.now() + 90 * 86400000).toISOString(),
      defaultDropoff: { lat: 7.08, lng: 125.62, label: 'Destination' } }, 'clerk_client');
    const cartId = created.body.cart.id;
    for (const suffix of ['a', 'b']) {
      assert.equal((await post(`/me/carts/${cartId}/lines`, { catalogItemId: `item_supplier_${suffix}`, quantity: 1, optionIds: [], artworkFileId: 'file_art' }, 'clerk_client')).status, 201);
    }
    const placed = await post(`/me/carts/${cartId}/checkout`, { payment: { method: 'qr_manual', reference: 'BASKET-LEGACY', proofFileId: 'file_qr' } }, 'clerk_client');
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const { basket } = placed.body;
    const [first, second] = basket.groups.map(group => group.orderId);
    await database.transaction(async () => {
      const store = await loadStore(database);
      Object.assign(store.orders.find(row => row.id === first), { state: 'cancelled', cancelledAt: AT, cancelledBy: 'user_ops', cancellationReason: 'Duplicate order' });
      await saveStore(database, store);
    });
    const decided = await post(`/baskets/${basket.id}/payment/${decision}`, { reason: 'No matching transfer arrived' });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const store = await loadStore(database);
    const [cancelled, live] = [first, second].map(id => store.orders.find(row => row.id === id));
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(live.state, decision === 'confirm' ? 'needs_qa' : 'awaiting_initial_payment');
    // The decision lands on the cancelled group's share too: confirmed means recorded as paid (and owed back).
    assert.equal(cancelled.payments.initial.status, decision === 'confirm' ? 'confirmed' : 'not_submitted');
    assert.equal(cancelled.paymentStatus, decision === 'confirm' ? 'paid' : 'unpaid');
    assert.equal(cancelled.payments.initial.amountMinor, cancelled.totalMinor);
    if (decision === 'reject') {
      // After the rejection the client cannot pay the stale total again.
      const resend = await post(`/baskets/${basket.id}/payment/submit`, { method: 'qr_manual', proofFileId: 'file_qr', reference: 'BASKET-AGAIN' }, 'clerk_client');
      assert.equal(resend.body.error, 'basket_payment_unavailable');
    }
  });
}

test("a balance receipt on a cancelled order is refused in both commit orders of Cancel and Submit", { skip: !DATABASE_URL }, async (t) => {
  for (const first of ["cancel", "submit"]) {
    const { call, database, orderId } = await placedOrder(t, { downpaymentPercent: 75 });
    const post = (subject, path, body = {}) => call(path, { method: "POST", subject, body });
    assert.equal((await post("clerk_ops", `/orders/${orderId}/payments/initial/confirm`)).status, 200);
    const cancel = () => post("clerk_ops", `/orders/${orderId}/transition`, { state: "cancelled", reason: "Client asked to stop" });
    const submit = (code) => post("clerk_client", `/orders/${orderId}/payments/${code}/submit`, { method: "qr_manual", reference: `QR-${code}`, proofFileId: "file_qr" });
    if (first === "cancel") {
      assert.equal((await cancel()).status, 200);
      for (const code of ["balance", "final_online", "initial", "downpayment"]) {
        const refused = await submit(code);
        assert.equal(refused.status, 409, `${code} ${JSON.stringify(refused.body)}`);
        assert.equal(refused.body.error, "payment_order_cancelled", code);
      }
    } else {
      assert.equal((await submit("balance")).status, 200);
      const refused = await cancel();
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, "payment_decision_pending");
      assert.equal(refused.body.installment, "final_online");
    }
    const order = (await loadStore(database)).orders.find(row => row.id === orderId);
    assert.equal(order.state, first === "cancel" ? "cancelled" : "needs_qa");
    assert.equal(order.payments.final_online.status, first === "cancel" ? "not_submitted" : "pending_confirmation");
  }
});

test("Cancel against Reject: both commit orders end cancelled with nothing pending", { skip: !DATABASE_URL }, async (t) => {
  for (const first of ["cancel", "reject"]) {
    const { call, database, orderId } = await placedOrder(t);
    const post = (path, body) => call(path, { method: "POST", subject: "clerk_ops", body });
    const cancel = () => post(`/orders/${orderId}/transition`, { state: "cancelled", reason: "The client never paid" });
    const reject = () => post(`/orders/${orderId}/payments/initial/reject`, { reason: "No matching transfer arrived" });
    if (first === "cancel") {
      const refused = await cancel();
      assert.equal(refused.body.error, "payment_decision_pending");
      assert.equal((await reject()).status, 200);
      assert.equal((await cancel()).status, 200);
    } else {
      assert.equal((await reject()).status, 200);
      assert.equal((await cancel()).status, 200);
      const late = await reject();
      assert.equal(late.status, 409);
      assert.equal(late.body.error, "payment_order_cancelled");
    }
    const order = (await loadStore(database)).orders.find(row => row.id === orderId);
    assert.equal(order.state, "cancelled");
    assert.equal(order.payments.initial.status, "not_submitted");
  }
});

test("on a cancelled order a receipt decision that only records money stays allowed; one that would move the order is refused", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t, { downpaymentPercent: 75 });
  const post = (subject, path, body = {}) => call(path, { method: "POST", subject, body });
  assert.equal((await post("clerk_ops", `/orders/${orderId}/payments/initial/confirm`)).status, 200);
  // The shape a cancel over a pending balance left before the guard.
  const shape = async (balanceStatus) => database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find(row => row.id === orderId);
    Object.assign(order, { state: "cancelled", cancelledAt: AT, cancelledBy: "user_ops", cancellationReason: "Client asked to stop" });
    order.payments.final_online = { ...order.payments.final_online, status: balanceStatus, method: "qr_manual",
      ...(balanceStatus === "pending_confirmation" ? { reference: "QR-BAL", submittedAt: AT } : {}) };
    await saveStore(database, store);
  });
  await shape("pending_confirmation");
  const confirmed = await post("clerk_ops", `/orders/${orderId}/payments/balance/confirm`);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.order.state, "cancelled");
  assert.equal(confirmed.body.order.payments.final_online.status, "confirmed");
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find(row => row.id === orderId);
    order.payments.final_online = { ...order.payments.final_online, status: "pending_confirmation", reference: "QR-BAL-2", submittedAt: AT, confirmedAt: null, confirmedBy: null, confirmationSource: null };
    order.paymentStatus = "final_online_pending";
    await saveStore(database, store);
  });
  const rejected = await post("clerk_ops", `/orders/${orderId}/payments/final_online/reject`, { reason: "No transfer" });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.order.state, "cancelled");
  assert.equal(rejected.body.order.payments.final_online.status, "not_submitted");
  // The initial (or downpayment) decision would move the order: refused.
  await database.transaction(async () => {
    const store = await loadStore(database);
    const order = store.orders.find(row => row.id === orderId);
    order.payments.initial = { ...order.payments.initial, status: "pending_confirmation", confirmedAt: null, confirmedBy: null, confirmationSource: null };
    await saveStore(database, store);
  });
  for (const route of ["initial/confirm", "downpayment/confirm", "initial/reject", "downpayment/reject"]) {
    const refused = await post("clerk_ops", `/orders/${orderId}/payments/${route}`, { reason: "No transfer" });
    assert.equal(refused.status, 409, `${route} ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, "payment_order_cancelled", route);
  }
  assert.equal((await loadStore(database)).orders.find(row => row.id === orderId).state, "cancelled");
});

test("the cancellation reason is trimmed, bounded and free of control characters", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  const post = (path, body) => call(path, { method: "POST", subject: "clerk_ops", body });
  assert.equal((await post(`/orders/${orderId}/payments/initial/reject`, { reason: "No transfer" })).status, 200);
  const cancel = (reason) => post(`/orders/${orderId}/transition`, { state: "cancelled", reason });
  for (const reason of ["Bad\u0000reason", "x".repeat(2001), 42, "Unpaired \ud800 surrogate", "Unpaired \udfff low"]) {
    const refused = await cancel(reason);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.ok(["cancellation_reason_invalid", "cancellation_reason_required"].includes(refused.body.error), refused.body.error);
  }
  const done = await cancel("  Client \u0007asked\tto\u001b\u0085stop\u009b  ");
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.order.cancellationReason, "Client asked to stop");
  const told = (await loadStore(database)).notifications.find(row => row.userId === "user_client" && row.orderId === orderId && row.type === "order_cancelled");
  assert.match(told.body, /Reason: Client asked to stop$/);
});

test("Operations has no cancel edge from any state outside the listed ones", { skip: !DATABASE_URL }, async (t) => {
  const { call, database, orderId } = await placedOrder(t);
  assert.equal((await call(`/orders/${orderId}/payments/initial/reject`, { method: "POST", subject: "clerk_ops", body: { reason: "No transfer" } })).status, 200);
  const original = structuredClone((await loadStore(database)).orders.find(row => row.id === orderId));
  for (const state of ["proof_approval", "production", "supplier_self_qc", "ready_for_dispatch", "rider_assigned", "picked_up", "out_for_delivery",
    "awaiting_collection", "delivered", "issue_window_open", "completed", "payout_released"]) {
    await database.transaction(async () => {
      const store = await loadStore(database);
      const index = store.orders.findIndex(row => row.id === orderId);
      store.orders[index] = { ...structuredClone(original), state };
      await saveStore(database, store);
    });
    const refused = await call(`/orders/${orderId}/transition`, { method: "POST", subject: "clerk_ops", body: { state: "cancelled", reason: "Wrong edge" } });
    assert.equal(refused.status, 409, `${state} ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, "transition_not_allowed", state);
    assert.equal((await loadStore(database)).orders.find(row => row.id === orderId).state, state);
  }
});
