import { createHash } from 'node:crypto';
import { expressFlag } from './add-products-express.js';
import { decideApprovalCase, supplierApprovalReadiness } from './approval-cases.js';
import { listingReviewBlockers, prepareCatalogDecision } from './catalog-review-routes.js';
import { approvedCatalogView, CATALOG_REVIEW_TABLES } from './catalog-review-state.js';
import { listingOffersPaper } from './express-ask-price.js';
import { expressProductListing } from './express-orders.js';
import { expressPriceSettings } from './express.js';
import { queueInvalidate } from './notifications.js';
import { listingPrintLayouts } from './print-layout.js';
import { supplierAccountIsActive } from './supplier-eligibility.js';
import { isQuoteListing } from './quote-listings.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { standardSignupDocument, tierSignup } from './supplier-onboarding.js';
import { signupProjection } from './supplier-signup.js';

const base = '/ops/supplier-onboarding/waiting-shops';
const singleApproval = /^\/ops\/supplier-onboarding\/waiting-shops\/([^/]+)\/approve$/;
const fail = (status, code, details) => { throw Object.assign(new Error(code), { status, code, details }); };

const documentConfig = expressPriceSettings('documents');

function documentFacts(view, includeDisabled) {
  return view.catalogItems.filter(item => (includeDisabled || expressFlag(view.settings, item)) && expressProductListing(item, documentConfig.type))
    .map(item => ({ item, priced: listingOffersPaper(view, item, documentConfig), layout: listingPrintLayouts(item).length > 0 }));
}

function publicationReadiness(view, facts) {
  const candidates = facts.filter(fact => expressFlag(view.settings, fact.item) && fact.priced && fact.layout)
    .map(({ item }) => catalogItemBlockers(view, item, { publicOnly: true, express: true }));
  if (candidates.some(blockers => !blockers.length)) return {};
  const approved = candidates.filter(blockers => !blockers.includes('listing_not_approved'));
  if (!approved.length) return { publicationBlocker: 'manual_listing_review_required' };
  const active = approved.filter(blockers => !blockers.includes('item_inactive'));
  if (!active.length) return { publicationBlocker: 'item_inactive' };
  const live = active.filter(blockers => !blockers.includes('service_not_live'));
  if (!live.length) return { publicationBlocker: 'service_not_live' };
  return { publicationBlocker: 'listing_incomplete', blockers: [...new Set(live.flat())].sort() };
}

function documentSetup(store, approval, items, pending, readiness, setupOnly) {
  const publishing = new Set(pending.map(item => item.id));
  const publishableServices = new Set(readiness?.publishableServiceIds);
  const services = store.supplierServices.filter(service => service.supplierId === approval.userId)
    .map(service => publishableServices.has(service.id) ? { ...service, state: 'live' } : service);

  // Use current drafts for the listings this action reviews and the approved
  // snapshot for any other private revision, just as the directory will.
  const view = approvedCatalogView({
    ...store, approvalCases: [{ ...approval, status: 'approved' }], supplierServices: services,
    catalogItems: items.map(item => publishing.has(item.id) ? { ...item, reviewStatus: 'approved', approvedSnapshot: null } : item),
  });
  const facts = documentFacts(view, setupOnly);

  // The setup columns also describe saved work still waiting for review.
  // Most drafts are already in facts; read the private version separately
  // only where the approved snapshot above replaced its options and prices.
  const privateDrafts = items.filter(item => item.approvedSnapshot && !publishing.has(item.id))
    .map(item => ({ ...item, approvedSnapshot: null }));
  const saved = privateDrafts.length ? facts.concat(documentFacts({ ...store, catalogItems: privateDrafts }, setupOnly)) : facts;
  const documentPricesSet = saved.some(fact => fact.priced);
  const printLayoutsSet = saved.some(fact => fact.layout);

  const hasPricedLayout = saved.some(fact => fact.priced && fact.layout);
  const expressOff = facts.length > 0 && (facts.every(fact => !expressFlag(view.settings, fact.item))
    || (hasPricedLayout && !saved.some(fact => expressFlag(view.settings, fact.item) && fact.priced && fact.layout)));
  return { documentPricesSet, printLayoutsSet, hasPricedLayout, hasDocuments: saved.length > 0, expressOff,
    ...publicationReadiness(view, facts) };
}

function finishedSignup(store, signup, counts) {
  return signup && (signup.steps.finish || (!tierSignup(signup) && signupProjection(store, signup, counts).nextStep === 'complete'));
}

function reviewFor(store, approval, signup, { queue = false } = {}) {
  if (!approval) return null;
  const shopId = approval.userId;
  const counts = store.waitingShopCounts?.get(shopId);
  const complete = finishedSignup(store, signup, counts);
  if (!complete && (!queue || approval.status !== 'approved')) return null;
  const profile = store.supplierProfiles.find(row => row.userId === shopId);
  const items = store.catalogItems.filter(item => item.supplierId === shopId && !isQuoteListing(item));
  const waiting = items.filter(item => item.reviewStatus === 'pending');
  const listingCount = counts?.listingCount ?? items.length;
  const listingsWaiting = counts?.listingsWaiting ?? waiting.length;
  const listingsNeedingRevision = counts?.listingsNeedingRevision ?? items.filter(item => item.reviewStatus === 'needs_revision').length;
  const pending = complete ? waiting.filter(item => standardSignupDocument(store, item)).sort((a, b) => a.id.localeCompare(b.id)) : [];
  const pendingStandardListings = pending.map(({ id, version }) => ({ id, version }));
  const outstandingReview = complete && (listingsWaiting > 0 || listingsNeedingRevision > 0);
  const setupOnly = queue && approval.status === 'approved' && !pending.length;
  if (setupOnly && !outstandingReview) {
    const owner = store.users.find(user => user.id === shopId);
    if (!owner || !supplierAccountIsActive(owner.accountStatus)) return null;
  }
  const readiness = approval.status === 'pending' ? supplierApprovalReadiness(store, shopId) : null;
  const { documentPricesSet, printLayoutsSet, hasPricedLayout, hasDocuments, expressOff, publicationBlocker, blockers } =
    documentSetup(store, approval, items, setupOnly ? [] : pending, readiness, setupOnly);
  if (setupOnly && !outstandingReview && !publicationBlocker && profile?.expressEnabled !== false) return null;
  const mapPinSet = Number.isFinite(profile?.shop?.lat) && Number.isFinite(profile?.shop?.lng);
  const reviewVersion = createHash('sha256').update(JSON.stringify([
    approval.id, approval.version, pending.map(item => [item.id, item.version]),
  ])).digest('hex');
  let actionBlocker = publicationBlocker ?? null;
  if (setupOnly && !listingCount) actionBlocker = 'no_listings';
  else if (setupOnly && !hasDocuments) actionBlocker = 'no_document_listing';
  else if (setupOnly && (profile?.expressEnabled === false || expressOff)) actionBlocker = 'express_off';
  else if (!documentPricesSet) actionBlocker = 'no_document_prices';
  else if (!hasPricedLayout) actionBlocker = 'no_print_layouts';
  else if (!mapPinSet) actionBlocker = 'no_map_pin';
  else if (!['pending', 'approved'].includes(approval.status)) actionBlocker = 'invalid_approval_transition';

  // Surface the ordinary manual checks on the row. Their decision helpers
  // supply the full refusal details on POST if these prerequisites are met.
  let blockingReason = actionBlocker;
  if (!blockingReason) {
    if (readiness && !readiness.readyForApproval) blockingReason = 'supplier_profile_incomplete';
    else if (pending.some(item => listingReviewBlockers(store, item).length)) blockingReason = 'listing_incomplete';
    else if (approval.status === 'approved' && !pending.length && outstandingReview) {
      blockingReason = 'manual_listing_review_required';
    }
  }

  return { approval, pending, actionBlocker, blockers, row: {
    shopId, shopName: profile?.shopName ?? signup?.steps.shop?.shopName ?? null, signupAt: approval.createdAt, finishedAt: signup?.steps.finish?.at ?? null,
    area: profile?.barangay || (profile?.homePrinter ? profile.homePrinter.barangay : profile?.shop?.label) || null,
    approvalStatus: approval.status, listingCount, listingsWaiting, standardListingsWaiting: pending.length, listingsNeedingRevision,
    pendingStandardListings,
    documentPricesSet, printLayoutsSet, mapPinSet, blockingReason, reviewVersion,
  } };
}

function sameStandardListings(expected, current) {
  if (!Array.isArray(expected) || expected.length !== current.length) return false;
  const versions = new Map(current.map(({ id, version }) => [id, version]));
  for (const item of expected) {
    if (!item || !versions.has(item.id) || versions.get(item.id) !== item.version) return false;
    versions.delete(item.id);
  }
  return true;
}

async function approveCaseAndPrepareListings(store, input, context) {
  const approvalCase = store.approvalCases.find(c => c.kind === 'supplier' && c.userId === input.shopId);
  const review = reviewFor(store, approvalCase, store.supplierSignups.find(signup => signup.supplierId === input.shopId));
  if (!review) fail(404, 'waiting_shop_not_found');
  const { approval, pending, row } = review;
  if (typeof input.reviewVersion !== 'string' || !/^[0-9a-f]{64}$/.test(input.reviewVersion)) fail(400, 'review_version_required');
  if (Object.hasOwn(input, 'expectedStandardListings') && (input.reviewVersion !== row.reviewVersion
    || !sameStandardListings(input.expectedStandardListings, row.pendingStandardListings))) {
    fail(409, 'waiting_shop_stale');
  }
  if (review.actionBlocker) fail(409, review.actionBlocker,
    review.actionBlocker === 'listing_incomplete' ? { blockers: review.blockers } : undefined);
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

// Keep each shop's draft and approved-snapshot evaluation on its own catalogue.
// The shared pricing and review functions can then scan only that shop's options.
function shopCatalogues(store, approvals) {
  const byShop = new Map(approvals.map(c => [c.userId, Object.fromEntries(CATALOG_REVIEW_TABLES.map(key => [key, []]))]));
  const byItem = new Map(), byGroup = new Map();
  for (const item of store.catalogItems) {
    const catalogue = byShop.get(item.supplierId);
    if (!catalogue) continue;
    catalogue.catalogItems.push(item);
    byItem.set(item.id, catalogue);
  }
  for (const group of store.catalogOptionGroups) {
    const catalogue = byItem.get(group.catalogItemId);
    if (!catalogue) continue;
    catalogue.catalogOptionGroups.push(group);
    byGroup.set(group.id, catalogue);
  }
  for (const option of store.catalogOptions) byGroup.get(option.optionGroupId)?.catalogOptions.push(option);
  for (const key of ['catalogItemPhotos', 'catalogPriceTiers', 'catalogSpeedTiers', 'catalogItemFileFormats']) {
    for (const row of store[key]) byItem.get(row.catalogItemId)?.[key].push(row);
  }
  return byShop;
}

export async function routeWaitingShops(context) {
  const { req, url, store, canRead, canApprove, readBody } = context;
  if (req.method === 'GET' && url.pathname === base) {
    if (!canRead) fail(403, 'forbidden');
    const signups = new Map(store.supplierSignups.map(signup => [signup.supplierId, signup]));
    const approvals = store.approvalCases.filter(c => c.kind === 'supplier');
    const catalogues = shopCatalogues(store, approvals);
    const shops = approvals.map(c => reviewFor({ ...store, ...catalogues.get(c.userId) }, c, signups.get(c.userId), { queue: true })?.row).filter(Boolean)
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
