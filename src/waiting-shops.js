import { createHash } from 'node:crypto';
import { decideApprovalCase, supplierApprovalReadiness } from './approval-cases.js';
import { listingReviewBlockers, prepareCatalogDecision } from './catalog-review-routes.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { listingOffersPaper } from './express-ask-price.js';
import { expressProductListing } from './express-orders.js';
import { expressPriceSettings, listingExpress } from './express.js';
import { queueInvalidate } from './notifications.js';
import { isQuoteListing } from './quote-listings.js';
import { standardSignupDocument, tierSignup } from './supplier-onboarding.js';
import { signupProjection } from './supplier-signup.js';

const base = '/ops/supplier-onboarding/waiting-shops';
const singleApproval = /^\/ops\/supplier-onboarding\/waiting-shops\/([^/]+)\/approve$/;
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };

function reviewFor(store, signup) {
  const shopId = signup?.supplierId;
  if (!shopId) return null;
  if (!signup.steps.finish) {
    if (tierSignup(signup) || signupProjection(store, signup).nextStep !== 'complete') return null;
  }
  const approval = store.approvalCases.find(row => row.kind === 'supplier' && row.userId === shopId);
  if (!approval) return null;
  const profile = store.supplierProfiles.find(row => row.userId === shopId);
  const items = store.catalogItems.filter(item => item.supplierId === shopId && !isQuoteListing(item));
  const waiting = items.filter(item => item.reviewStatus === 'pending');
  const listingsNeedingRevision = items.filter(item => item.reviewStatus === 'needs_revision').length;
  const pending = waiting.filter(item => standardSignupDocument(store, item)).sort((a, b) => a.id.localeCompare(b.id));
  // Price the versions the directory will see after this action. Other
  // pending edits can contribute only through their last approved snapshot.
  const publishing = new Set(pending.map(item => item.id));
  const view = approvedCatalogView({ ...store, catalogItems: items.map(item => publishing.has(item.id)
    ? { ...item, reviewStatus: 'approved', approvedSnapshot: null } : item) });
  const config = expressPriceSettings('documents');
  const documents = view.catalogItems.filter(item => (item.reviewStatus || 'approved') === 'approved' &&
    item.active !== false && !item.suspendedAt && !item.suspendReason && item.express &&
    expressProductListing(item, config.type));
  const priced = documents.filter(item => listingOffersPaper(view, item, config));
  const documentPricesSet = priced.length > 0;
  const printLayoutsSet = (documentPricesSet ? priced : documents).some(listingExpress);
  const mapPinSet = Number.isFinite(profile?.shop?.lat) && Number.isFinite(profile?.shop?.lng);
  const reviewVersion = createHash('sha256').update(JSON.stringify([
    approval.id, approval.version, pending.map(item => [item.id, item.version]),
  ])).digest('hex');
  let setupBlocker = null;
  if (!documentPricesSet) setupBlocker = 'no_document_prices';
  else if (!printLayoutsSet) setupBlocker = 'no_print_layouts';
  else if (!mapPinSet) setupBlocker = 'no_map_pin';
  let reviewBlocker = null;
  if (!['pending', 'approved'].includes(approval.status)) reviewBlocker = 'invalid_approval_transition';
  else if (approval.status === 'pending' && !supplierApprovalReadiness(store, shopId).readyForApproval) reviewBlocker = 'supplier_profile_incomplete';
  else if (pending.some(item => listingReviewBlockers(store, item).length)) reviewBlocker = 'listing_incomplete';
  else if (approval.status === 'approved' && !pending.length && (waiting.length || listingsNeedingRevision)) reviewBlocker = 'manual_listing_review_required';

  return { approval, pending, setupBlocker, row: {
    shopId, shopName: profile?.shopName ?? signup.steps.shop?.shopName ?? null, signupAt: approval.createdAt, finishedAt: signup.steps.finish?.at ?? null,
    area: profile?.barangay || (profile?.homePrinter ? profile.homePrinter.barangay : profile?.shop?.label) || null,
    approvalStatus: approval.status, listingsWaiting: waiting.length, standardListingsWaiting: pending.length, listingsNeedingRevision,
    documentPricesSet, printLayoutsSet, mapPinSet, blockingReason: setupBlocker || reviewBlocker, reviewVersion,
  } };
}

async function approveCaseAndPrepareListings(store, input, context) {
  const review = reviewFor(store, store.supplierSignups.find(signup => signup.supplierId === input.shopId));
  if (!review) fail(404, 'waiting_shop_not_found');
  const { approval, pending, row } = review;
  if (typeof input.reviewVersion !== 'string' || !/^[0-9a-f]{64}$/.test(input.reviewVersion)) fail(400, 'review_version_required');
  if (review.setupBlocker) fail(409, review.setupBlocker);
  if (!['pending', 'approved'].includes(approval.status)) fail(409, 'invalid_approval_transition');
  if (approval.status === 'approved' && !pending.length) {
    return () => ({ shopId: input.shopId, outcome: 'already_approved', approvedListingIds: [] });
  }
  if (input.reviewVersion !== row.reviewVersion) fail(409, 'waiting_shop_stale');
  const decisions = pending.map(item => prepareCatalogDecision(store, item, {
    expectedVersion: item.version, status: 'approved', photosUnbranded: input.photosUnbranded,
  }, context));
  if (approval.status === 'pending') {
    if (!await context.lockApprovalCase(approval.id)) fail(404, 'approval_case_not_found');
    decideApprovalCase({ store, caseId: approval.id, action: 'approve',
      input: { expectedVersion: approval.version, requestId: context.id('onboarding') },
      actor: context.user, actorRole: 'super_admin', at: context.now(), createId: context.id });
    queueInvalidate(store, { resource: 'approvals', id: approval.id });
  }
  return () => {
    for (const apply of decisions) apply();
    return { shopId: input.shopId, outcome: 'approved', approvedListingIds: pending.map(item => item.id) };
  };
}

export async function routeWaitingShops(context) {
  const { req, url, store, canRead, canApprove, readBody } = context;
  if (req.method === 'GET' && url.pathname === base) {
    if (!canRead) fail(403, 'forbidden');
    const shops = store.supplierSignups.map(signup => reviewFor(store, signup)?.row)
      .filter(row => row && (row.approvalStatus !== 'approved' || row.listingsWaiting || row.listingsNeedingRevision))
      .sort((a, b) => a.signupAt.localeCompare(b.signupAt) || a.shopId.localeCompare(b.shopId));
    return { status: 200, body: { shops } };
  }
  const single = singleApproval.exec(url.pathname);
  if (req.method !== 'POST' || (!single && url.pathname !== base + '/approve')) return null;
  if (!canApprove) fail(403, 'forbidden');
  const body = await readBody(req);
  if (single) {
    const finish = await approveCaseAndPrepareListings(store, { ...body, shopId: single[1] }, context);
    const result = finish();
    return { status: 200, body: result, mutated: result.outcome === 'approved' };
  }
  if (!Array.isArray(body?.shops) || !body.shops.length || body.shops.length > 50) fail(400, 'invalid_shop_selection');
  const results = [];
  for (const input of body.shops) {
    let finish;
    try {
      if (typeof input?.shopId !== 'string' || !input.shopId.trim()) fail(400, 'invalid_shop_selection');
      finish = await approveCaseAndPrepareListings(store, input, context);
    } catch (error) {
      if (!(error.status >= 400 && error.status < 500)) throw error;
      results.push({ shopId: typeof input?.shopId === 'string' ? input.shopId : null, status: error.status, error: error.code, ...error.details });
      continue;
    }
    results.push(finish());
  }
  return { status: 200, body: { results }, mutated: results.some(result => result.outcome === 'approved') };
}
