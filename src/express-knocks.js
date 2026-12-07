/**
 * Knock, the client side (api#583, piece S2; docs/EXPRESS_API.md#knock-a-closed-shop).
 *
 * A client with an Express draft asks one shop that is closed by its weekly
 * hours (or a closed day) to take the job. The knock is a row in
 * `express_knocks`, outside the domain store graph: the route reads one
 * client's draft and one shop (loadKnockStore), checks the limits in SQL under
 * the domain lock and writes the row plus its audit entry. Everything sits
 * behind the Super Admin release switch `knock` (off: the routes answer 404).
 *
 * Privacy: the row keeps the client for the limits only. The job facts are
 * product, size, colour, quantity and fulfilment; the distance is rounded as
 * Clients waiting rounds it; Express has no needed-by time yet (CEO question
 * 7 is open), so none is stored.
 */
import { releaseSwitch } from './release-switches.js';
import { shopMoneySettings } from './shop-money-settings.js';
import { manilaDay, shopPaused, shopOpenForExpress } from './shop-availability.js';
import { AvailabilityError, addOpeningMilliseconds, defaultShopSchedule, isOpenAt, openStretchEnd } from './availability.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { sameReviewData } from './review-data.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { homePrinterStatus } from './home-printers.js';
import { expressFlag } from './add-products-express.js';
import { isQuoteListing } from './quote-listings.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { createExpressSnapshot, expressLinePrice, expressProductListing, expressShopList } from './express-orders.js';
import { expressDraftLines, withClientCatalog } from './order-match-routes.js';
import { draftBody } from './express-accept-first.js';
import { productShownSoon, shopDistance } from './clients-waiting.js';
import { appendDirectAudit } from './postgres-store.js';

export const KNOCK_STATUSES = Object.freeze(['waiting', 'accepted', 'declined', 'expired', 'withdrawn']);
/** Night knocks (CEO answer Q5): a shop that turned them off is not knocked from 9 PM Manila until it next opens. */
export const NIGHT_KNOCKS_FROM_MINUTE = 21 * 60;
const DAY = 86400000;

export const knockEnabled = settings => releaseSwitch(settings, 'knock').enabled === true;
/** The shop's switch sits with its other alert preferences (`availability`); absent means on. */
export const nightKnocksOn = profile => profile?.availability?.nightKnocks !== false;

const fail = (status, code, details = {}) => { throw Object.assign(new Error(code), { status, code, details }); };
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

/** The shop's weekly hours, as expressAvailability reads them (a shop without its own uses the default). */
const knockSchedule = profile => profile.homePrinter ? profile.schedule || null : profile.schedule || defaultShopSchedule();

const never = fn => { try { return fn(); } catch (error) { if (error instanceof AvailabilityError) return null; throw error; } };

/** The shop's next opening by its weekly hours (as shopHoursStatus reads it), or null. */
export function nextOpeningFrom(profile, from) {
  const schedule = knockSchedule(profile);
  return schedule ? never(() => addOpeningMilliseconds(schedule, from, 0)) : null;
}

/** The latest 9 PM Manila at or before `at`. */
export function lastNightStart(at) {
  const nine = Date.parse(`${manilaDay(at)}T21:00:00+08:00`);
  return nine <= Date.parse(at) ? nine : nine - DAY;
}

/**
 * Whether `at` falls between 9 PM and the shop's next opening. The night's
 * open stretch is the one open at 9 PM, or one that opens later the same
 * evening (before midnight); windows that run on through midnight are one
 * stretch. The quiet lasts from 9 PM to the first opening after that stretch
 * ends, so a late shop (18:00-02:00) with Night knocks off is quiet from 02:00
 * until 18:00. A shop with no opening ahead stays quiet.
 */
export function nightKnockQuiet(profile, at) {
  const schedule = knockSchedule(profile);
  if (!schedule) return true;
  const nineMs = lastNightStart(at), nine = iso(nineMs);
  const evening = isOpenAt(schedule, nine) ? nine : never(() => addOpeningMilliseconds(schedule, nine, 0));
  const lateStart = evening !== null && Date.parse(evening) < nineMs + 3 * 3600000 ? evening : null;
  const end = lateStart === null ? nine : never(() => openStretchEnd(schedule, lateStart));
  if (end === null) return false; // never closes: it is open, not knockable at all
  const reopen = never(() => addOpeningMilliseconds(schedule, end, 0));
  return reopen === null || Date.parse(at) < Date.parse(reopen);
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
export function knockEligibility(source, { client, supplierId, productType = 'documents', fulfillmentMode = 'pickup', at }) {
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
  const blockers = supplierMatchBlockersFor(store, at)(supplierId, profile);
  const standing = blockers.includes('shop_missed_jobs') ? 'shop_paused_missed_jobs'
    : blockers.includes('shop_payment_overdue') ? 'shop_fees_overdue'
      : profile.isClosed === true || shopPaused(profile, at) || (home && (!profile.homePrinter.online || home.newOrdersPaused)) ? 'shop_paused'
        : blockers.some(code => code !== 'shop_closed') ? 'shop_unavailable' : null;
  if (standing) return refuse(standing);
  if (shopOpenForExpress(profile, store.settings, at)) return refuse('shop_open');
  // A home printer is closed by its own hours only as expressAvailability reads it.
  if (home && !(profile.homePrinter.onboardingLiveAt && profile.schedule && !isOpenAt(profile.schedule, at))) return refuse('home_not_closed_by_hours');
  const nextOpeningAt = nextOpeningFrom(profile, at);
  if (!nightKnocksOn(profile) && nightKnockQuiet(profile, at)) return refuse('night_knocks_off', { nextOpeningAt });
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
 * The shop's own price for this job from its list, as its Express map card
 * would price it if it were open: the draft builder's lines on the shop's
 * listings, without the GRIDGO fee or delivery. Null when it cannot print it.
 */
export function knockListPrice(store, client, cart, lines, supplierId, at) {
  const facts = { fulfillmentMode: cart.fulfillmentMode, dropoff: cart.defaultDropoff,
    expressOrder: createExpressSnapshot(cart, lines, at) };
  const body = draftBody(facts);
  const productType = body.productType || 'documents';
  const location = cart.fulfillmentMode === 'delivery' && cart.defaultDropoff ? cart.defaultDropoff : cart.expressLocation;
  let sequence = 0;
  try {
    return withClientCatalog(store, client, () => {
      const row = expressShopList(store, client, { location, fulfillmentMode: cart.fulfillmentMode, includeClosed: true, productType, forMap: true }, at)
        .find(shop => shop.supplierId === supplierId);
      if (!row) return null;
      const preview = { ...store, carts: [], cartLines: [], foundingTesters: [] };
      const priced = expressDraftLines(preview, client, row, body, { cartId: 'knock_price', id: prefix => `${prefix}_knock_${++sequence}`, at,
        productType, acceptFirst: true, routing: null, minimum: 0 });
      return priced.reduce((sum, line) => sum + expressLinePrice(line).lineSubtotalMinor, 0);
    });
  } catch (error) {
    if (error.status) return null;
    throw error;
  }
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
const knockAudit = (database, action, knock, at, actor = AUDIT_ACTOR.system) => appendDirectAudit(database, {
  actor, action: `express_knock.${action}`, entityType: 'express_knock', entityId: knock.id,
  detail: { supplierId: knock.supplier_id ?? knock.supplierId, status: action === 'created' ? 'waiting' : action },
}, at);

/** At most this many knocks end per sweep tick, so a backlog after an outage never holds the lock long. */
export const EXPIRE_BATCH = 100;

/** Ends waiting knocks whose wait is over: at exactly `expires_at`. No push (no approved wording yet). */
export async function expireKnocks(database, at, { clientId = null, limit = EXPIRE_BATCH } = {}) {
  const { rows } = await database.query(`UPDATE express_knocks SET status='expired', closed_at=expires_at
    WHERE id IN (SELECT id FROM express_knocks WHERE status='waiting' AND expires_at <= $1 AND ($2::text IS NULL OR client_id=$2)
      ORDER BY expires_at, id LIMIT $3)
    RETURNING id, supplier_id`, [at, clientId, limit]);
  for (const knock of rows) await knockAudit(database, 'expired', knock, at);
  return rows.length;
}

/** The sweep's precheck: one indexed probe while nothing is due. */
export async function knocksDue(database, at) {
  return (await database.query("SELECT 1 FROM express_knocks WHERE status='waiting' AND expires_at <= $1 LIMIT 1", [at])).rowCount > 0;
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

const projectionSql = `SELECT k.id, k.supplier_id, k.facts, k.distance_meters, k.status, k.created_at, k.expires_at, k.answered_at,
    CASE WHEN p.home_printer IS NOT NULL THEN COALESCE(NULLIF(p.home_printer->>'barangay',''),'Barangay unavailable')
      ELSE COALESCE(NULLIF(p.shop_name,''),'Shop') END AS shop_name
  FROM express_knocks k LEFT JOIN supplier_profiles p ON p.user_id=k.supplier_id`;

/** The knocking client's view: no list price, no client facts beyond their own job. */
export function publicKnock(row, at) {
  const expired = row.status === 'waiting' && Date.parse(row.expires_at) <= Date.parse(at);
  return { id: row.id, supplierId: row.supplier_id, shopName: row.shop_name, status: expired ? 'expired' : row.status,
    job: row.facts, distanceMeters: row.distance_meters, createdAt: iso(Date.parse(row.created_at)),
    expiresAt: iso(Date.parse(row.expires_at)), answeredAt: row.answered_at ? iso(Date.parse(row.answered_at)) : null };
}

export async function readKnock(database, { id, clientId, at, settings }) {
  const { rows: [row] } = await database.query(`${projectionSql} WHERE k.id=$1 AND k.client_id=$2`, [id, clientId]);
  if (!row) fail(404, 'knock_not_found');
  const limits = await knockLimits(database, { clientId, supplierId: row.supplier_id, at, settings });
  return { knock: publicKnock(row, at), nextKnockAt: limits.nextKnockAt, knocksLeftToday: limits.knocksLeftToday };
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
export async function createKnock(database, { client, body, at, id, settings, loadStore }) {
  const { cartId, supplierId } = knockBody(body);
  // A knock whose wait ended is closed first, so the one-waiting rule holds.
  await expireKnocks(database, at, { clientId: client.id, limit: 1000 });
  // The limits are two indexed counts: refuse before reading the draft and shop.
  const limits = await knockLimits(database, { clientId: client.id, supplierId, at, settings });
  if (limits.nextKnockAt) fail(409, 'knock_too_soon', { nextKnockAt: limits.nextKnockAt, knocksLeftToday: limits.knocksLeftToday });
  if (!limits.knocksLeftToday) fail(409, 'knock_daily_limit', { nextKnockAt: limits.tomorrow, knocksLeftToday: 0 });
  const store = await loadStore(cartId, supplierId);
  const { cart, lines } = knockDraft(store, client, cartId);
  const facts = knockFacts(cart, lines);
  const verdict = knockEligibility(store, { client, supplierId, productType: facts.productType, fulfillmentMode: facts.fulfillmentMode, at });
  if (!verdict.eligible) {
    const { code, status } = knockRefusal(verdict.reason);
    fail(status, code, code === 'night_knocks_off' && verdict.nextOpeningAt ? { nextOpeningAt: verdict.nextOpeningAt } : {});
  }
  const listPriceMinor = knockListPrice(store, client, cart, lines, supplierId, at);
  if (!Number.isSafeInteger(listPriceMinor)) fail(409, 'service_not_offered');
  const profile = store.supplierProfiles.find(p => p.userId === supplierId);
  const point = cart.fulfillmentMode === 'delivery' && cart.defaultDropoff ? cart.defaultDropoff : cart.expressLocation;
  const knock = { id: id('knk'), client_id: client.id, supplier_id: supplierId, cart_id: cart.id, facts,
    list_price_minor: listPriceMinor, distance_meters: shopDistance(profile, point), status: 'waiting',
    created_at: at, expires_at: iso(Date.parse(at) + limits.waitMinutes * 60000) };
  await database.query(`INSERT INTO express_knocks (id, client_id, supplier_id, cart_id, facts, list_price_minor, distance_meters, status, created_at, expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [knock.id, knock.client_id, knock.supplier_id, knock.cart_id, knock.facts,
    knock.list_price_minor, knock.distance_meters, knock.status, knock.created_at, knock.expires_at]);
  await knockAudit(database, 'created', knock, at, AUDIT_ACTOR.client);
  const { rows: [row] } = await database.query(`${projectionSql} WHERE k.id=$1`, [knock.id]);
  // The next knock on this shop is possible when this one's wait ends.
  return { knock: publicKnock(row, at), nextKnockAt: knock.expires_at, knocksLeftToday: limits.knocksLeftToday - 1 };
}

/* ------------------------------------------------------------------ */
/* The client's answer notices (approved copy, CEO answer Q8)           */
/* ------------------------------------------------------------------ */

/**
 * The inbox/push notice the client gets when the shop answers (sent by the
 * shop-side pieces). Approved words only. An expired knock has no approved
 * wording yet, so it gets no notice: the client app reads `expired` from the
 * knock. Push data stays the allowlist; nothing about the knock is in it.
 */
export function knockAnswerNotice({ status, shopName }) {
  if (status === 'accepted') return { type: 'express_knock_answer', title: `${shopName} can take it`, body: '' };
  if (status === 'declined') return { type: 'express_knock_answer', title: `${shopName} can't take it today`, body: '' };
  return null;
}

/** GET /express/knocks/:id; POST is /express/knocks. */
export const KNOCK_PATH = /^\/express\/knocks\/([^/]+)$/;
