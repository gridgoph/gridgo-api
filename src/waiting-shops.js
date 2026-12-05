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

const documentConfig = expressPriceSettings('documents');

function documentFacts(view) {
  return view.catalogItems.filter(item => item.express && expressProductListing(item, documentConfig.type))
    .map(item => ({ item, priced: listingOffersPaper(view, item, documentConfig), layout: listingExpress(item) }));
}

function documentSetup(store, shopId, items, pending, readiness) {
  const publishing = new Set(pending.map(item => item.id));
  const publishableServices = new Set(readiness?.publishableServiceIds);
  const services = store.supplierServices.filter(service => service.supplierId === shopId)
    .map(service => publishableServices.has(service.id) ? { ...service, state: 'live' } : service);
  const liveServices = new Set(services.filter(service => service.state === 'live').map(service => service.id));

  // Use current drafts for the listings this action reviews and the approved
  // snapshot for any other private revision, just as the directory will.
  const view = approvedCatalogView({ ...store, supplierServices: services, catalogItems: items.map(item => publishing.has(item.id)
    ? { ...item, reviewStatus: 'approved', approvedSnapshot: null } : item) });
  const facts = documentFacts(view);
  const approved = facts.filter(({ item, priced, layout }) => priced && layout && (item.reviewStatus || 'approved') === 'approved');
  const active = approved.filter(({ item }) => item.active !== false && !item.suspendedAt && !item.suspendReason);

  // The setup columns also describe saved work still waiting for review.
  // Most drafts are already in facts; read the private version separately
  // only where the approved snapshot above replaced its options and prices.
  const privateDrafts = items.filter(item => item.approvedSnapshot && !publishing.has(item.id))
    .map(item => ({ ...item, approvedSnapshot: null }));
  const saved = privateDrafts.length ? facts.concat(documentFacts({ ...store, catalogItems: privateDrafts })) : facts;
  const documentPricesSet = saved.some(fact => fact.priced);
  const printLayoutsSet = saved.some(fact => fact.layout);

  let publicationBlocker = null;
  if (!approved.length) publicationBlocker = 'manual_listing_review_required';
  else if (!active.length) publicationBlocker = 'item_inactive';
  else if (!active.some(({ item }) => liveServices.has(item.supplierServiceId))) publicationBlocker = 'service_not_live';
  return { documentPricesSet, printLayoutsSet, publicationBlocker };
}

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
  const readiness = approval.status === 'pending' ? supplierApprovalReadiness(store, shopId) : null;
  const { documentPricesSet, printLayoutsSet, publicationBlocker } = documentSetup(store, shopId, items, pending, readiness);
  const mapPinSet = Number.isFinite(profile?.shop?.lat) && Number.isFinite(profile?.shop?.lng);
  const reviewVersion = createHash('sha256').update(JSON.stringify([
    approval.id, approval.version, pending.map(item => [item.id, item.version]),
  ])).digest('hex');
  let actionBlocker = publicationBlocker;
  if (!documentPricesSet) actionBlocker = 'no_document_prices';
  else if (!printLayoutsSet) actionBlocker = 'no_print_layouts';
  else if (!mapPinSet) actionBlocker = 'no_map_pin';
  else if (!['pending', 'approved'].includes(approval.status)) actionBlocker = 'invalid_approval_transition';

  // Surface the ordinary manual checks on the row. Their decision helpers
  // supply the full refusal details on POST if these prerequisites are met.
  let blockingReason = actionBlocker;
  if (!blockingReason) {
    if (readiness && !readiness.readyForApproval) blockingReason = 'supplier_profile_incomplete';
    else if (pending.some(item => listingReviewBlockers(store, item).length)) blockingReason = 'listing_incomplete';
    else if (approval.status === 'approved' && !pending.length && (waiting.length || listingsNeedingRevision)) {
      blockingReason = 'manual_listing_review_required';
    }
  }

  return { approval, pending, actionBlocker, row: {
    shopId, shopName: profile?.shopName ?? signup.steps.shop?.shopName ?? null, signupAt: approval.createdAt, finishedAt: signup.steps.finish?.at ?? null,
    area: profile?.barangay || (profile?.homePrinter ? profile.homePrinter.barangay : profile?.shop?.label) || null,
    approvalStatus: approval.status, listingsWaiting: waiting.length, standardListingsWaiting: pending.length, listingsNeedingRevision,
    documentPricesSet, printLayoutsSet, mapPinSet, blockingReason, reviewVersion,
  } };
}

async function approveCaseAndPrepareListings(store, input, context) {
  const review = reviewFor(store, store.supplierSignups.find(signup => signup.supplierId === input.shopId));
  if (!review) fail(404, 'waiting_shop_not_found');
  const { approval, pending, row } = review;
  if (typeof input.reviewVersion !== 'string' || !/^[0-9a-f]{64}$/.test(input.reviewVersion)) fail(400, 'review_version_required');
  if (review.actionBlocker) fail(409, review.actionBlocker);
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
