import { supplierArtworkReleased } from './artwork-gates.js';
import { designPreview } from './design-preview.js';
import { documentColourCode } from './document-capabilities.js';
import { listingOffersPaper } from './express-ask-price.js';
import { expressPriceSettings } from './express.js';
import { expressProductListing, expressRates } from './express-orders.js';
import { readyPayoutQr } from './payout-qr.js';
import { appendDirectAudit, loadShopSetupRates, readFileRecord } from './postgres-store.js';
import { isQuoteListing } from './quote-listings.js';
import { manilaDay } from './shop-availability.js';
import { assertActiveShop, selectedShop } from './shop-team.js';
import { catalogGroupsForItem } from './supplier-catalog.js';

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
export const isShopSetupRoute = path => ['/me/shop-setup', '/me/shop-setup/snooze'].includes(path);

// Check the person, even when the upload service has already selected a shop actor.
export async function setupOwner(db, req, store, user) {
  const identity = store?.users.find(row => row.id === (user?.actorUserId || user?.id));
  const role = req.headers['x-gridgo-role'] || user?.role;
  if (!identity) fail(401, 'unauthorized');
  if (!await designPreview(db, identity, role)) fail(404, 'not_found');
  if (role !== 'supplier') fail(403, 'forbidden');
  const member = selectedShop(store, identity, req.headers['x-gridgo-shop-id']);
  assertActiveShop(member);
  if (req.headers['x-gridgo-worker-token'] || user.actorPinStaffId || member.role !== 'owner') fail(403, 'shop_owner_required');
  const { rows: [profile] } = await db.query(`
    SELECT p.schedule FROM supplier_profiles p JOIN users u ON u.id=p.user_id
    JOIN user_role_memberships m ON m.user_id=u.id AND m.role='supplier'
    JOIN approval_cases a ON a.user_id=u.id AND a.kind='supplier' AND a.status IN ('pending','approved')
    WHERE p.user_id=$1 AND p.home_printer IS NULL AND u.account_status='active' AND u.review_data=$2`,
  [member.shopId, identity.reviewData === true]);
  if (!profile) fail(404, 'shop_not_found');
  return { id: member.shopId, role, name: identity.name, reviewData: identity.reviewData === true,
    shopRole: 'owner', actorUserId: identity.id, hours: Boolean(profile.schedule?.week?.length) };
}

// Legacy signup created fixed size/colour variants alongside the service.
// Only those variants started at platform prices, with zero option modifiers.
// A3 always required a shop price, as did later ordinary catalogue listings.
function legacySignupCapability(store, item) {
  const service = store.supplierServices.find(row => row.id === item.supplierServiceId);
  const capability = service?.documentCapabilities;
  if (!capability || capability.pricesMinor || item.expressPricing || item.templateData?.expressAskPrice
    || item.createdAt !== service.createdAt) return null;
  return capability;
}

function generatedSignupRate(store, item, capability) {
  const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false });
  // The signup capability outlives group renames and deletions. A3 prices
  // were entered by the owner, even if they match a platform default.
  if (capability.papers.includes('a3') && (capability.papers.length === 1 ||
    groups.some(group => group.kind !== 'addon' && group.options.some(option =>
      /\ba3\b/i.test(option.specBinding?.value || option.label))))) return false;
  if (groups.some(group => group.kind !== 'addon' && group.options.some(option =>
    (option.priceModifierMinor ?? 0) !== 0 || (option.priceMultiplierBps ?? 10000) !== 10000)))
    return false;
  const rates = store.signupRates?.get(item.supplierServiceId) ?? expressRates(store.settings);
  // Only untouched signup groups can identify the original colour. Editing
  // an option bumps the group's version, even if the price stayed the same.
  const variants = new Set(groups
    .filter(group => group.kind !== 'addon' && group.version === 1 && group.createdAt === item.createdAt)
    .flatMap(group => group.options.map(option => documentColourCode(option.label)))
    .filter(code => code === 'bw' || code === 'colour'));
  const colour = variants.size === 1 ? [...variants][0] : null;
  return capability.colours.some(code => {
    if (capability.colours.length > 1 && colour && code !== colour) return false;
    return item.basePriceMinor === (code === 'bw' ? rates.bwMinor : rates.colourMinor);
  });
}

export function hasOwnPaperPrices(store) {
  if (store.supplierScanCopyServices.some(row => row.enabled
    && Object.values(row.scanFeesMinor).some(rate => Number.isSafeInteger(rate) && rate >= 0))) return true;
  // Quote the saved revision, even while clients still see its approved snapshot.
  const saved = { ...store, catalogItems: store.catalogItems.map(item =>
    item.approvedSnapshot ? { ...item, approvedSnapshot: null } : item) };
  return store.catalogItems.some(item => {
    if (isQuoteListing(item)) return false;
    const type = ['documents', 'plans'].find(type => expressProductListing(item, type));
    if (!type) return false;
    const capability = type === 'documents' && legacySignupCapability(saved, item);
    if (capability) {
      // A saved per-page price still counts when renamed options can no longer
      // be matched by Express. Older pending edits may only have the prior price.
      const approved = item.approvedSnapshot?.item?.basePriceMinor;
      if (item.basePriceMinor > 0 && (item.shopBasePriceSet || (approved != null && approved !== item.basePriceMinor))) return true;
      if (generatedSignupRate(saved, item, capability)) return false;
    }
    return listingOffersPaper(saved, item, expressPriceSettings(type));
  });
}

export function setupProgress(shopId, facts, at) {
  const steps = ['hours', 'prices', 'payoutQr', 'photo'].map(key => ({ key, done: facts[key] }));
  const next = steps.findIndex(step => !step.done);
  const snoozedUntil = Date.parse(facts.snoozedUntil) > Date.parse(at) ? facts.snoozedUntil : null;
  return { shopId, steps, completed: steps.filter(step => step.done).length, total: steps.length,
    current: steps[next]?.key ?? null, currentNumber: next < 0 ? null : next + 1, complete: next < 0,
    snoozedUntil, jobWaiting: facts.jobWaiting, show: next >= 0 && !snoozedUntil && !facts.jobWaiting };
}

export function nextManilaMidnight(at) {
  return new Date(Date.parse(`${manilaDay(at)}T00:00:00+08:00`) + 86400000).toISOString();
}

async function snooze(db, actor, at) {
  const snoozedUntil = nextManilaMidnight(at);
  const changed = await db.query(`
    INSERT INTO shop_setup_reminders(shop_id,snoozed_until) VALUES ($1,$2)
    ON CONFLICT (shop_id) DO UPDATE SET snoozed_until=EXCLUDED.snoozed_until
    WHERE shop_setup_reminders.snoozed_until < EXCLUDED.snoozed_until`, [actor.id, snoozedUntil]);
  if (changed.rowCount) await appendDirectAudit(db, { actor, action: 'shop_setup.snoozed',
    entityType: 'shop_setup', entityId: actor.id, after: { snoozedUntil } }, at);
}

export function waitingAssignment(order, at) {
  const acceptance = order.shopAcceptance;
  if (!supplierArtworkReleased(order)) return false;
  if (order.shopRecovery && order.shopRecovery.status !== 'accepted'
    && order.shopRecovery.originalSupplierId === order.supplierId) return false;
  if (!acceptance || (acceptance.supplierId && acceptance.supplierId !== order.supplierId)) return true;
  if (acceptance.status === 'discussing') {
    // The discussion has its own deadline. Once the shop sends a price,
    // the client has the next decision.
    const discussion = order.expressOrder?.priceDiscussion;
    return order.expressOrder?.priceMode !== 'fixed' && discussion?.status === 'discussing'
      && Date.parse(discussion.deadlineAt) > Date.parse(at);
  }
  return acceptance.status === 'pending' && !(Date.parse(acceptance.deadlineAt) <= Date.parse(at));
}

export async function routeShopSetup({ db, req, path, at, identity, store, body }) {
  const actor = await setupOwner(db, req, store, identity);
  if (path.endsWith('/snooze')) {
    if (req.method !== 'POST') fail(405, 'method_not_allowed');
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
      fail(400, 'invalid_shop_setup');
    await snooze(db, actor, at);
  } else if (req.method !== 'GET') fail(405, 'method_not_allowed');

  const { rows: [facts] } = await db.query(`
    SELECT (SELECT snoozed_until FROM shop_setup_reminders WHERE shop_id=$1) AS "snoozedUntil",
      (SELECT qr_file_id FROM supplier_payout_accounts WHERE supplier_id=$1) AS qr,
      EXISTS (SELECT FROM supplier_shop_media m JOIN files f ON f.file_id=m.file_id
        WHERE m.supplier_id=$1 AND m.slot='cover' AND f.owner_id=$1 AND f.purpose='supplier_shop_image'
          AND f.state='ready' AND f.data->>'deleteRequestedAt' IS NULL AND f.data->>'deletedAt' IS NULL) AS cover,
      EXISTS (SELECT FROM express_knocks k JOIN users u ON u.id=k.client_id
        WHERE k.supplier_id=$1 AND k.status='waiting' AND k.expires_at>$2 AND u.review_data=$3) AS knock,
      EXISTS (SELECT FROM order_flow_requests r JOIN users u ON u.id=r.client_id
        CROSS JOIN platform_settings p
        WHERE r.supplier_id=$1 AND r.status IN ('waiting','discussing')
          AND p.singleton AND (CASE WHEN r.data->>'oneOrderFlow'='true'
            THEN p.settings#>>'{oneOrderFlow,enabled}' ELSE p.settings#>>'{newOrderFlow,enabled}' END)='true'
          AND u.review_data=$3 AND COALESCE((r.data->>'reviewData')::boolean,false)=$3
          AND COALESCE((r.data->>'acceptStartsAt')::timestamptz,r.created_at)<=$2
          AND (r.data->>'expiresAt')::timestamptz>$2
          AND NOT COALESCE(r.data->'events' @> '[{"status":"open"}]',false)) AS request`,
  [actor.id, at, actor.reviewData]);
  const { rows: assignments } = await db.query(`
    SELECT state, supplier_id AS "supplierId", data->'shopAcceptance' AS "shopAcceptance",
      data->'expressOrder' AS "expressOrder", data->'fileCheck' AS "fileCheck", data->'shopRecovery' AS "shopRecovery"
    FROM orders o WHERE supplier_id=$1 AND review_data=$2 AND state='supplier_assigned'
      AND NOT EXISTS (SELECT FROM order_removals r WHERE r.order_id=o.id)`, [actor.id, actor.reviewData]);
  const qr = facts.qr && await readFileRecord(db, facts.qr);
  const setup = setupProgress(actor.id, {
    hours: actor.hours,
    prices: hasOwnPaperPrices(await loadShopSetupRates(db, actor.id)),
    payoutQr: readyPayoutQr(qr, 'supplier_payout_qr', actor.id),
    photo: facts.cover,
    jobWaiting: facts.knock || facts.request || assignments.some(order => waitingAssignment(order, at)),
    snoozedUntil: facts.snoozedUntil,
  }, at);
  return { body: { setup } };
}
