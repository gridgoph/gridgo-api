/**
 * Clients waiting (api#583, piece S5), behind the `clientsWaiting` release switch.
 *
 * A signed-in client who looks for Express printing sends the job facts with
 * `POST /express/demand`. That request writes one row in
 * `express_demand_events` under its own lock and returns; a single-flight job
 * then alerts closed shops nearby with one counted push, under the domain lock
 * (`alertWaitingClients` in server.js). `GET /me/clients-waiting` lists the
 * waiting jobs for the caller's shop. Docs: docs/EXPRESS_API.md#clients-waiting.
 *
 * A shop never learns who the client is: rows carry the job facts and a rounded
 * distance only. The client id and search point stay in the table, which is
 * purged 48 hours after a row ends.
 */
import { randomUUID } from 'node:crypto';
import { expressPoint, expressProductListing, expressShopList } from './express-orders.js';
import { expressPriceSettings, listingExpress } from './express.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { publicCatalogItem } from './supplier-catalog.js';
import { projectExpressWindowFinish } from './order-match.js';
import { supplierCanWork } from './supplier-verification.js';
import { manilaDay, nightPingsMuted, shopOpenForExpress } from './shop-availability.js';
import { expressPlanSizes, planSizeLabel } from './express-print.js';
import { distanceMetersBetween } from './operational-model.js';
import { shopMoneySettings } from './shop-money-settings.js';
import { releaseSwitch } from './release-switches.js';
import { notifyAdmins } from './domain-events.js';
import { queueInvalidate } from './notifications.js';
import { shopMembershipsFor } from './shop-team.js';

/**
 * CEO question Q10, built as the plan recommends (option A): a client counts as
 * waiting until they send any job, or for one hour after they last looked.
 * One constant, so the answer is a one-line change.
 */
export const CLIENT_WAITING_MINUTES = 60;
/** The screen shows at most this many rows; the count covers every client. */
export const CLIENTS_WAITING_ROWS = 50;
/** Ended rows (and the point the client searched from) are deleted after this. */
export const DEMAND_EVENT_RETENTION_HOURS = 48;
export const DEMAND_LOCK = 'gridgo-express-demand';
/** Per client, per API process: looks past this are answered but write nothing. */
export const DEMAND_RATE_LIMIT = 30;
export const DEMAND_RATE_WINDOW_MS = 10 * 60 * 1000;

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
export const clientsWaitingEnabled = settings => releaseSwitch(settings, 'clientsWaiting').enabled === true;

const DOCUMENT_PAPERS = ['a4', 'short', 'long', 'a3'];
const PLAN_TYPES = { whiteprint: 'Whiteprint', blue_ink: 'Blue ink', blue_paper: 'Blue paper' };
const JOB_KEYS = ['productType', 'paper', 'quantity', 'colour', 'planType'];
const MAX_QUANTITY = 100000;

/**
 * The request body: `{location:{lat,lng}, fulfillmentMode, job:{productType,
 * paper, quantity, colour, planType}}`. Only facts the shop may see, from the
 * client's Express draft; anything else is refused rather than stored.
 */
export function demandFromBody(body, settings) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_request');
  if (Object.keys(body).some(key => !['location', 'fulfillmentMode', 'job'].includes(key))) fail(400, 'invalid_express_demand');
  const location = expressPoint(body.location);
  const fulfillmentMode = body.fulfillmentMode ?? 'pickup';
  if (!['pickup', 'delivery'].includes(fulfillmentMode)) fail(400, 'invalid_fulfillment_mode');
  const job = body.job;
  if (job == null) fail(400, 'express_job_required');
  if (typeof job !== 'object' || Array.isArray(job) || Object.keys(job).some(key => !JOB_KEYS.includes(key))) fail(400, 'invalid_express_demand_job');
  const { productType, paper, quantity, colour, planType } = job;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) fail(400, 'invalid_express_demand_job');
  let facts;
  if (productType === 'documents') {
    if (!DOCUMENT_PAPERS.includes(paper) || !['bw', 'colour'].includes(colour) || planType != null) fail(400, 'invalid_express_demand_job');
    facts = { paper, quantity, colour };
  } else if (productType === 'plans') {
    if (!expressPlanSizes(settings).includes(paper) || !Object.hasOwn(PLAN_TYPES, planType)
      || (planType === 'whiteprint' ? !['bw', 'colour'].includes(colour) : colour !== 'blue')) fail(400, 'invalid_express_demand_job');
    facts = { paper, quantity, colour, planType };
  } else fail(400, 'invalid_express_demand_job');
  return { location, fulfillmentMode, productType, facts };
}

/**
 * One statement: refresh the client's live row, or start a new one. A repeat
 * look never adds a second row, so one client counts once. A row ends when its
 * time is up or the client has sent any order since it started.
 *
 * A repeat look inside `waitMinutes` (the knock wait) changes nothing: no
 * update, no new matching pass, no alert. A later look may update the job, but
 * never moves the end of the wait, which stays CLIENT_WAITING_MINUTES after the
 * first look. A row needs a new matching pass only when the job, mode or point
 * changed, and keeps its matched distances unless the point changed.
 * Callers hold DEMAND_LOCK, which serializes two looks by the same client.
 */
export async function recordDemand(database, { client, demand, at, waitMinutes }) {
  const expiresAt = new Date(Date.parse(at) + CLIENT_WAITING_MINUTES * 60000).toISOString();
  const { rows } = await database.query(`WITH live AS (
      SELECT e.id, e.last_seen_at FROM express_demand_events e
      WHERE e.client_id = $1 AND e.expires_at > $2::timestamptz
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.client_id = e.client_id AND o.created_at >= e.created_at)
      ORDER BY e.expires_at DESC LIMIT 1
    ), refreshed AS (
      UPDATE express_demand_events e SET
        evaluated_at = CASE WHEN e.product_type = $5 AND e.fulfillment_mode = $6 AND e.facts = $7::jsonb
          AND e.lat = $8 AND e.lng = $9 THEN e.evaluated_at ELSE NULL END,
        matched_distances = CASE WHEN e.lat = $8 AND e.lng = $9 THEN e.matched_distances ELSE '{}'::jsonb END,
        product_type = $5, fulfillment_mode = $6, facts = $7::jsonb, lat = $8, lng = $9,
        last_seen_at = $2::timestamptz
      FROM live WHERE e.id = live.id AND live.last_seen_at <= $2::timestamptz - make_interval(mins => $11)
      RETURNING e.evaluated_at IS NULL AS pending
    ), started AS (
      INSERT INTO express_demand_events (id, client_id, review_data, product_type, fulfillment_mode, facts, lat, lng,
        created_at, last_seen_at, expires_at)
      SELECT $4, $1, $10, $5, $6, $7::jsonb, $8, $9, $2::timestamptz, $2::timestamptz, $3::timestamptz
      WHERE NOT EXISTS (SELECT 1 FROM live)
      RETURNING true AS pending
    )
    SELECT pending FROM refreshed UNION ALL SELECT pending FROM started`,
  [client.id, at, expiresAt, `dem_${randomUUID()}`, demand.productType, demand.fulfillmentMode,
    JSON.stringify(demand.facts), demand.location.lat, demand.location.lng, client.reviewData === true, waitMinutes]);
  return { pending: rows[0]?.pending === true };
}

const eventFromRow = row => ({
  id: row.id, clientId: row.client_id, reviewData: row.review_data, productType: row.product_type,
  fulfillmentMode: row.fulfillment_mode, facts: row.facts, location: { lat: row.lat, lng: row.lng },
  lastSeenAt: row.last_seen_at, createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
  evaluated: row.evaluated_at != null, matchedShopIds: row.matched_shop_ids || [], matchedDistances: row.matched_distances || {},
});

/** Live rows: not expired and not ended by an order the client sent since. */
const LIVE = `e.expires_at > $1::timestamptz
  AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.client_id = e.client_id AND o.created_at >= e.created_at)`;

export async function liveDemandEvents(database, at) {
  const { rows } = await database.query(`SELECT e.* FROM express_demand_events e WHERE ${LIVE} ORDER BY e.created_at, e.id`, [at]);
  return rows.map(eventFromRow);
}

/** Rows the alert job has not matched yet, with the look each was read at. */
export async function pendingDemands(database, limit = 200) {
  const { rows } = await database.query(`SELECT id, last_seen_at::text AS seen FROM express_demand_events
    WHERE evaluated_at IS NULL ORDER BY created_at LIMIT $1`, [limit]);
  return rows;
}

/** Only rows still at the look that was matched; a newer look stays pending. */
export async function markDemandEvaluated(database, pending, matches, at, closedMatches = {}) {
  if (!pending.length) return;
  await database.query(`UPDATE express_demand_events e SET evaluated_at = $2::timestamptz,
      matched_shop_ids = ARRAY(SELECT jsonb_object_keys(m.shops)), matched_distances = m.shops,
      closed_matches = CASE WHEN m.closed IS NULL THEN e.closed_matches ELSE
        jsonb_set(e.closed_matches, ARRAY[m.day], COALESCE(e.closed_matches -> m.day, '[]'::jsonb) || m.closed) END
    FROM jsonb_to_recordset($1::jsonb) AS m(id text, seen text, shops jsonb, day text, closed jsonb)
    WHERE e.id = m.id AND e.last_seen_at = m.seen::timestamptz AND e.evaluated_at IS NULL`,
  [JSON.stringify(pending.map(row => ({ id: row.id, seen: row.seen, shops: matches[row.id] || {},
    day: manilaDay(row.seen), closed: closedMatches[row.id] }))), at]);
}

export async function purgeDemandEvents(database, at) {
  await database.query(`DELETE FROM express_demand_events WHERE expires_at < $1::timestamptz - make_interval(hours => $2)`,
    [at, DEMAND_EVENT_RETENTION_HOURS]);
}

/* ------------------------------------------------------------------ */
/* Copy: screen 5 of the report (api#583). Interim wording for the      */
/* points the CEO has not answered (firstmate decision s5-copy, A/A/A): */
/* "now" instead of "by 4 PM", the per-job words below, first 3 jobs.   */
/* ------------------------------------------------------------------ */

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const planSize = planSizeLabel;
/** Count form, one job: "12 pages B&W", "1 page colour", "2 A1 plans". */
export function jobWords(event) {
  const { facts } = event;
  return event.productType === 'plans' ? `${facts.quantity} ${planSize(facts.paper)} ${facts.quantity === 1 ? 'plan' : 'plans'}`
    : `${count(facts.quantity, 'page', 'pages')} ${facts.colour === 'bw' ? 'B&W' : 'colour'}`;
}
/** One-client form: "2 sheets A1 Whiteprint"; documents as in the count form. */
function oneJobWords(event) {
  const { facts } = event;
  return event.productType === 'plans' ? `${count(facts.quantity, 'sheet', 'sheets')} ${planSize(facts.paper)} ${PLAN_TYPES[facts.planType]}`
    : jobWords(event);
}
/** "400 m", "1.2 km", "8 km" */
export function distanceWords(meters) {
  if (meters < 1000) return `${meters} m`;
  return `${String(Math.round(meters / 100) / 10).replace(/\.0$/, '')} km`;
}
const list = words => words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/** `waiting` is sorted nearest first, each with `distanceMeters` already rounded. */
export function clientsWaitingCopy(waiting) {
  if (waiting.length === 1) {
    const [job] = waiting;
    return { title: `A client needs ${job.productType === 'plans' ? 'plans' : 'documents'} now`,
      body: `${oneJobWords(job)}, ${distanceWords(job.distanceMeters)} from your shop. Open now and the job can be yours.` };
  }
  const named = waiting.slice(0, 3).map(jobWords);
  const more = waiting.length - named.length;
  return { title: `${waiting.length} clients near you want to print now`,
    body: `You're closed. ${more ? `${named.join(', ')} and ${more} more` : list(named)}. Nearest is ${distanceWords(waiting[0].distanceMeters)} away.` };
}

/* ------------------------------------------------------------------ */
/* Who, where and when                                                  */
/* ------------------------------------------------------------------ */

/** Distance a shop may see: up to the next 100 m, 500 m for a home printer. */
export function shopDistance(profile, location) {
  const step = profile.homePrinter || profile.supplierType === 'home' ? 500 : 100;
  return Math.max(step, Math.ceil(distanceMetersBetween(location, profile.shop) / step) * step);
}

/**
 * CEO question Q1 is open: the alert goes to the shop's active Owners only, as
 * the demand ping always has. Staff on duty would be added here, nowhere else.
 */
export function clientsWaitingRecipients(store, shopId) {
  const members = (store.shopMemberships || []).filter(m => m.shopId === shopId);
  return members.length ? members.filter(m => m.status === 'active' && m.role === 'owner').map(m => m.userId) : [shopId];
}

/** A product whose Add products services are all shown as SOON gets no alert. */
export function productShownSoon(store, productType) {
  const subcategoryCode = expressPriceSettings(productType)?.subcategoryCode;
  const services = (store.addProductsServices || []).filter(s => s.active !== false
    && (s.express === productType || (subcategoryCode && s.subcategoryCode === subcategoryCode)));
  return services.length > 0 && services.every(s => s.status === 'soon');
}

const isShopMember = (store, shopId, userId) => shopId === userId
  || shopMembershipsFor(store, userId).some(m => m.shopId === shopId && m.status !== 'removed');

// A closed shop can pick any configured duration or the rest of the Manila
// day. Use the longest option until it opens, then only the time remaining.
// A normal daytime shop and an online home printer keep their own calendars.
// Cache per pass only: a later grouped push or list read must see new work.
export function waitingCapacity(source, at) {
  const store = approvedCatalogView(source);
  const cache = new Map();
  const longestMinutes = Math.max(...shopMoneySettings(store.settings).openMinutes);
  const midnight = Date.parse(`${manilaDay(at)}T00:00:00+08:00`) + 86400000;
  const latestClose = new Date(Math.max(Date.parse(at) + longestMinutes * 60000, midnight)).toISOString();
  return (profile, productType) => {
    const supplierId = profile.userId;
    const open = shopOpenForExpress(profile, store.settings, at);
    const temporary = open && Date.parse(profile.availability?.openUntil) > Date.parse(at);
    if (profile.homePrinter || (open && !temporary)) return true;
    const key = `${supplierId}:${productType}`;
    if (cache.has(key)) return cache.get(key);
    // As on the map, the fastest eligible listing decides until files select
    // a specific listing. Demand quantity counts pages, not copies.
    const hours = store.catalogItems.filter(item => item.supplierId === supplierId
      && listingExpress(item, store.settings) && expressProductListing(item, productType))
      .map(item => publicCatalogItem(store, item, { at, express: true }))
      .filter(Boolean).map(listing => listing.turnaroundHours || 1);
    let fits = false;
    if (hours.length) {
      try {
        projectExpressWindowFinish(store, supplierId, Math.min(...hours), at,
          { startsAt: at, endsAt: temporary ? profile.availability.openUntil : latestClose, temporary: true });
        fits = true;
      } catch (error) {
        if (error.code !== 'express_night_capacity') throw error;
      }
    }
    cache.set(key, fits);
    return fits;
  };
}

/**
 * Which shops within the radius could do this client's job, open or closed.
 * Eligibility is the Express list's own (approved live listings for the
 * product, standing, review-data scope), as the demand ping always used.
 */
function matchingShops(store, event, rules, at, fits) {
  const client = (store.users || []).find(u => u.id === event.clientId);
  if (!client || productShownSoon(store, event.productType)) return {};
  // Closed or offline shops may hear demand; their real eligibility is unchanged.
  const targetStore = { ...store, supplierProfiles: (store.supplierProfiles || []).map(p => ({ ...p, isClosed: true,
    availability: { ...p.availability, pausedUntil: null, missedJobPause: null, openRestoreClosed: false },
    ...(p.homePrinter ? { homePrinter: { ...p.homePrinter, online: true } } : {}) })) };
  let shops;
  try {
    shops = expressShopList(targetStore, client, { location: event.location, fulfillmentMode: event.fulfillmentMode,
      includeClosed: true, productType: event.productType, forMap: true }, at);
  } catch { return {}; }
  const matched = {};
  for (const { supplierId: shopId } of shops) {
    const profile = store.supplierProfiles.find(p => p.userId === shopId);
    if (profile?.shop && distanceMetersBetween(event.location, profile.shop) <= rules.demandRadiusMeters
      && !isShopMember(store, shopId, event.clientId) && fits(profile, event.productType)) {
      // Kept from the last match while the client's point is unchanged (the
      // look clears them when it moves), so a shop's later move never re-measures.
      matched[shopId] = Number.isSafeInteger(event.matchedDistances?.[shopId]) ? event.matchedDistances[shopId] : shopDistance(profile, event.location);
    }
  }
  return matched;
}

/**
 * Decide and append the alerts for newly looked-at events. Mutates the store
 * (shop budget history, inbox rows, admin rows) for the caller to save().
 * `live` is every live event, `pendingIds` the ones not yet matched.
 * Returns the matches to persist per pending event.
 */
export function clientsWaitingAlerts(store, { live, pendingIds, at, id }) {
  const rules = shopMoneySettings(store.settings), day = manilaDay(at);
  const pending = new Set(pendingIds), matches = {};
  const fits = waitingCapacity(store, at);
  for (const event of live) if (pending.has(event.id)) matches[event.id] = matchingShops(store, event, rules, at, fits);
  // Distances are fixed when a row is matched; a shop's later move never re-measures a client.
  const distancesOf = event => matches[event.id] ?? event.matchedDistances;
  // One pass, one alert per shop: every pending look matched to a shop is
  // grouped into a single counted push that spends one unit of its budget.
  const byShop = new Map();
  for (const event of live.filter(e => pending.has(e.id))) {
    for (const shopId of Object.keys(matches[event.id])) byShop.set(shopId, [...(byShop.get(shopId) || []), event]);
  }
  // The morning count survives live-list refreshes, schedule edits, night
  // suppression and exhausted budgets. An open shop can match the list too.
  const closedMatches = {};
  let changed = false;
  for (const [shopId, events] of byShop) {
    const profile = store.supplierProfiles.find(p => p.userId === shopId);
    for (const event of events) {
      if (!shopOpenForExpress(profile, store.settings, event.lastSeenAt)) (closedMatches[event.id] ||= []).push(shopId);
    }
    if (profile.availability?.printerDemandPings === false || nightPingsMuted(profile, at)) continue;
    // A shop that is open (or in its night window, or an online home printer) gets nothing.
    if (shopOpenForExpress(profile, store.settings, at)) continue;
    const history = (profile.availability?.demandPings || []).filter(p => manilaDay(p.at) === day);
    const alerted = new Set(history.flatMap(p => [p.clientId, ...(p.clientIds || [])]));
    const fresh = [...new Set(events.map(e => e.clientId))].filter(clientId => !alerted.has(clientId));
    if (!fresh.length || history.length >= rules.demandAlertsPerDay) continue;
    const seen = new Set();
    const waiting = live.filter(e => Number.isSafeInteger(distancesOf(e)[shopId]) && fits(profile, e.productType) && !seen.has(e.clientId) && seen.add(e.clientId))
      .map(e => ({ ...e, distanceMeters: distancesOf(e)[shopId] }))
      .sort((a, b) => a.distanceMeters - b.distanceMeters || a.createdAt.localeCompare(b.createdAt));
    // One budget entry per alert; `clientIds` records every client it covered.
    history.push({ day, night: day, clientId: fresh[0], clientIds: fresh, at, demandVersion: 3 });
    profile.availability = { ...profile.availability, demandPings: history };
    const occurrenceKey = `printer-demand:${shopId}:${day}:${history.length}`;
    const recipients = clientsWaitingRecipients(store, shopId);
    const expiresAt = waiting.reduce((latest, e) => e.expiresAt > latest ? e.expiresAt : latest, at);
    const copy = clientsWaitingCopy(waiting);
    for (const userId of recipients) (store.notifications ||= []).push({ id: id('ntf'), userId, appRole: 'supplier', shopId,
      type: 'printer_demand', title: copy.title, body: copy.body, at, read: false, occurrenceKey,
      // Server-only. A retry must not repeat a count the current queue cannot take.
      demandProducts: [...new Set(waiting.map(job => job.productType))],
      demandVersion: 3, demandCount: waiting.length, night: day, expiresAt });
    notifyAdmins(store, 'ops_printer_demand', 'Nearby printing demand', null, occurrenceKey, { createId: id, at });
    queueInvalidate(store, { resource: 'notifications', userIds: recipients });
    changed = true;
  }
  return { matches, closedMatches, changed };
}

/* ------------------------------------------------------------------ */
/* GET /me/clients-waiting                                              */
/* ------------------------------------------------------------------ */

/**
 * Screen 6: the shop's waiting clients, nearest first, at most 50 rows; the
 * count covers all of them. Job facts and a rounded distance only. Express has
 * no "needed by" time yet (CEO Q11), so every row is `needed:"now"`.
 */
export async function clientsWaitingFor(database, store, profile, at) {
  const { rows } = await database.query(`SELECT e.client_id, e.product_type, e.facts, (e.matched_distances->>$2)::int AS distance, e.created_at
    FROM express_demand_events e WHERE ${LIVE} AND $2 = ANY(e.matched_shop_ids)`, [at, profile.userId]);
  const seen = new Set();
  const fits = waitingCapacity(store, at);
  const waiting = rows.filter(row => fits(profile, row.product_type) && !seen.has(row.client_id) && seen.add(row.client_id)
      && !isShopMember(store, profile.userId, row.client_id))
    .map(row => ({ productType: row.product_type, ...row.facts, distanceMeters: row.distance,
      at: new Date(row.created_at).toISOString() }))
    .sort((a, b) => a.distanceMeters - b.distanceMeters || a.at.localeCompare(b.at));
  return { count: waiting.length,
    clients: waiting.slice(0, CLIENTS_WAITING_ROWS).map(({ at: _at, planType, ...row }) => ({ ...row,
      ...(row.productType === 'plans' ? { planType } : {}), needed: 'now' })) };
}

export async function routeClientsWaiting({ req, url, store, user, database, now }) {
  if (url.pathname !== '/me/clients-waiting') return null;
  if (!clientsWaitingEnabled(store.settings)) fail(404, 'not_found');
  if (!user) fail(401, 'unauthorized');
  // The same standing the push needs: an active, approved (or pending) supplier.
  if (user.role !== 'supplier' || !supplierCanWork(store, user.id)) fail(403, 'forbidden');
  if (req.method !== 'GET') fail(405, 'method_not_allowed');
  const profile = store.supplierProfiles.find(p => p.userId === user.id);
  if (!profile?.shop) fail(404, 'shop_not_found');
  const at = now();
  return { status: 200, body: { ...(await clientsWaitingFor(database, store, profile, at)),
    closed: !shopOpenForExpress(profile, store.settings, at) } };
}
