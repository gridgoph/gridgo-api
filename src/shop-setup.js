import { supplierArtworkReleased } from './artwork-gates.js';
import { isTableExpressItem, tableExpressPriced, tableListingTakesPartInExpress } from './add-products-express.js';
import { legacySignupCapability, savedShopBasePrice } from './signup-document-prices.js';
import { designPreview } from './design-preview.js';
import { expressProductListing } from './express-orders.js';
import { readyPayoutQr } from './payout-qr.js';
import { appendDirectAudit, loadShopSetupRates, readFileRecord } from './postgres-store.js';
import { applicableVolumeTier, applyOptions } from './pricing.js';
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
    SELECT p.schedule, p.week_from_default FROM supplier_profiles p JOIN users u ON u.id=p.user_id
    JOIN user_role_memberships m ON m.user_id=u.id AND m.role='supplier'
    JOIN approval_cases a ON a.user_id=u.id AND a.kind='supplier' AND a.status IN ('pending','approved')
    WHERE p.user_id=$1 AND p.home_printer IS NULL AND u.account_status='active' AND u.review_data=$2`,
  [member.shopId, identity.reviewData === true]);
  if (!profile) fail(404, 'shop_not_found');
  return { id: member.shopId, role, name: identity.name, reviewData: identity.reviewData === true,
    shopRole: 'owner', actorUserId: identity.id, hours: !profile.week_from_default && Boolean(profile.schedule?.week?.length) };
}

export function hasOwnPaperPrices(store) {
  const offered = rate => Number.isSafeInteger(rate) && rate >= 0;
  if (store.supplierScanCopyServices.some(row => row.enabled && Object.values(row.scanFeesMinor).some(offered))) return true;
  // Setup checks what the shop saved. Express separately decides which
  // combinations of paper and options a particular file can use.
  const priced = rate => Number.isSafeInteger(rate) && rate > 0;
  const pricedTier = tiers => Object.values(tiers ?? {}).some(priced);
  return store.catalogItems.some(item => {
    if (isQuoteListing(item)) return false;
    const type = ['documents', 'plans'].find(type => expressProductListing(item, type));
    if (!type) return false;
    if (isTableExpressItem(item)) return tableListingTakesPartInExpress(store.settings, item) && tableExpressPriced(item);
    if (type === 'plans') return Object.values(item.expressPricing?.plans ?? {})
      .some(sizes => Object.values(sizes ?? {}).some(pricedTier));
    const capability = legacySignupCapability(store, item);
    if (Object.entries(item.expressPricing ?? {}).some(([paper, tiers]) =>
      paper !== 'plans' && (!capability || capability.papers.includes(paper)) && pricedTier(tiers))) return true;
    if (item.templateData?.expressAskPrice) return false;
    // Colour pricing replaces the entire regular sheet rate, including
    // options and tiers. An explicitly free sheet is still offered.
    if (item.pricedByColour) return (item.colourPricing?.sizes ?? [])
      .some(size => Object.values(size.prices).some(offered));
    if ((store.catalogSpeedTiers ?? []).some(tier => tier.catalogItemId === item.id && priced(tier.priceMinor))) return true;
    // A break below the minimum can still apply there unless superseded.
    const minimum = item.minimumOrderQuantity ?? 1;
    const breaks = (store.catalogPriceTiers ?? []).filter(tier => tier.catalogItemId === item.id);
    if (priced(applicableVolumeTier(breaks, minimum)?.unitPriceMinor)
      || breaks.some(tier => tier.minQuantity > minimum && priced(tier.unitPriceMinor))) return true;
    if (capability ? savedShopBasePrice(store, item, capability) : priced(item.basePriceMinor)) return true;

    // A spec can supply the whole page price. Use the same rounding and zero
    // floor as catalogue pricing so a multiplier on zero cannot count alone.
    const base = BigInt(item.basePriceMinor ?? 0);
    return catalogGroupsForItem(store, item.id, { includeInactiveOptions: false })
      .some(group => group.kind === 'spec' && group.options.some(option => applyOptions(base, [option]) !== base));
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
      EXISTS (SELECT FROM shop_photos p JOIN files f ON f.file_id=p.file_id
        WHERE p.shop_id=$1 AND p.review_data=$3 AND p.slot='front' AND p.status IN ('pending','approved')
          AND f.owner_id=$1 AND f.purpose='shop_photo' AND f.state='ready'
          AND f.data->>'deleteRequestedAt' IS NULL AND f.data->>'deletedAt' IS NULL) AS front,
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
    photo: facts.cover || facts.front,
    jobWaiting: facts.knock || facts.request || assignments.some(order => waitingAssignment(order, at)),
    snoozedUntil: facts.snoozedUntil,
  }, at);
  return { body: { setup } };
}
