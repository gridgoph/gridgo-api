import { isDeepStrictEqual } from 'node:util';
import { sourceOf, loadMarketPolicy, frozenMarketRates, applyFrozenMarket } from './market-policy.js';
/**
 * Knock, client and shop sides (api#583, pieces S2–S4; docs/EXPRESS_API.md#knock-a-closed-shop).
 *
 * A client with an Express draft asks one shop that is closed by its weekly
 * hours (or a closed day) to take the job. The knock is a row in
 * `express_knocks`, outside the domain store graph: client and shop reads/declines
 * use scoped SQL and direct audit/notification writes; accepting a knock loads
 * a scoped single-client + single-shop graph (`loadKnockAcceptStore`) to create
 * an accept-first Express order for that shop only, bypassing `shop_closed` for
 * that order only while the shop stays closed to every other client. Everything
 * sits behind the Super Admin release switch `knock` (off: all knock routes 404).
 *
 * Privacy: the row keeps the client for the limits and order creation only.
 * The shop sees only product, size, colour, quantity, fulfilment, needed ("now"),
 * list price and rounded distance — never client identity, location, or files.
 */
import { directOrderDecision } from './big-orders.js';
import { randomUUID } from 'node:crypto';
import { acceptsExpressKnock } from './push.js';
import { releaseSwitch } from './release-switches.js';
import { shopMoneySettings } from './shop-money-settings.js';
import { manilaDay, nextOpeningFrom, nightAlertsQuiet, shopPaused, shopOpenForExpress } from './shop-availability.js';
import { isOpenAt } from './availability.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { sameReviewData } from './review-data.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { homePrinterStatus } from './home-printers.js';
import { expressFlag } from './add-products-express.js';
import { isQuoteListing } from './quote-listings.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { createExpressSnapshot, expressLinePrice, expressProductListing, expressShopList } from './express-orders.js';
import { checkoutBasket, checkedArtworkRequest, createExpressDraft, expressDraftLines, withClientCatalog } from './order-match-routes.js';
import { draftBody } from './express-accept-first.js';
import { productShownSoon, shopDistance } from './clients-waiting.js';
import { appendDirectAudit, appendDirectNotifications, loadExpressNotificationStore } from './postgres-store.js';
import { activeShopMemberIds, privilegedAdminMemberships, queueInvalidate } from './notifications.js';
import { actorUserId } from './shop-team.js';
import { supplierCanWork } from './supplier-verification.js';
import { publicOrderFor } from './operational-model.js';
import { selectActorRole } from './authorization-context.js';
import { expressDeliveryMinimumMinor } from './express-display-settings.js';
import { expressKnockCopy, knockAnswerNotice, knockJobSummary, knockShopName } from './express-knock-copy.js';

export { lastNightStart, nextOpeningFrom, nightAlertsQuiet as nightKnockQuiet } from './shop-availability.js';
export { expressKnockCopy, knockAnswerNotice, knockJobSummary, knockShopName };

const DAY = 86400000;

export const knockEnabled = settings => releaseSwitch(settings, 'knock').enabled === true;
/** The shop's switch sits with its other alert preferences (`availability`); absent means on. */
export const nightKnocksOn = profile => profile?.availability?.nightKnocks !== false;

export const KNOCK_LIMIT_MESSAGES = Object.freeze({
  knock_too_soon: 'Please wait before knocking on this shop again.',
  knock_daily_limit: "You've used all your knocks for today. Try again tomorrow.",
});
const fail = (status, code, details = {}, message = KNOCK_LIMIT_MESSAGES[code] ?? code) => { throw Object.assign(new Error(message), { status, code, details }); };
const iso = ms => new Date(ms).toISOString();

/* ------------------------------------------------------------------ */
/* Eligibility: the one check every Knock piece shares                  */
/* ------------------------------------------------------------------ */

/**
 * Each internal reason, the code the client receives for it, and its HTTP
 * status. The reasons stay distinct for the shop pieces and the closed card;
 * the client's wire says no more than the Express map already tells this
 * client: a shop without a pin on their map is `shop_not_found` whatever the
 * cause, and every standing the map folds into `closed_now` (owner pause or
 * close, missed-jobs pause, fees overdue, other standing gates, a home printer
 * that is not closed by its own hours) is `shop_not_knockable`, with no other
 * field. Apps key their copy on the wire codes.
 */
export const KNOCK_REASONS = Object.freeze({
  shop_not_found: ['shop_not_found', 404],          // unknown, not approved, hidden from this client, other review data, own shop
  shop_suspended: ['shop_not_found', 404],          // the shop's account or approval is suspended: no pin
  service_not_listed: ['shop_not_found', 404],      // no public Express listing for the product: no pin
  service_coming_soon: ['service_coming_soon', 409], // the product is shown as SOON (Add products), for every shop
  express_off: ['express_off', 409],                // the shop turned Express off (the pin says so)
  service_not_offered: ['service_not_offered', 409], // the pin says product_not_offered (home pickup, home plans)
  shop_paused: ['shop_not_knockable', 409],         // the owner pressed Pause or closed the shop (a home printer is offline or paused)
  shop_paused_missed_jobs: ['shop_not_knockable', 409],
  shop_fees_overdue: ['shop_not_knockable', 409],
  shop_unavailable: ['shop_not_knockable', 409],    // another standing gate keeps it off Express
  home_not_closed_by_hours: ['shop_not_knockable', 409], // a home printer closed by GRIDGO's delivery hours, not its own
  shop_open: ['shop_open', 409],                    // open now: send the job the normal way (the pin says open)
  shop_app_outdated: ['shop_app_outdated', 409],
  night_knocks_off: ['night_knocks_off', 409],      // the shop's own choice: 9 PM until its next opening (`nextOpeningAt`)
});
/** The client's wire codes and their HTTP status. */
export const KNOCK_REFUSALS = Object.freeze(Object.fromEntries(Object.values(KNOCK_REASONS)));
export const knockRefusal = reason => { const [code, status] = KNOCK_REASONS[reason]; return { code, status }; };

const isShopMember = (store, shopId, userId) => shopId === userId
  || (store.shopMemberships || []).some(m => m.userId === userId && m.shopId === shopId && m.status !== 'removed');

/** The Express map's own listing filter for an unavailable pin (src/express-unavailable-shops.js). */
function mapListings(store, supplierId, productType, at) {
  return (store.catalogItems || []).filter(item => item.supplierId === supplierId
    && expressProductListing(item, productType) && !isQuoteListing(item)
    && !catalogItemBlockers(store, item, { publicOnly: true, at, express: true }).length);
}

/**
 * Can `client` (the acting client, from selectActorRole) knock on
 * `supplierId` for a job of `productType` now? Only a shop closed by its
 * weekly hours or a closed day can be knocked (CEO answer Q3). Returns
 * `{eligible, reason, nextOpeningAt}`; `reason` is a key of KNOCK_REASONS
 * (knockRefusal gives the client's code). The checks follow the Express map in
 * its own order (src/express-unavailable-shops.js): the pin first, then Express
 * off, the product, the standing it folds into closed_now, then open; opening
 * times come from the shop's hours (addOpeningMilliseconds), never a second
 * reading.
 */
export function knockEligibility(source, { client, supplierId, productType = 'documents', fulfillmentMode = 'pickup', at, blockers: shopBlockers = null }) {
  const store = approvedCatalogView(source);
  const refuse = (reason, extra = {}) => ({ eligible: false, reason, nextOpeningAt: null, ...extra });
  const profile = (store.supplierProfiles || []).find(p => p.userId === supplierId);
  const owner = (store.users || []).find(u => u.id === supplierId);
  if (!profile || !owner || !client) return refuse('shop_not_found');
  const approval = (store.approvalCases || []).find(c => c.userId === supplierId && c.kind === 'supplier');
  // The pin: exactly the map's visibility, before any standing. Suspension is
  // kept as its own reason inside; the client hears shop_not_found either way.
  const suspended = owner.accountStatus === 'suspended' || approval?.status === 'suspended';
  if (suspended || approval?.status !== 'approved' || (owner.accountStatus ?? 'active') !== 'active' || !sameReviewData(client, owner)
    || !shopVisibleTo(profile, client) || !Number.isFinite(profile.shop?.lat) || !Number.isFinite(profile.shop?.lng)
    || isShopMember(store, supplierId, client.id)) {
    return refuse(suspended ? 'shop_suspended' : 'shop_not_found');
  }
  if (productShownSoon(store, productType)) return refuse('service_coming_soon');
  const listings = mapListings(store, supplierId, productType, at);
  if (!listings.length) return refuse('service_not_listed');
  if (profile.expressEnabled === false || !listings.some(item => expressFlag(store.settings, item))) return refuse('express_off');
  const home = profile.homePrinter ? homePrinterStatus(store, profile, at) : null;
  if (home && ((fulfillmentMode !== 'delivery' && !home.allowHomePickup) || productType !== 'documents')) return refuse('service_not_offered');
  // Standing the map folds into closed_now: every case reaches the same answer.
  // The map passes its own blockers so a read with many closed pins builds them once.
  const blockers = (shopBlockers || supplierMatchBlockersFor(store, at))(supplierId, profile);
  const standing = blockers.includes('shop_missed_jobs') ? 'shop_paused_missed_jobs'
    : blockers.includes('shop_payment_overdue') ? 'shop_fees_overdue'
      : profile.isClosed === true || shopPaused(profile, at) || (home && (!profile.homePrinter.online || home.newOrdersPaused)) ? 'shop_paused'
        : blockers.some(code => code !== 'shop_closed') ? 'shop_unavailable' : null;
  if (standing) return refuse(standing);
  if (shopOpenForExpress(profile, store.settings, at)) return refuse('shop_open');
  // A home printer is closed by its own hours only as expressAvailability reads it.
  if (home && !(profile.homePrinter.onboardingLiveAt && profile.schedule && !isOpenAt(profile.schedule, at))) return refuse('home_not_closed_by_hours');
  const nextOpeningAt = nextOpeningFrom(profile, at);
  if (!nightKnocksOn(profile) && nightAlertsQuiet(profile, at)) return refuse('night_knocks_off', { nextOpeningAt });
  const recipients = new Set(expressKnockRecipients(store, supplierId));
  if (!store.deviceTokens?.some(device => recipients.has(device.userId) && acceptsExpressKnock(device))) {
    return refuse('shop_app_outdated', { nextOpeningAt });
  }
  return { eligible: true, reason: null, nextOpeningAt };
}

/* ------------------------------------------------------------------ */
/* The job: facts and the shop's list price, from the client's draft    */
/* ------------------------------------------------------------------ */

/** The draft the knock carries: the client's own, an unsent Express draft with ready files. */
export function knockDraft(store, client, cartId) {
  const cart = (store.carts || []).find(row => row.id === cartId);
  if (!cart || cart.clientId !== client.id) fail(404, 'cart_not_found');
  if (cart.orderType !== 'express') fail(409, 'express_draft_required');
  if (cart.state === 'discarded') fail(409, 'cart_discarded');
  if (cart.state !== 'draft') fail(409, 'cart_checked_out');
  const lines = (store.cartLines || []).filter(line => line.cartId === cart.id).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  if (!lines.length) fail(409, 'cart_discarded');
  if (lines.some(line => !line.expressPrint || typeof line.expressPrint !== 'object')) fail(409, 'express_draft_required');
  if (lines.some(line => line.expressPrint?.groupMemberId)) fail(409, 'group_checkout_required');
  // The client's own artwork, and the prepared copy the preview made from it.
  const ready = (fileId, own = true) => (store.files || []).some(file => file.fileId === fileId && (!own || file.ownerId === client.id)
    && file.state === 'ready' && !file.deleteRequestedAt && !file.deletedAt);
  if (lines.some(line => !line.artworkFileId || !ready(line.artworkFileId) || (line.expressPrint?.outputFileId && !ready(line.expressPrint.outputFileId, false)))) {
    fail(409, 'express_files_not_ready');
  }
  return { cart, lines };
}

/** Product, size, colour, quantity and fulfilment; nothing else about the job. */
export function knockFacts(cart, lines) {
  const productType = lines[0].expressPrint?.productType === 'plans' ? 'plans' : 'documents';
  return { productType, fulfillmentMode: cart.fulfillmentMode,
    items: lines.map(line => ({ paper: line.expressPrint.paper, colour: line.expressPrint.colour,
      ...(productType === 'plans' && line.expressPrint.planType ? { planType: line.expressPrint.planType } : {}),
      quantity: (line.documentPages?.printed || 1) * line.quantity })) };
}

/**
 * The shop's own price and per-line rate snapshot for this job from its list,
 * as its Express map card would price it if it were open: the draft builder's
 * lines on the shop's listings, without the GRIDGO fee or delivery. Null when
 * the shop cannot print it.
 */
export function knockPricing(store, client, cart, lines, supplierId, at) {
  const facts = { fulfillmentMode: cart.fulfillmentMode, dropoff: cart.defaultDropoff,
    expressOrder: createExpressSnapshot(cart, lines, at) };
  const body = draftBody(facts);
  const productType = body.productType || 'documents';
  const location = cart.fulfillmentMode === 'delivery' && cart.defaultDropoff ? cart.defaultDropoff : cart.expressLocation;
  let sequence = 0;
  try {
    return withClientCatalog(store, client, () => {
      const row = expressShopList(store, client, { location, fulfillmentMode: cart.fulfillmentMode, includeClosed: true, productType, forMap: true, trial:facts.expressOrder.paperPreview===true }, at)
        .find(shop => shop.supplierId === supplierId);
      if (!row) return null;
      const preview = { ...store, carts: [], cartLines: [], foundingTesters: [] };
      const priced = expressDraftLines(preview, client, row, body, { cartId: 'knock_price', id: prefix => `${prefix}_knock_${++sequence}`, at,
        productType, acceptFirst: true, routing: null, minimum: 0 });
      const listPriceMinor = priced.reduce((sum, line) => sum + expressLinePrice(line).lineSubtotalMinor, 0);
      const pricingSnapshot = priced.map(line => ({
        rateMinor: line.expressPrint.rateMinor,
        ...(line.expressPrint.priceSource ? {priceSource:line.expressPrint.priceSource,
          paper:line.expressPrint.paper,colour:line.expressPrint.colour} : {}),
        ...(line.expressPrint.marketResolved ? { marketResolved: line.expressPrint.marketResolved } : {}),
        ...(line.expressPrint.priceSource && line.expressPrint.paperStock ? { paperStock: line.expressPrint.paperStock } : {}),
        ...(line.expressPrint.pagePricing ? { pagePricing: structuredClone(line.expressPrint.pagePricing) } : {}),
      }));
      return { listPriceMinor, pricingSnapshot };
    });
  } catch (error) {
    if (error.status) return null;
    throw error;
  }
}

// A Knock can target a different shop from the draft. Only the print facts
// must match that draft. Check the target's amounts and sources against its
// own snapshot and list price before using any of them to select a listing.
function checkKnockPricing(row, lines) {
  const invalid = () => fail(409, 'knock_price_changed');
  const positive = n => Number.isSafeInteger(n) && n > 0;
  // Use the same label matching as expressCatalogOptions across shops.
  const stock = label => label?.trim().toLowerCase().replace(/\s+/g, ' ');
  const saved = row.pricing_snapshot;
  const total = Number(row.list_price_minor);
  if (!positive(total) || !Array.isArray(saved) || saved.length !== lines.length) invalid();
  let sum = 0n;
  for (const [index, line] of lines.entries()) {
    const print = line.expressPrint;
    const snap = saved[index];
    if (!positive(snap?.rateMinor) || !positive(line.quantity) || !positive(line.documentPages?.printed)) invalid();
    const tagged = snap.priceSource !== undefined;
    if (tagged) {
      if (!print.paperPreview || snap.paper !== print.paper || snap.colour !== print.colour ||
          !['shop', 'market', 'mixed'].includes(snap.priceSource) ||
          (print.productType === 'plans' && (snap.priceSource !== 'shop' || snap.marketResolved !== undefined)) ||
          (snap.paperStock !== undefined && (typeof snap.paperStock !== 'string' || !snap.paperStock.trim())) ||
          (print.paperStock && stock(print.paperStock) !== stock(snap.paperStock)) ||
          (row.facts.priceSource && row.facts.items?.[index]?.priceSource !== snap.priceSource)) invalid();
    } else if (print.priceSource || row.facts.priceSource || snap.paper !== undefined || snap.colour !== undefined ||
               snap.paperStock !== undefined || snap.marketResolved !== undefined) invalid();

    const tiers = new Map();
    if (print.pagePricing) {
      const pages = snap.pagePricing?.pages;
      if (!Array.isArray(pages) || !pages.length || pages.length !== print.pagePricing.pages.length ||
          !isDeepStrictEqual(snap.pagePricing, { pages, counts: print.pagePricing.counts,
            subtotalMinor: snap.pagePricing.subtotalMinor })) invalid();
      for (const [i, page] of pages.entries()) {
        if (!positive(page?.priceMinor) || !['bw', 'light', 'full'].includes(page.tier) ||
            (tagged ? !['market', 'shop'].includes(page.priceSource) : page.priceSource !== undefined)) invalid();
        const original = print.pagePricing.pages[i];
        const expected = { ...original, priceMinor: page.priceMinor };
        if (tagged) expected.priceSource = page.priceSource;
        if (!isDeepStrictEqual(page, expected)) invalid();
        const prior = tiers.get(page.tier);
        if (prior && (prior.priceMinor !== page.priceMinor || prior.priceSource !== page.priceSource)) invalid();
        tiers.set(page.tier, page);
      }
      if (sourceOf(pages) !== snap.priceSource) invalid();
      const representative = tiers.get('full') ?? tiers.get('light') ?? tiers.get('bw');
      if (tagged && representative.priceMinor !== snap.rateMinor) invalid();
    } else {
      if (snap.pagePricing !== undefined || snap.priceSource === 'mixed') invalid();
      tiers.set(print.colour === 'bw' ? 'bw' : 'full', snap);
    }
    if (snap.marketResolved === true) {
      if (snap.priceSource !== 'shop') invalid();
    } else if (snap.marketResolved !== undefined) {
      const borrowed = snap.marketResolved?.borrowedTiers;
      if (!Array.isArray(borrowed) || !borrowed.length || new Set(borrowed).size !== borrowed.length ||
          borrowed.some(tier => tiers.get(tier)?.priceSource !== 'shop') ||
          !isDeepStrictEqual(snap.marketResolved, { borrowedTiers: borrowed })) invalid();
    }
    try {
      sum += BigInt(expressLinePrice({ ...line, expressPrint: snap }).lineSubtotalMinor);
    } catch (error) {
      if (error.status) invalid();
      throw error;
    }
  }
  if (sum !== BigInt(total) || (row.facts.priceSource && row.facts.priceSource !== sourceOf(saved))) invalid();
  return total;
}

/** Active owner and staff members (with job alerts on) who receive `express_knock`. */
export function expressKnockRecipients(store, shopId) {
  if (!supplierCanWork(store, shopId)) return [];
  const users = new Map((store.users || []).map(row => [row.id, row]));
  return activeShopMemberIds(store, shopId).filter(userId => {
    const person = users.get(userId);
    if (!person || (person.accountStatus ?? 'active') !== 'active') return false;
    if ((store.shopTeamMemberSettings || []).some(row => row.shopId === shopId && row.userId === userId && row.jobAlerts === false)) return false;
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Limits, create, read                                                 */
/* ------------------------------------------------------------------ */

const manilaMidnight = at => Date.parse(`${manilaDay(at)}T00:00:00+08:00`);

/** Today's count (Manila day) and the latest knock on this shop, in one read. */
export async function knockLimits(database, { clientId, supplierId, at, settings }) {
  const { knockWaitMinutes, knocksPerClientPerDay } = shopMoneySettings(settings);
  const { rows: [row] } = await database.query(`SELECT
      (SELECT count(*)::int FROM express_knocks WHERE client_id=$1 AND created_at >= $3) AS today,
      (SELECT max(created_at) FROM express_knocks WHERE client_id=$1 AND supplier_id=$2) AS last_at,
      (SELECT max(expires_at) FROM express_knocks WHERE client_id=$1 AND supplier_id=$2 AND status='waiting') AS waiting_until`,
  [clientId, supplierId, iso(manilaMidnight(at))]);
  const now = Date.parse(at);
  const again = Math.max(row.last_at ? Date.parse(row.last_at) + knockWaitMinutes * 60000 : 0,
    row.waiting_until ? Date.parse(row.waiting_until) : 0);
  return { knocksLeftToday: Math.max(0, knocksPerClientPerDay - row.today), nextKnockAt: again > now ? iso(again) : null,
    tomorrow: iso(manilaMidnight(at) + DAY), waitMinutes: knockWaitMinutes };
}

const AUDIT_ACTOR = { client: { role: 'client', actorName: 'Client' }, system: { role: 'system' } };
const knockAudit = (database, action, knock, at, actor = AUDIT_ACTOR.system, extraDetail = {}) => appendDirectAudit(database, {
  actor, action: `express_knock.${action}`, entityType: 'express_knock', entityId: knock.id,
  ...(extraDetail.orderId ? { orderId: extraDetail.orderId } : {}),
  detail: { supplierId: knock.supplier_id ?? knock.supplierId, status: action === 'created' ? 'waiting' : action, ...extraDetail },
}, at);

/** At most this many knocks end per sweep tick, so a backlog after an outage never holds the lock long. */
export const EXPIRE_BATCH = 100;

/**
 * Ends waiting knocks whose wait is over at `expires_at`, writing audit and
 * the approved Q11 client notice ("<shop> didn't answer in time"). Never counts
 * as a missed job and never triggers the missed-job pause.
 */
export async function expireKnocks(database, at, {
  clientId = null,
  limit = EXPIRE_BATCH,
  id = prefix => `${prefix}_${randomUUID()}`,
  loadNotificationStore = loadExpressNotificationStore,
  onNotifications = null,
} = {}) {
  const { rows } = await database.query(`UPDATE express_knocks SET status='expired', closed_at=expires_at
    WHERE id IN (SELECT id FROM express_knocks WHERE status='waiting' AND expires_at <= $1 AND ($2::text IS NULL OR client_id=$2)
      ORDER BY expires_at, id LIMIT $3)
    RETURNING id, client_id, supplier_id, expires_at`, [at, clientId, limit]);
  for (const knock of rows) await knockAudit(database, 'expired', knock, at);
  if (rows.length) {
    const clientIds = [...new Set(rows.map(row => row.client_id))];
    const supplierIds = [...new Set(rows.map(row => row.supplier_id))];
    const deliveryStore = await loadNotificationStore(database, { clientIds, supplierIds });
    const profiles = new Map((deliveryStore.supplierProfiles || []).map(p => [p.userId, p]));
    const users = new Map((deliveryStore.users || []).map(u => [u.id, u]));
    const admins = privilegedAdminMemberships(deliveryStore);
    const notifications = [];
    const invalidateUsers = new Set([...clientIds, ...admins.map(a => a.userId)]);
    for (const supplierId of supplierIds) {
      for (const memberId of activeShopMemberIds(deliveryStore, supplierId)) invalidateUsers.add(memberId);
    }
    const adminCounts = { live: [], review: [] };
    for (const knock of rows) {
      const shopName = knockShopName(profiles.get(knock.supplier_id));
      const notice = knockAnswerNotice({ status: 'expired', shopName });
      const review = users.get(knock.client_id)?.reviewData === true;
      (review ? adminCounts.review : adminCounts.live).push(knock.id);
      notifications.push({
        id: id('ntf'),
        userId: knock.client_id,
        appRole: 'client',
        type: notice.type,
        knockId: knock.id,
        knockStatus: 'expired',
        title: notice.title,
        body: notice.body,
        occurrenceKey: `express-knock-answer:${knock.id}`,
        ...(review ? { reviewData: true } : {}),
        read: false,
        at,
      });
    }
    // At most one inbox-only grouped notice per admin per expiry sweep (no push flood).
    for (const [bucket, ids] of [['live', adminCounts.live], ['review', adminCounts.review]]) {
      if (!ids.length) continue;
      const review = bucket === 'review';
      const title = ids.length === 1 ? 'Knock expired without answer' : `${ids.length} knocks expired without answer`;
      const body = ids.length === 1
        ? 'A closed shop did not answer a knock before the wait ended.'
        : `${ids.length} knocks expired without an answer before their wait ended.`;
      for (const admin of admins) {
        notifications.push({
          id: id('ntf'),
          userId: admin.userId,
          appRole: admin.role,
          type: 'ops_express_knock_expired',
          ...(ids.length === 1 ? { knockId: ids[0] } : { knockIds: ids }),
          knockCount: ids.length,
          title,
          body,
          occurrenceKey: `ops-express-knock-expired:${bucket}:${ids[0]}:${ids.length}:${admin.userId}:${admin.role}`,
          ...(review ? { reviewData: true } : {}),
          push: false,
          read: false,
          at,
        });
      }
    }
    queueInvalidate(deliveryStore, { resource: 'notifications', userIds: [...invalidateUsers] });
    if (onNotifications) await onNotifications(deliveryStore, notifications, at);
    else await appendDirectNotifications(database, notifications);
  }
  return rows.length;
}

/** The sweep's precheck: one indexed probe while nothing is due. */
export async function knocksDue(database, at) {
  return (await database.query("SELECT 1 FROM express_knocks WHERE status='waiting' AND expires_at <= $1 LIMIT 1", [at])).rowCount > 0;
}

/** Discard holds the same domain lock as knock creation and acceptance.
 * A waiting row stops protecting the draft at expiry, even before the sweep. */
export async function draftHasWaitingKnock(database, clientId, cartId, at) {
  const result = await database.query(`SELECT 1 FROM express_knocks
    WHERE client_id=$1 AND cart_id=$2
      AND ((status='waiting' AND expires_at > $3) OR (status='accepted' AND order_id IS NULL))
    LIMIT 1`, [clientId, cartId, at]);
  return result.rowCount > 0;
}

/**
 * CEO answer Q8: when the client sends a job to a shop (an Express order is
 * created for them), each of their waiting knocks ends at once, in the same
 * transaction. Returns the ended knocks; the caller audits them in its save().
 */
export async function withdrawKnocks(database, clientIds, at) {
  if (!clientIds.length) return [];
  const { rows } = await database.query(`UPDATE express_knocks SET status='withdrawn', closed_at=$2
    WHERE client_id=ANY($1::text[]) AND status='waiting' AND expires_at > $2 RETURNING id, supplier_id`, [clientIds, at]);
  return rows;
}

const projectionSql = `SELECT k.id, k.supplier_id, k.facts, k.distance_meters, k.status, k.created_at, k.expires_at, k.answered_at, k.order_id,
    CASE WHEN p.home_printer IS NOT NULL THEN COALESCE(NULLIF(p.home_printer->>'barangay',''),'Barangay unavailable')
      ELSE COALESCE(NULLIF(p.shop_name,''),'Shop') END AS shop_name
  FROM express_knocks k LEFT JOIN supplier_profiles p ON p.user_id=k.supplier_id`;

/** The knocking client's view: no list price, no client facts beyond their own job. */
export function publicKnock(row, at) {
  const expired = row.status === 'waiting' && Date.parse(row.expires_at) <= Date.parse(at);
  return { id: row.id, supplierId: row.supplier_id, shopName: row.shop_name, status: expired ? 'expired' : row.status,
    job: row.facts, distanceMeters: row.distance_meters, createdAt: iso(Date.parse(row.created_at)),
    expiresAt: iso(Date.parse(row.expires_at)), answeredAt: row.answered_at ? iso(Date.parse(row.answered_at)) : null,
    ...(row.order_id ? { orderId: row.order_id } : {}) };
}

/**
 * The shop's view (owner and staff alike): job facts,
 * `needed: "now"`, shop's own `listPriceMinor`, rounded distance, and expiry.
 * Never carries client identity, phone, email, location, or file details.
 */
export function shopKnock(row, at) {
  const expired = row.status === 'waiting' && Date.parse(row.expires_at) <= Date.parse(at);
  const status = expired ? 'expired' : row.status;
  const { bigOrderDecision, ...job } = row.facts;
  return {
    id: row.id,
    status,
    job,
    needed: 'now',
    listPriceMinor: Number(row.list_price_minor),
    distanceMeters: row.distance_meters,
    createdAt: iso(Date.parse(row.created_at)),
    expiresAt: iso(Date.parse(row.expires_at)),
    answeredAt: row.answered_at ? iso(Date.parse(row.answered_at)) : null,
    ...(row.order_id ? { orderId: row.order_id } : {}),
    ...(status === 'withdrawn' ? { statusMessage: 'This client found another shop' } : {}),
  };
}

export async function readKnock(database, { id, clientId, at, settings }) {
  const { rows: [row] } = await database.query(`${projectionSql} WHERE k.id=$1 AND k.client_id=$2`, [id, clientId]);
  if (!row) fail(404, 'knock_not_found');
  const limits = await knockLimits(database, { clientId, supplierId: row.supplier_id, at, settings });
  return { knock: publicKnock(row, at), nextKnockAt: limits.nextKnockAt, knocksLeftToday: limits.knocksLeftToday };
}

/* ------------------------------------------------------------------ */
/* Closed card facts on the Express map (piece S7)                      */
/* ------------------------------------------------------------------ */

/**
 * The reading client's knocks for every closed card of one map read, in one
 * indexed query (never one per shop): this Manila day's count, and per shop the
 * latest knock that still matters (made today, within the wait, or waiting).
 */
export async function readerKnockState(database, { clientId, at, settings }) {
  const { knockWaitMinutes, knocksPerClientPerDay } = shopMoneySettings(settings);
  const midnight = manilaMidnight(at), waitMs = knockWaitMinutes * 60000;
  const { rows } = await database.query(`SELECT DISTINCT ON (supplier_id) id, supplier_id, status, created_at, expires_at, order_id,
      count(*) FILTER (WHERE created_at >= $2) OVER () AS today
    FROM express_knocks WHERE client_id=$1 AND (created_at >= $3 OR status='waiting')
    ORDER BY supplier_id, created_at DESC, id DESC`, [clientId, iso(midnight), iso(Math.min(midnight, Date.parse(at) - waitMs))]);
  return { knocksLeftToday: Math.max(0, knocksPerClientPerDay - (rows[0] ? Number(rows[0].today) : 0)),
    tomorrow: iso(midnight + DAY), waitMs, bySupplier: new Map(rows.map(row => [row.supplier_id, row])) };
}

/**
 * The `knock` object of one closed card: the reading client's latest knock on
 * this shop and whether `POST /express/knocks` would take one now. Limits
 * precede shop reasons except when a lost registration must hide the button.
 */
export function closedCardKnock(state, verdict, supplierId, at) {
  const row = state.bySupplier.get(supplierId) || null;
  const now = Date.parse(at);
  const waiting = row?.status === 'waiting' && Date.parse(row.expires_at) > now;
  let again = row ? Math.max(Date.parse(row.created_at) + state.waitMs, waiting ? Date.parse(row.expires_at) : 0) : 0;
  if (!state.knocksLeftToday) again = Math.max(again, Date.parse(state.tomorrow));
  const nextKnockAt = again > now ? iso(again) : null;
  // Report lost support even when the card also carries a client limit.
  const reason = verdict.reason === 'shop_app_outdated' ? verdict.reason
    : nextKnockAt ? (state.knocksLeftToday ? 'knock_too_soon' : 'knock_daily_limit')
    : verdict.eligible ? null : knockRefusal(verdict.reason).code;
  return { canKnock: reason === null, reason, id: row?.id ?? null,
    // Limits still win on the wire. The card must hide the button even
    // when the client also has a cooldown or exhausted the daily budget.
    ...(verdict.reason === 'night_knocks_off' ? { nightKnocksOff: true } : {}),
    status: !row ? null : row.status === 'waiting' && !waiting ? 'expired' : row.status,
    expiresAt: row ? iso(Date.parse(row.expires_at)) : null, nextKnockAt, knocksLeftToday: state.knocksLeftToday,
    ...(row?.order_id ? { orderId: row.order_id } : {}) };
}

/**
 * `POST /express/drafts` with `knock: true` (switch on only): the client may
 * make the draft a knock needs for a shop that is closed, only when that client
 * could knock on it now. Same refusals as POST /express/knocks, in its order
 * (limits, then the shop); nothing is written by a refusal. The draft itself is
 * an ordinary Express draft: checkout and send still refuse a closed shop with
 * `express_shop_unavailable`, so only POST /express/knocks can use it.
 */
export async function assertKnockDraft(database, store, { client, body, at }) {
  if (!client || client.role !== 'client') fail(403, 'membership_required');
  if (typeof body.supplierId !== 'string' || !body.supplierId.trim() || body.supplierId.length > 200 || body.selection != null) fail(400, 'invalid_knock');
  const limits = await knockLimits(database, { clientId: client.id, supplierId: body.supplierId, at, settings: store.settings });
  if (limits.nextKnockAt) fail(409, 'knock_too_soon', { nextKnockAt: limits.nextKnockAt, knocksLeftToday: limits.knocksLeftToday });
  if (!limits.knocksLeftToday) fail(409, 'knock_daily_limit', { nextKnockAt: limits.tomorrow, knocksLeftToday: 0 });
  const verdict = knockEligibility(store, { client, supplierId: body.supplierId, productType: body.productType || 'documents',
    fulfillmentMode: body.fulfillmentMode, at });
  if (!verdict.eligible) {
    const { code, status } = knockRefusal(verdict.reason);
    fail(status, code, code === 'night_knocks_off' && verdict.nextOpeningAt ? { nextOpeningAt: verdict.nextOpeningAt } : {});
  }
}

export function knockBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['cartId', 'supplierId'].includes(key))
    || typeof body.cartId !== 'string' || typeof body.supplierId !== 'string' || !body.cartId.trim() || !body.supplierId.trim()
    || body.cartId.length > 200 || body.supplierId.length > 200 || /\0/.test(body.cartId + body.supplierId)) fail(400, 'invalid_knock');
  return { cartId: body.cartId.trim(), supplierId: body.supplierId.trim() };
}

/**
 * POST /express/knocks, inside the caller's transaction under the domain lock.
 * `loadStore(cartId, supplierId)` returns the scoped graph (loadKnockStore).
 */
export async function createKnock(database, { client, paperPreview = false, body, at, id, settings, loadStore, onNotifications = null, policy = null }) {
  const { cartId, supplierId } = knockBody(body);
  // A knock whose wait ended is closed first, so the one-waiting rule holds.
  await expireKnocks(database, at, { clientId: client.id, limit: 1000, id, onNotifications });
  // The limits are two indexed counts: refuse before reading the draft and shop.
  const limits = await knockLimits(database, { clientId: client.id, supplierId, at, settings });
  if (limits.nextKnockAt) fail(409, 'knock_too_soon', { nextKnockAt: limits.nextKnockAt, knocksLeftToday: limits.knocksLeftToday });
  if (!limits.knocksLeftToday) fail(409, 'knock_daily_limit', { nextKnockAt: limits.tomorrow, knocksLeftToday: 0 });
  const store = await loadStore(cartId, supplierId);
  const { cart, lines } = knockDraft(store, client, cartId);
  if (paperPreview !== (lines[0]?.expressPrint?.paperPreview === true)) fail(409,'express_preview_required');
  const facts = knockFacts(cart, lines);
  if (policy) facts.bigOrderDecision = directOrderDecision(policy, lines.map(line => ({ line, express: facts.productType })), at);
  const verdict = knockEligibility(store, { client, supplierId, productType: facts.productType, fulfillmentMode: facts.fulfillmentMode, at });
  if (!verdict.eligible) {
    const { code, status } = knockRefusal(verdict.reason);
    fail(status, code, code === 'night_knocks_off' && verdict.nextOpeningAt ? { nextOpeningAt: verdict.nextOpeningAt } : {});
  }
  if (paperPreview) await loadMarketPolicy(database,store);
  const priced = knockPricing(store, client, cart, lines, supplierId, at);
  if (!priced || !Number.isSafeInteger(priced.listPriceMinor)) fail(409, 'service_not_offered');
  const deliveryMinimum = lines[0]?.expressPrint?.deliveryMinimumMinor ?? expressDeliveryMinimumMinor(store.settings);
  if (cart.fulfillmentMode === 'delivery' && BigInt(priced.listPriceMinor) < BigInt(deliveryMinimum)) {
    fail(409, 'express_delivery_minimum_not_met', {}, 'Delivery needs the minimum printing subtotal. Switch to pickup for no minimum.');
  }
  const profile = store.supplierProfiles.find(p => p.userId === supplierId);
  const point = cart.fulfillmentMode === 'delivery' && cart.defaultDropoff ? cart.defaultDropoff : cart.expressLocation;
  const priceSource = sourceOf(priced.pricingSnapshot);
  if (priceSource) {
    facts.priceSource = priceSource;
    facts.items.forEach((item,index) => { item.priceSource = priced.pricingSnapshot[index].priceSource; });
  }
  const knock = { id: id('knk'), client_id: client.id, supplier_id: supplierId, cart_id: cart.id, facts,
    list_price_minor: priced.listPriceMinor, pricing_snapshot: priced.pricingSnapshot,
    distance_meters: shopDistance(profile, point), status: 'waiting',
    created_at: at, expires_at: iso(Date.parse(at) + limits.waitMinutes * 60000) };
  await database.query(`INSERT INTO express_knocks (id, client_id, supplier_id, cart_id, facts, list_price_minor, pricing_snapshot, distance_meters, status, created_at, expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)`, [knock.id, knock.client_id, knock.supplier_id, knock.cart_id, knock.facts,
    knock.list_price_minor, JSON.stringify(knock.pricing_snapshot), knock.distance_meters, knock.status, knock.created_at, knock.expires_at]);
  await knockAudit(database, 'created', knock, at, AUDIT_ACTOR.client);

  // Piece S3: one grouped notice per shop while knocks are unanswered, to the
  // owner and every active staff member with job alerts on.
  const { rows: waitingRows } = await database.query(
    `SELECT id, supplier_id, facts, distance_meters, status, created_at, expires_at
     FROM express_knocks
     WHERE supplier_id=$1 AND status='waiting' AND expires_at > $2
     ORDER BY created_at DESC, id DESC`,
    [supplierId, at],
  );
  const recipients = expressKnockRecipients(store, supplierId);
  const admins = privilegedAdminMemberships(store);
  const copy = expressKnockCopy(waitingRows);
  const knockIds = waitingRows.map(r => r.id);
  const maxExpiresAt = iso(Math.max(...waitingRows.map(r => Date.parse(r.expires_at))));
  const review = client.reviewData === true;
  const notifications = [];
  for (const userId of recipients) {
    notifications.push({
      id: id('ntf'),
      userId,
      appRole: 'supplier',
      shopId: supplierId,
      type: 'express_knock',
      ...(waitingRows.length === 1 ? { knockId: waitingRows[0].id } : {}),
      knockIds,
      knockCount: waitingRows.length,
      expiresAt: maxExpiresAt,
      title: copy.title,
      body: copy.body,
      occurrenceKey: `express-knock:${knock.id}:${userId}`,
      ...(review ? { reviewData: true } : {}),
      read: false,
      at,
    });
  }
  for (const admin of admins) {
    notifications.push({
      id: id('ntf'),
      userId: admin.userId,
      appRole: admin.role,
      type: 'ops_express_knock',
      knockId: knock.id,
      title: 'Closed shop knocked',
      body: 'A client knocked on a closed shop for an Express job.',
      occurrenceKey: `ops-express-knock:${knock.id}:${admin.userId}:${admin.role}`,
      ...(review ? { reviewData: true } : {}),
      read: false,
      at,
    });
  }
  store.expressKnocks = waitingRows.map(r => ({
    id: r.id,
    supplierId: r.supplier_id,
    status: r.status,
    expiresAt: iso(Date.parse(r.expires_at)),
  }));
  queueInvalidate(store, { resource: 'notifications', userIds: [...new Set([...recipients, ...admins.map(a => a.userId)])] });
  if (onNotifications) await onNotifications(store, notifications, at);
  else await appendDirectNotifications(database, notifications);

  const { rows: [row] } = await database.query(`${projectionSql} WHERE k.id=$1`, [knock.id]);
  // The next knock on this shop is possible when this one's wait ends.
  return { knock: publicKnock(row, at), nextKnockAt: knock.expires_at, knocksLeftToday: limits.knocksLeftToday - 1 };
}

/* ------------------------------------------------------------------ */
/* Shop-side reads and answers (pieces S3 & S4)                         */
/* ------------------------------------------------------------------ */

const shopSelectSql = `SELECT id, supplier_id, facts, list_price_minor, distance_meters, status, created_at, expires_at, answered_at, order_id
  FROM express_knocks`;

/** GET /me/knocks: waiting unexpired knocks for this shop, newest first. */
export async function listShopKnocks(database, { supplierId, at, limit = 50 }) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 50));
  const [{ rows }, { rows: [tally] }] = await Promise.all([
    database.query(
      `${shopSelectSql} WHERE supplier_id=$1 AND status='waiting' AND expires_at > $2
       ORDER BY created_at DESC, id DESC LIMIT $3`,
      [supplierId, at, bounded],
    ),
    database.query(
      `SELECT count(*)::int AS total FROM express_knocks WHERE supplier_id=$1 AND status='waiting' AND expires_at > $2`,
      [supplierId, at],
    ),
  ]);
  return { count: tally?.total ?? rows.length, knocks: rows.map(row => shopKnock(row, at)) };
}

/** GET /me/knocks/:id: one knock for this shop (any status so closed/withdrawn copy renders). */
export async function readShopKnock(database, { id, supplierId, at }) {
  const { rows: [row] } = await database.query(`${shopSelectSql} WHERE id=$1 AND supplier_id=$2`, [id, supplierId]);
  if (!row) fail(404, 'knock_not_found');
  return { knock: shopKnock(row, at) };
}

function assertKnockWaiting(row, at) {
  if (!row) fail(404, 'knock_not_found');
  if (row.status === 'expired' || (row.status === 'waiting' && Date.parse(row.expires_at) <= Date.parse(at))) {
    fail(409, 'knock_expired');
  }
  if (row.status === 'withdrawn') {
    fail(409, 'knock_withdrawn', { statusMessage: 'This client found another shop' });
  }
  if (row.status !== 'waiting') {
    fail(409, 'knock_already_answered', { status: row.status, ...(row.order_id ? { orderId: row.order_id } : {}) });
  }
}

/**
 * POST /me/knocks/:id/decline ("Not today"): ends the knock without charge,
 * notifies the client with CEO Q8 wording, and never counts as a missed job.
 */
export async function declineShopKnock(database, {
  id: knockId,
  user,
  at,
  createId,
  loadNotificationStore = loadExpressNotificationStore,
  onNotifications = null,
}) {
  const { rows: [row] } = await database.query(
    `SELECT id, client_id, supplier_id, facts, list_price_minor, distance_meters, status, created_at, expires_at, answered_at, order_id
     FROM express_knocks WHERE id=$1 AND supplier_id=$2 FOR UPDATE`,
    [knockId, user.id],
  );
  assertKnockWaiting(row, at);
  const actorId = actorUserId(user);
  const { rows: [updated] } = await database.query(
    `UPDATE express_knocks SET status='declined', answered_at=$2, answered_by=$3, closed_at=$2
     WHERE id=$1 AND status='waiting'
     RETURNING id, client_id, supplier_id, facts, list_price_minor, distance_meters, status, created_at, expires_at, answered_at, order_id`,
    [row.id, at, actorId],
  );
  if (!updated) fail(409, 'knock_already_answered');
  await knockAudit(database, 'declined', updated, at, { id: actorId, role: 'supplier', actorName: user.name || 'Shop' });

  const deliveryStore = await loadNotificationStore(database, { clientIds: [updated.client_id], supplierIds: [updated.supplier_id] });
  const profile = (deliveryStore.supplierProfiles || []).find(p => p.userId === updated.supplier_id);
  const shopName = knockShopName(profile);
  const notice = knockAnswerNotice({ status: 'declined', shopName });
  const review = (deliveryStore.users || []).find(u => u.id === updated.client_id)?.reviewData === true;
  const admins = privilegedAdminMemberships(deliveryStore);
  const notifications = [{
    id: createId('ntf'),
    userId: updated.client_id,
    appRole: 'client',
    type: notice.type,
    knockId: updated.id,
    knockStatus: 'declined',
    title: notice.title,
    body: notice.body,
    occurrenceKey: `express-knock-answer:${updated.id}`,
    ...(review ? { reviewData: true } : {}),
    read: false,
    at,
  }];
  for (const admin of admins) {
    notifications.push({
      id: createId('ntf'),
      userId: admin.userId,
      appRole: admin.role,
      type: 'ops_express_knock_declined',
      knockId: updated.id,
      title: 'Closed shop declined knock',
      body: 'A closed shop declined a knock for today.',
      occurrenceKey: `ops-express-knock-declined:${updated.id}:${admin.userId}:${admin.role}`,
      ...(review ? { reviewData: true } : {}),
      read: false,
      at,
    });
  }
  const invalidateUsers = [...new Set([
    updated.client_id,
    ...activeShopMemberIds(deliveryStore, updated.supplier_id),
    ...admins.map(a => a.userId),
  ])];
  queueInvalidate(deliveryStore, { resource: 'notifications', userIds: invalidateUsers });
  if (onNotifications) await onNotifications(deliveryStore, notifications, at);
  else await appendDirectNotifications(database, notifications);

  return { knock: shopKnock(updated, at) };
}

/**
 * POST /me/knocks/:id/accept ("Yes, I'll take it", piece S4):
 * Creates the normal accept-first Express order for this shop only (no reroute),
 * bypassing `shop_closed` for this order only while the shop stays closed to
 * every other client, priced at the knock's `list_price_minor` snapshot, and
 * opens the normal 60-second Express acceptance window.
 */
export async function acceptShopKnock(database, {
  id: knockId,
  user,
  at,
  createId,
  loadAcceptStore,
  save,
}) {
  const { rows: [row] } = await database.query(
    `SELECT id, client_id, supplier_id, cart_id, facts, list_price_minor, pricing_snapshot, distance_meters, status, created_at, expires_at, answered_at, order_id
     FROM express_knocks WHERE id=$1 AND supplier_id=$2 FOR UPDATE`,
    [knockId, user.id],
  );
  assertKnockWaiting(row, at);

  const actorId = actorUserId(user);
  const store = await loadAcceptStore({
    clientId: row.client_id,
    cartId: row.cart_id,
    supplierId: row.supplier_id,
    callerUserId: actorId,
    at,
  });
  if (!supplierCanWork(store, row.supplier_id)) fail(403, 'supplier_not_approved');
  const profile = (store.supplierProfiles || []).find(p => p.userId === row.supplier_id);
  const blockers = supplierMatchBlockersFor(store, at)(row.supplier_id, profile);
  if (blockers.some(code => ['shop_payment_overdue', 'shop_missed_jobs'].includes(code))) fail(409, 'shop_new_jobs_paused');
  if (!profile || profile.expressEnabled === false || profile.isClosed === true || shopPaused(profile, at)
    || blockers.some(code => code !== 'shop_closed')) {
    fail(409, 'express_shop_unavailable');
  }

  const clientUser = (store.users || []).find(u => u.id === row.client_id);
  if (!clientUser || (clientUser.accountStatus ?? 'active') !== 'active') fail(409, 'knock_unavailable');
  let clientActor;
  try { clientActor = selectActorRole(store, clientUser, 'client', { restrictMemberships: true }); }
  catch { fail(409, 'knock_unavailable'); }

  let origCart, origLines;
  try { ({ cart: origCart, lines: origLines } = knockDraft(store, clientActor, row.cart_id)); }
  catch (error) {
    if (error?.code === 'cart_checked_out') fail(409, 'knock_withdrawn', { statusMessage: 'This client found another shop' });
    if (error?.status) fail(409, 'knock_unavailable');
    throw error;
  }

  const expectedListPriceMinor = checkKnockPricing(row, origLines);
  const facts = {
    fulfillmentMode: origCart.fulfillmentMode,
    dropoff: origCart.defaultDropoff,
    expressOrder: createExpressSnapshot(origCart, origLines, at),
  };
  const body = draftBody(facts);
  if (facts.expressOrder.paperPreview) {
    for (const [index, file] of body.files.entries()) {
      const stock = row.pricing_snapshot?.[index]?.paperStock;
      if (stock) file.paperStock = stock;
    }
  }
  // The links the client's knock checked (src/server.js) stay on the draft.
  body.files = body.files.map((file, index) => origLines[index]?.artworkLinks?.length
    ? { ...file, artworkLinks: structuredClone(origLines[index].artworkLinks) } : file);
  const productType = body.productType || 'documents';
  const location = origCart.fulfillmentMode === 'delivery' && origCart.defaultDropoff ? origCart.defaultDropoff : origCart.expressLocation;

  const placeOrder = () => withClientCatalog(store, clientActor, () => {
    const shopRow = expressShopList(store, clientActor, {
      location,
      fulfillmentMode: origCart.fulfillmentMode,
      trial:facts.expressOrder.paperPreview===true,
      includeClosed: true,
      productType,
      acceptFirst: true,
    }, at).find(shop => shop.supplierId === row.supplier_id);
    if (!shopRow) fail(409, 'express_shop_unavailable');

    const draft = createExpressDraft(store, clientActor, { ...body, supplierId: row.supplier_id }, createId, at, null, null, {
      allowClosedKnock: true,
      shopRows: [shopRow],
      knockPricingSnapshot: row.pricing_snapshot,
      knockListPriceMinor: expectedListPriceMinor,
      designLinks: 'draft',
    }).body;
    const knockCart = store.carts.find(c => c.id === draft.cartId);
    const origChoice = (store.voucherCartChoices || []).find(c => c.id === origCart.id);
    if (origChoice?.voucherId && !origChoice.removed) {
      (store.voucherCartChoices ||= []).push({ id: knockCart.id, voucherId: origChoice.voucherId, removed: false });
    }
    const result = checkoutBasket(
      store,
      clientActor,
      knockCart,
      { looksRight: true, expressConfirmation: draft.confirmation },
      createId,
      at,
      checkedArtworkRequest((store.cartLines || []).filter(line => line.cartId === knockCart.id)),
      { decision: row.facts.bigOrderDecision, knock: { id: row.id, supplierId: row.supplier_id, sourceCartId: origCart.id } },
    );
    return store.orders.find(o => o.id === result.order.id);
  });

  // Keep market-only listings visible for this job alone. The draft uses
  // each file's checked snapshot, never this shop-wide policy, for prices.
  const rates = facts.expressOrder.paperPreview && frozenMarketRates(row.pricing_snapshot);
  let order;
  if (rates) {
    const current = store.marketPolicies;
    applyFrozenMarket(store, row.supplier_id, rates);
    try { order = placeOrder(); }
    finally { store.marketPolicies = current; }
  } else order = placeOrder();
  if (!order || order.supplierSubtotalMinor !== expectedListPriceMinor) fail(409, 'knock_price_changed');

  // Close the client's original Express draft while the knock order is live so
  // it cannot be sent to another shop; refusal/miss reopens it for Try another shop.
  origCart.state = 'discarded';
  origCart.updatedAt = at;
  origCart.version = (origCart.version || 1) + 1;

  // Mark THIS knock accepted before save() runs withdrawKnocks, so save()
  // withdraws only the client's other waiting knocks on other shops.
  const { rows: [updated] } = await database.query(
    `UPDATE express_knocks SET status='accepted', answered_at=$2, answered_by=$3, closed_at=$2, order_id=$4
     WHERE id=$1 AND status='waiting' AND expires_at > $2
     RETURNING id, supplier_id, facts, list_price_minor, distance_meters, status, created_at, expires_at, answered_at, order_id`,
    [row.id, at, actorId, order.id],
  );
  if (!updated) fail(409, 'knock_already_answered');

  const shopName = knockShopName(profile);
  const notice = knockAnswerNotice({ status: 'accepted', shopName });
  (store.notifications ||= []).push({
    id: createId('ntf'),
    at,
    userId: row.client_id,
    appRole: 'client',
    type: notice.type,
    orderId: order.id,
    knockId: row.id,
    knockStatus: 'accepted',
    title: notice.title,
    body: notice.body,
    occurrenceKey: `express-knock-answer:${row.id}`,
    read: false,
  });
  for (const admin of privilegedAdminMemberships(store)) {
    store.notifications.push({
      id: createId('ntf'),
      at,
      userId: admin.userId,
      appRole: admin.role,
      type: 'ops_express_knock_accepted',
      orderId: order.id,
      knockId: row.id,
      title: 'Closed shop accepted knock',
      body: 'A closed shop accepted a knock and opened the Express acceptance window.',
      occurrenceKey: `ops-express-knock-accepted:${row.id}:${admin.userId}:${admin.role}`,
      read: false,
    });
  }
  // Append the shop actor's audit entry LAST so deriveDomainEvents attributes
  // this transaction to the shop member, never silencing the client's push.
  (store.auditLog ||= []).push({
    id: createId('aud'),
    at,
    actorId,
    actorRole: 'supplier',
    action: 'express_knock.accepted',
    entityType: 'express_knock',
    entityId: row.id,
    orderId: order.id,
    detail: { supplierId: row.supplier_id, status: 'accepted', orderId: order.id },
  });
  queueInvalidate(store, { resource: 'notifications', userIds: activeShopMemberIds(store, row.supplier_id) });

  await save(store);
  return { knock: shopKnock(updated, at), orderId: order.id, order: publicOrderFor(order, user, store) };
}

/** Client routes: POST /express/knocks, GET /express/knocks/:id. */
export const KNOCK_PATH = /^\/express\/knocks\/([^/]+)$/;
/** Shop routes: GET /me/knocks, GET /me/knocks/:id, POST /me/knocks/:id/{accept,decline}. */
export const SHOP_KNOCKS_PATH = '/me/knocks';
export const SHOP_KNOCK_PATH = /^\/me\/knocks\/([^/]+)$/;
export const SHOP_KNOCK_ACTION_PATH = /^\/me\/knocks\/([^/]+)\/(accept|decline)$/;
export const isKnockRoute = pathname => pathname === '/express/knocks' || KNOCK_PATH.test(pathname)
  || pathname === SHOP_KNOCKS_PATH || SHOP_KNOCK_PATH.test(pathname) || SHOP_KNOCK_ACTION_PATH.test(pathname);
