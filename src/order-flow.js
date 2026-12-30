import { approvalSnapshotSha256 as hash } from './approval-proof.js';
import { checkArtworkLinkForUser, EXPRESS_LINK_FORMATS, resolveArtworkLinks } from './artwork-links.js';
import { identityHasMembership, selectActorRole } from './authorization-context.js';
import { adminRequestsOnly, bigOrdersEnabled } from './big-orders-settings.js';
import { newBigOrder } from './big-orders.js';
import { commitExpressAcceptance, routeAcceptFirst } from './express-accept-first.js';
import { EXPRESS_PAY_WINDOW_MS } from './express-checkout-rules.js';
import { distanceMetersBetween } from './operational-model.js';
import { findService } from './one-order-preview.js';
import { printerMap } from './one-order-map.js';
import { flowCalendar, datedPromise, datedPayExpiry } from './one-order-calendar.js';
import { notifyRequest } from './order-flow-notices.js';
import { catalogue, counterPrice, fail, positive, prepareFlowPreview, prepareJob, priceJob, shopQuotes } from './order-flow-catalog.js';
import { checkoutBasket, checkedArtworkRequest, expressConfirmation, withClientCatalog } from './order-match-routes.js';
import { orderFlowStatus as statusOf, activeOrderFlowRequest as active } from './order-flow-status.js';
import { quoteValidityDays } from './quote-requests.js';
import { isReviewData, sameReviewData } from './review-data.js';
import { shopMoneySettings } from './shop-money-settings.js';
import { specialInstructions } from './special-instructions.js';

const enabled = (store, one = false) => store.settings[one ? 'oneOrderFlow' : 'newOrderFlow']?.enabled === true;
// Admin intake for the one order flow. See docs/ONE_ORDER_FLOW_API.md.
const adminOnly = (store, one = false) => !one && adminRequestsOnly(store.settings);
const inFlow = (row, one) => !!row.oneOrderFlow === one;
function sameAudience(store, row) {
  return !row.oneOrderFlow || [row.clientId, row.supplierId].every(key =>
    store.users.some(user => user.id === key && sameReviewData(row, user)));
}
const plus = (at, ms) => new Date(Date.parse(at) + ms).toISOString();
const day = at => plus(at, 8 * 3600000).slice(0, 10);
const record = v => v && typeof v === 'object' && !Array.isArray(v);
const editable = status => ['waiting', 'discussing'].includes(status);
const visible = (store, row) => row.bigOrder ? bigOrdersEnabled(store.settings) : !adminOnly(store, !!row.oneOrderFlow);
const linkProof = Symbol('order-flow-links');

function date(value, at) {
  if (typeof value !== 'string') fail('invalid_request_date', 400);
  const iso = value + 'T00:00:00.000Z';
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(iso))
      || new Date(iso).toISOString() !== iso || value < day(at)) fail('invalid_request_date', 400);
  return value;
}

function message(value) {
  const text = specialInstructions(value);
  if (!text) fail('message_required', 400);
  return text;
}

// Do network work outside the domain lock. The locked checkout compares the
// immutable revision, owner and exact links before using the probe.
export async function prepareFlowLinks(req, pathname, body, store, user, checker) {
  const one = pathname.startsWith('/me/one-order-flow/');
  const handoff = adminOnly(store, one);
  if ((!enabled(store, one) && !handoff) || !identityHasMembership(user, 'client')) return;
  const submit = pathname.endsWith('/requests');
  if (handoff && submit && body?.target !== 'admin') return;
  const row = !submit && store.orderFlowRequests.find(r => inFlow(r, one) && r.id === pathname.split('/')[4] && r.clientId === user.id);
  if (!submit && (!row || row.orderId || !visible(store, row) || row.version !== body?.expectedVersion)) return;
  const raw = submit ? body?.artworkLinks : row.input.artworkLinks;
  if (!raw?.length) return;
  const probe = checker || (link => checkArtworkLinkForUser(user.id, link));
  const links = await resolveArtworkLinks(raw, EXPRESS_LINK_FORMATS, probe);
  for (const link of links) if (!(await probe(link)).ok) fail('artwork_link_check_failed');
  req[linkProof] = { fingerprint: hash([user.id, pathname, raw]), links };
}

function probedLinks(ctx, raw) {
  if (!Array.isArray(raw) || !raw.length) return raw;
  const proof = ctx.req[linkProof];
  if (proof?.fingerprint !== hash([ctx.user.id, ctx.url.pathname, raw])) fail('artwork_check_required');
  return proof.links;
}

function flowSummary(row) {
  const actionBy = row.status === 'agreed' || row.events.some(e => e.status === 'open') ? 'client' : 'supplier';
  return { mode: row.mode, date: row.date, rush: row.rush,
    acceptStartsAt: row.acceptStartsAt ?? row.createdAt, acceptBy: row.acceptBy, actionBy };
}

// Compare the current offer with this listing's ordinary quote at send.
// Negotiation can take the total below that quote. Keep the signed difference.
function supplierCard(row, status) {
  if (!row.oneOrderFlow || row.mode !== 'dated') return {};
  const regularShopPayMinor = row.rush ? row.regularShopPayMinor : row.shopPayMinor;
  return {
    regularShopPayMinor, rushShopPayMinor: row.shopPayMinor - regularShopPayMinor, shopPayMinor: row.shopPayMinor,
    usualProductionDays: row.usualProductionDays ?? null, usualProductionHours: row.usualProductionHours ?? null,
    estimatedReadyAt: row.shop?.readyAt ?? null, neededBy: status === 'agreed' ? row.readyAt : null,
    ...(row.rush ? { speedTierId: row.selection.speedTierId } : {}),
  };
}

function deal(row, side, at) {
  const status = statusOf(row, at);
  const agreed = status === 'agreed';
  return {
    id: row.id, version: row.version, supplierId: row.supplierId, status: status === 'ordered' ? 'agreed' : status,
    ...(row.oneOrderFlow ? { ...flowSummary(row),
      status: row.cancelled ? 'cancelled' : status,
      ...(!active(row, at) ? { actionBy: null } : {}),
      ...(side === 'client' && agreed ? { fulfillmentModes: row.fulfillmentModes } : {}) } : {}),
    priceMode: row.fixed ? 'fixed' : 'negotiable', fileChecked: row.fileChecked,
    readyAt: agreed ? row.readyAt : null, agreedMinor: agreed ? row.offerMinor : null, expiresAt: row.expiresAt,
    ...(side === 'supplier' ? { shopPayMinor: row.shopPayMinor ?? null, ...supplierCard(row, status),
      currentCounterId: editable(status) ? row.counter?.id ?? null : null } : {}),
    events: row.events.map(({ shopPayMinor, ...event }) => {
      if (side === 'supplier' && shopPayMinor != null) event.shopPayMinor = shopPayMinor;
      if (event.kind !== 'message') return { ...event, ...(!editable(status) && event.status === 'open' ? { status: 'superseded' } : {}) };
      const { from, ...rest } = event;
      return { ...rest, mine: from === side };
    }),
    ...(!row.oneOrderFlow && agreed && side === 'client' ? { payment: row.payment } : {}),
    ...(row.orderId ? { orderId: row.orderId } : {}),
  };
}

function clientRequests(store, clientId, at, category = null, one = false) {
  return store.orderFlowRequests.filter(r => inFlow(r, one) && sameAudience(store, r) && r.clientId === clientId && (!category || r.category === category)
    && visible(store, r) && active(r, at)).map(r => ({
      ...(one ? flowSummary(r) : {}), id: r.id, version: r.version, categoryCode: r.category, summary: r.job.service.name + ' · ' + r.units,
      status: r.status, expiresAt: r.expiresAt,
      actionBy: r.status === 'agreed' || r.events.some(e => e.status === 'open') ? 'client' : r.bigOrder ? 'admin' : 'supplier',
    }));
}

function scoped(ctx, requestId) {
  const { store, user, side } = ctx;
  const row = store.orderFlowRequests.find(r => r.id === requestId && inFlow(r, ctx.one) && sameAudience(store, r) && visible(store, r));
  if (!row || (side === 'client' ? row.clientId !== user.id : side === 'supplier'
    ? row.supplierId !== user.id : !row.bigOrder)) fail('request_not_found', 404);
  return row;
}

function changed(ctx, row, action) {
  const { at, store, user, audit } = ctx;
  row.updatedAt = at;
  row.version++;
  audit(store, { actor: user, action: 'order_flow.' + action, entityType: 'order_flow_request', entityId: row.id,
    orderId: row.orderId ?? null, detail: { version: row.version, status: row.status, offerMinor: row.offerMinor ?? null } });
  if (sameAudience(store, row)) notifyRequest(ctx, row, action);
}

// Reads derive expiry immediately. The lifecycle worker persists the terminal
// state with its notices under the same mutation lock as replies and checkout.
export async function orderFlowExpiryDue(db, at) {
  const result = await db.query(`SELECT 1 FROM order_flow_requests r, platform_settings p
    WHERE p.singleton AND ((CASE WHEN r.data->>'oneOrderFlow' = 'true'
        THEN p.settings#>>'{oneOrderFlow,enabled}' ELSE p.settings#>>'{newOrderFlow,enabled}' END) = 'true'
        OR (r.supplier_id IS NULL AND p.settings#>>'{oneOrderFlow,enabled}' = 'true'))
      AND (r.supplier_id IS NOT NULL OR p.settings#>>'{bigOrders,enabled}' = 'true')
      AND r.status IN ('waiting', 'discussing', 'agreed')
      AND ((r.data->>'expiresAt')::timestamptz <= $1
        OR (r.data->>'oneOrderFlow' = 'true' AND r.data->>'mode' = 'dated'
          AND r.status IN ('waiting', 'discussing') AND r.data->>'openingNotifiedAt' IS NULL
          AND (r.data->>'acceptStartsAt')::timestamptz > r.created_at
          AND (r.data->>'acceptStartsAt')::timestamptz <= $1)) LIMIT 1`, [at]);
  return result.rowCount > 0;
}

export function expireOrderFlowRequests(store, { at, id, audit }) {
  let mutated = false;
  for (const row of store.orderFlowRequests) {
    if ((!enabled(store, row.oneOrderFlow) && !adminOnly(store, !!row.oneOrderFlow)) || !visible(store, row) || row.status === 'expired') continue;
    const status = statusOf(row, at);
    if (row.oneOrderFlow && row.mode === 'dated' && editable(status) && !row.openingNotifiedAt
        && Date.parse(row.acceptStartsAt) > Date.parse(row.createdAt) && Date.parse(at) >= Date.parse(row.acceptStartsAt)) {
      // A reminder does not change the deal, its version or its deadline.
      row.openingNotifiedAt = at;
      if (sameAudience(store, row)) {
        notifyRequest({ store, id, at }, row, 'opening');
        audit(store, { actor: null, action: 'order_flow.opening', entityType: 'order_flow_request',
          entityId: row.id, detail: { acceptBy: row.acceptBy } });
      }
      mutated = true;
    }
    if (status !== 'expired') continue;
    row.status = 'expired';
    supersede(row);
    changed({ at, store, user: null, audit, id }, row, 'expired');
    mutated = true;
  }
  return mutated;
}

function expectVersion(row, body, at) {
  if (body.expectedVersion !== row.version) fail('request_version_conflict');
  if (!active(row, at)) fail('request_closed');
}

function recheck(ctx, row) {
  const job = prepareJob(ctx.store, ctx.client, row.input, ctx.at, ctx.one || row.customListing);
  job.paperPreview = row.paperPreview === true;
  if (row.oneOrderFlow && row.mode === 'dated') job.datedRequest = row;
  if (row.oneOrderFlow && !job.listings.some(r => r.item.id === row.selection.itemId
    && r.item.version === row.listingVersion)) fail('order_flow_changed');
  if (job.limit.isBigOrder !== !!row.bigOrder || job.units !== row.units || job.print.express !== (row.oneOrderFlow ? row.job.service.express : row.express)) fail('order_flow_changed');
  return job;
}

function selectionFor(body) {
  if (typeof body.supplierId !== 'string' || !body.supplierId || !(body.addressId === null ||
      (typeof body.addressId === 'string' && body.addressId.trim()))) fail('fulfillment_required', 400);
  return { supplierId: body.supplierId, addressId: body.addressId };
}

function previousShops(ctx) {
  if (ctx.body.previousRequestId == null) return new Set();
  const previous = scoped(ctx, ctx.body.previousRequestId);
  if (previous.cancelled || !['expired', 'declined'].includes(statusOf(previous, ctx.at))) fail('request_active');
  return new Set([...previous.excluded, previous.supplierId]);
}

function submit(ctx) {
  const { store, client, body, at, id } = ctx;
  if (ctx.one) {
    if (body.payment != null || body.addressId != null || body.replaces != null || body.target === 'admin') fail('invalid_request', 400);
    if (store.orderFlowRequests.some(r => r.oneOrderFlow && r.clientId === client.id && active(r, at))) fail('request_active');
  }
  const old = body.replaces != null ? scoped(ctx, body.replaces) : null;
  if (old) {
    expectVersion(old, body, at);
    if (!editable(old.status)) fail('request_closed');
  }
  const { serviceId, fileIds, specs, quantity } = body;
  const input = { serviceId, fileIds, specs, quantity, artworkLinks: probedLinks(ctx, body.artworkLinks ?? []) };
  const admin = body.target === 'admin';
  // Only new listing-backed Admin requests use the Preview catalogue.
  // Keep the existing Admin assignment, offer and payment lifecycle.
  const customListing = admin && enabled(store, true) && typeof serviceId === 'string' && serviceId.startsWith('listing_');
  const preview = ctx.one || customListing;
  const job = prepareJob(store, client, preview ? { ...body, ...input } : input, at, preview);
  if (customListing && job.job.measurement) job.job.measurement.unit = job.print.measureUnit;
  if (preview) {
    for (const key of ['specialInstructions', 'measurement', 'sizeOverrideFileIds', 'sizeCounts'])
      if (job.job[key] != null) input[key] = job.job[key];
  }
  if (!ctx.one && !admin && body.target !== 'shop') fail('invalid_target', 400);
  if (admin !== job.limit.isBigOrder) fail('order_flow_target_changed');
  if (admin) prepareFlowPreview(store, job, { acknowledgeFallback: false });
  const excluded = ctx.one && previousShops(ctx);
  const map = ctx.one && printerMap(store, job, body, id, excluded, { allowPendingOutput: false });
  const selected = map && map.candidates.get(body.supplierId);
  if (ctx.one && (!selected || selected.card.selectionToken !== body.selectionToken)) fail('order_flow_changed');
  const proposal = ctx.one ? map.date : date(body.date, at);
  const selection = admin ? null : ctx.one ? selected.choice.selection : selectionFor(body);
  if (admin && (!body.need || typeof body.need !== 'string')) fail('need_required', 400);
  const priced = ctx.one ? selected.choice.priced : selection && priceJob(store, job, selection, id);
  if (priced && (day(priced.card.readyAt) > proposal || !priced.card.selectable)) fail('deadline_not_met');
  const fixed = !!job.print.express && !admin;
  const row = {
    id: id('ofr'), clientId: client.id, reviewData: isReviewData(client), supplierId: selection?.supplierId ?? null,
    input, selection, date: proposal, need: admin ? message(body.need) : null, category: job.categoryCode, units: job.units,
    ...(job.paperPreview ? {paperPreview:true} : {}),
    job: job.job, shop: priced?.card ?? null, express: job.print.express, fixed, fileChecked: false, events: [], writes: [],
    version: 0, status: 'waiting', createdAt: at,
    expiresAt: plus(at, fixed ? shopMoneySettings(store.settings).acceptanceSeconds * 1000 : quoteValidityDays(store.settings) * 86400000),
    ...(old ? { replaces: old.id } : {}),
    ...(admin ? { bigOrder: newBigOrder(job.limit.triggers, at) } : {}),
    ...(customListing ? { customListing: true } : {}),
    ...(priced ? { original: facts(priced), shopPayMinor: priced.shopPayMinor } : {}),
  };
  if (ctx.one) {
    // Freeze the opening at send. Once started, the 15 minutes run through
    // closing and do not move with later schedule changes or replies.
    const acceptStartsAt = body.mode === 'now' ? at : selected.card.acceptStartsAt;
    const acceptBy = body.mode === 'now' ? row.expiresAt : plus(acceptStartsAt, 900000);
    const { ordinary } = selected.choice;
    Object.assign(row, { oneOrderFlow: true, mode: body.mode, excluded: [...excluded],
      acceptStartsAt, acceptBy, expiresAt: acceptBy, rush: selected.card.rush, listingVersion: priced.itemVersion, shop: selected.card,
      usualReadyAt: ordinary.readyBy, regularShopPayMinor: ordinary.shopPayMinor,
      usualProductionDays: ordinary.usualProductionDays, usualProductionHours: ordinary.usualProductionHours,
      express: body.mode === 'now' ? job.print.express : null, fixed: body.mode === 'now' });
  }
  if (old) {
    old.replacedBy = row.id;
    old.status = 'declined';
    supersede(old);
    changed(ctx, old, 'replaced');
  }
  for (const file of store.files) if (fileIds.includes(file.fileId)) {
    (file.references ||= []).push({ type: 'order_flow_request', id: row.id, field: 'artwork' });
  }
  store.orderFlowRequests.push(row);
  changed(ctx, row, 'request');
  return row;
}

function facts(priced) {
  const { itemId, itemVersion, destination, listed, payment, lines, shopPoint } = priced;
  return hash({ itemId, itemVersion, destination, listed, shopPoint, schedule: lines[0].serviceFeeSnapshot?.schedule,
    items: payment.items, total: payment.totalMinor, due: payment.dueMinor });
}

function supersede(row) {
  delete row.counter;
  for (const event of row.events) if (event.status === 'open') event.status = 'superseded';
}

// Preview runs the same eligibility, timing and whole-job pricing checks.
// Only sending an offer requires the shop to confirm its file review.
function offerTerms(ctx, row, { preview = false } = {}) {
  const { store, at, id, body } = ctx;
  const job = recheck(ctx, row);
  const selection = row.bigOrder ? selectionFor(body) : row.selection;
  if (row.bigOrder && (row.bigOrder.assignedAdminId !== ctx.user.id || body.shopConfirmed !== true)) fail('shop_confirmation_required');
  if (!preview && body.fileChecked !== true && (!row.fileChecked || body.fileChecked === false)) fail('file_review_required');
  const fixed = row.fixed;
  const direct = row.oneOrderFlow && body.action === 'accept';
  if (direct && (body.unitMinor != null || body.totalMinor != null || row.status !== 'waiting')) fail('offer_not_current');
  if (fixed && (body.action !== 'accept' || body.unitMinor != null || body.totalMinor != null)) fail('express_fixed_price');
  const unitMinor = body.action === 'schedule' ? row.unitMinor : body.unitMinor;
  if (unitMinor != null && !positive(unitMinor)) fail('invalid_shop_price', 400);
  if (body.totalMinor != null) fail('shop_cost_required', 400);
  const readyAt = body.readyAt;
  if (!fixed && !direct && (typeof readyAt !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(readyAt) || !(Date.parse(readyAt) > Date.parse(at)))) fail('invalid_ready_time', 400);
  const deadline = fixed ? null : direct ? datedPromise(store.settings, row.date) : new Date(readyAt).toISOString();
  const priced = priceJob(store, job, { ...selection, unitMinor, readyAt: deadline }, id, { allowPendingOutput: preview, allowUnseenStage2Failure: true });
  const promise = deadline ?? (direct ? priced.projection.scheduling.securedReadyBy : priced.card.readyAt);
  if (row.oneOrderFlow && (!priced.card.selectable || day(promise) > row.date
      || (direct && !fixed && priced.projection.scheduling.tightDeadline))) fail('deadline_not_met');
  if ((fixed || direct) && (facts(priced) !== row.original || day(priced.card.readyAt) > row.date)) fail('order_flow_changed');
  if (!priced.payment.methods.length) fail('payment_unavailable');
  return { selection, unitMinor, priced, promise, fixed, direct };
}

function offer(ctx, row) {
  const { at, id, body } = ctx;
  const { selection, unitMinor, priced, promise, fixed, direct } = offerTerms(ctx, row);
  supersede(row);
  Object.assign(row, { selection, fileChecked: true, unitMinor: unitMinor ?? null, offerMinor: priced.payment.totalMinor, shopPayMinor: priced.shopPayMinor,
    readyAt: promise, payment: priced.payment,
    schedule: priced.lines[0].serviceFeeSnapshot.schedule, binding: facts(priced), offeredAt: at, offeredBy: ctx.user.id, offeredRole: ctx.user.role });
  if (row.express) {
    // Persist the exact IDs used in the preview hash, never an editable draft.
    row.preview = { cartId: priced.cart.id, lineIds: priced.lines.map(l => l.id) };
    row.payment.expressConfirmation = expressConfirmation(priced.cart, priced.lines);
  }
  if (fixed || direct) {
    row.status = 'agreed';
    row.expiresAt = plus(at, EXPRESS_PAY_WINDOW_MS);
  } else {
    row.status = 'discussing';
    row.events.push({ id: id('offer'), kind: body.action === 'schedule' ? 'schedule' : 'price',
      totalMinor: row.offerMinor, shopPayMinor: row.shopPayMinor, readyAt: row.readyAt, status: 'open', note: specialInstructions(body.note),
      ...(row.bigOrder ? { deliveryAddress: row.payment.deliveryAddress, pickup: row.payment.pickup } : {}) });
  }
}

function printTerms(ctx, row, selection = row.selection) {
  return priceJob(ctx.store, recheck(ctx, row), { ...selection, schedule: row.schedule, unitMinor: row.unitMinor,
    readyAt: row.fixed ? null : row.readyAt }, ctx.id, { allowUnseenStage2Failure: true });
}

function binding(ctx, row) {
  const priced = printTerms(ctx, row);
  const unavailable = row.oneOrderFlow && row.selection.voucherId && !priced.quote.voucher;
  const expected = unavailable ? row.withoutVoucherBinding : row.binding;
  if ((row.tightDeadline === false && priced.projection.scheduling.tightDeadline) || !row.fileChecked
      || facts(priced) !== expected || !priced.payment.methods.length ||
      (row.shopPayMinor != null && row.shopPayMinor !== priced.shopPayMinor) ||
      (row.fixed && day(priced.card.readyAt) > row.date)) fail('order_flow_changed');
  if (row.express) {
    priced.cart.id = row.preview.cartId;
    priced.lines.forEach((line, index) => {
      line.cartId = row.preview.cartId;
      line.id = row.preview.lineIds[index];
    });
    const confirmation = expressConfirmation(priced.cart, priced.lines);
    if (confirmation !== row.payment.expressConfirmation) fail('express_preview_required');
    priced.payment.expressConfirmation = confirmation;
  }
  return priced;
}

function counter(ctx, row) {
  const { at, id, body, store } = ctx;
  if (!positive(body.totalMinor)) fail('invalid_counter', 400);
  const proposal = date(body.date, at);
  if (row.oneOrderFlow && proposal !== row.date) fail('invalid_request_date', 400);
  supersede(row);
  const event = { id: id('msg'), kind: 'message', from: 'client', sentAt: at, counterMinor: body.totalMinor,
    date: proposal, text: 'Counter · PHP ' + String(BigInt(body.totalMinor) / 100n) + '.' + String(body.totalMinor % 100).padStart(2, '0') + ' · ' + proposal };
  row.events.push(event);
  if (row.bigOrder) return;
  // The client chooses a Manila day, keeping the offered local time.
  const clock = plus(row.readyAt, 8 * 3600000).slice(11, -1);
  const readyAt = new Date(proposal + 'T' + clock + '+08:00').toISOString();
  if (Date.parse(readyAt) <= Date.parse(at)) return;
  try {
    const selection = { ...row.selection, schedule: row.schedule, readyAt };
    const result = counterPrice(store, recheck(ctx, row), selection, body.totalMinor, id);
    if (!result) return;
    const { priced, unitMinor } = result;
    Object.assign(event, { readyAt, shopPayMinor: priced.shopPayMinor });
    row.counter = { id: event.id, terms: { readyAt, unitMinor, shopPayMinor: priced.shopPayMinor,
      offerMinor: priced.payment.totalMinor, binding: facts(priced) } };
  } catch (error) {
    // An unfillable budget or date can still be discussed, as before.
    if (![400, 409].includes(error.status)) throw error;
  }
}

function acceptCounter(ctx, row) {
  const { counter, fileChecked } = row;
  if (!counter || counter.id !== ctx.body.counterId) fail('counter_not_current');
  if (!fileChecked) fail('file_review_required');
  const { terms } = counter;
  const { payment } = binding(ctx, { ...row, ...terms });
  supersede(row);
  Object.assign(row, terms, { status: 'agreed', payment });
}

function decline(row, at) {
  row.status = 'declined';
  supersede(row);
  if (row.bigOrder) Object.assign(row.bigOrder, { status: 'closed', updatedAt: at, version: row.bigOrder.version + 1 });
}

function reply(ctx, row) {
  const { body, side, at, id } = ctx;
  const action = body.action;
  if (row.oneOrderFlow && side === 'client' && action === 'cancel') {
    row.status = 'declined';
    row.cancelled = true;
    supersede(row);
  } else if (ctx.handoff && side === 'client' && action === 'cancel') {
    decline(row, at);
  } else if (action === 'message' && (!row.fixed || row.oneOrderFlow)) {
    row.events.push({ id: id('msg'), kind: 'message', text: message(body.text), sentAt: at, from: side });
  } else if (!editable(row.status)) fail('request_closed');
  else if (side === 'client') {
    if (row.fixed) fail('express_fixed_price');
    const event = row.events.find(e => e.id === body.offerId && e.status === 'open');
    if (!event) fail('offer_not_current');
    if (action === 'accept') {
      row.payment = binding(ctx, row).payment;
      event.status = 'accepted';
      row.status = 'agreed';
      if (row.express) row.expiresAt = plus(at, EXPRESS_PAY_WINDOW_MS);
    } else if (action === 'counter') counter(ctx, row);
    else fail('invalid_reply', 400);
  } else if (side === 'supplier' && action === 'accept_counter') acceptCounter(ctx, row);
  else if (action === 'decline') decline(row, at);
  else if (action === 'check') {
    recheck(ctx, row);
    row.fileChecked = true;
  } else if (action === 'accept' && (row.fixed || row.oneOrderFlow)) offer(ctx, row);
  else if (!row.fixed && (action === 'offer' || (!row.oneOrderFlow && action === 'schedule'))) offer(ctx, row);
  else fail(row.fixed ? 'express_fixed_price' : 'invalid_reply', row.fixed ? 409 : 400);
  if (row.oneOrderFlow && row.status === 'agreed' && action !== 'message') {
    const agreed = binding(ctx, row);
    row.selection.voucherId = agreed.quote.voucher?.id ?? null;
    // An unavailable voucher is the only permitted change. Bind the
    // undiscounted alternative now so no other price drift can ride along.
    if (row.selection.voucherId) {
      row.withoutVoucherBinding = facts(printTerms(ctx, row, { ...row.selection, voucherId: null }));
    }
    row.expiresAt = row.mode === 'now' ? plus(at, EXPRESS_PAY_WINDOW_MS)
      : datedPayExpiry(agreed, at, row.readyAt, Date.parse(row.createdAt) + quoteValidityDays(ctx.store.settings) * 86400000);
    if (!row.fixed) row.tightDeadline = agreed.projection.scheduling.tightDeadline;
    row.fulfillmentModes = [...(row.shop.deliveryAvailable ? ['delivery'] : []),
      ...(row.shop.pickup ? ['pickup'] : [])];
  }
  changed(ctx, row, action);
}

// Rebuild from the current address and accepted print facts. Only the last
// destination is retained, so an old quote cannot win after an address edit.
function paymentQuote(ctx, row, input) {
  if (row.status !== 'agreed') fail('agreement_required');
  const { fulfillmentMode, addressId = null } = input;
  if (!row.fulfillmentModes.includes(fulfillmentMode)) fail('fulfillment_unavailable');
  if (fulfillmentMode === 'delivery' ? typeof addressId !== 'string' || !addressId.trim() : addressId !== null)
    fail('fulfillment_required', 400);
  const bound = binding(ctx, row);
  const priced = priceJob(ctx.store, recheck(ctx, row), { ...row.selection, deferFulfillment: false,
    addressId, schedule: row.schedule, unitMinor: row.unitMinor, readyAt: row.fixed ? null : row.readyAt }, ctx.id, { allowUnseenStage2Failure: true });
  const { cart, lines, payment, quote: totals, card, destination } = priced;
  if (payment.totalMinor - totals.deliveryFeeMinor !== bound.payment.totalMinor || priced.shopPayMinor !== row.shopPayMinor
    || totals.voucher?.id !== bound.quote.voucher?.id
    || destination.fulfillmentMode !== fulfillmentMode || (fulfillmentMode === 'delivery' && !card.deliveryAvailable)) fail('order_flow_changed');
  if (row.express) {
    cart.id = row.preview.cartId;
    lines.forEach((line, i) => { line.cartId = cart.id; line.id = row.preview.lineIds[i]; });
    payment.expressConfirmation = expressConfirmation(cart, lines);
  }
  if (totals.qrOpensAt) payment.qrOpensAt = totals.qrOpensAt;
  payment.deliveryFeeMinor = totals.deliveryFeeMinor;
  if (!payment.methods.length && !payment.qrOpensAt) fail('payment_unavailable');
  const office = destination.dropoff;
  const pickup = fulfillmentMode === 'delivery' ? null : row.express
    ? { kind: 'shop', name: card.name, address: card.address, distanceMeters: card.distanceMeters, readyAt: row.readyAt }
    : { kind: 'office', name: office.label, address: office.label,
      distanceMeters: distanceMetersBetween(row.selection.origin, office), readyAt: row.readyAt };
  const priceChange = row.selection.voucherId && !bound.quote.voucher
    ? { reason: 'voucher_unavailable', previousPrintMinor: row.offerMinor, printMinor: bound.payment.totalMinor } : null;
  const quoteId = hash([row.id, row.version, addressId, facts(priced), payment, pickup, priceChange]);
  const quote = { quoteId, expiresAt: row.expiresAt, fulfillmentMode, pickup, deliveryAddress: payment.deliveryAddress, payment,
    ...(priceChange ? { priceChange } : {}) };
  return { quote, addressId, priced };
}

function checkout(ctx, row) {
  const { store, client, body, req, at, id } = ctx;
  if (row.status !== 'agreed') fail('agreement_required');
  if (row.oneOrderFlow && (!row.lastQuote || row.lastQuote.quoteId !== body.quoteId)) fail('order_flow_changed');
  const resultQuote = row.oneOrderFlow && paymentQuote(ctx, row, row.lastQuote);
  if (resultQuote && resultQuote.quote.quoteId !== body.quoteId) fail('order_flow_changed');
  if (resultQuote?.quote.priceChange && body.acceptedTotalMinor !== resultQuote.quote.payment.totalMinor) {
    fail('price_confirmation_required');
  }
  const { cart, lines, payment, privateRates } = resultQuote ? resultQuote.priced : binding(ctx, row);
  const method = body.payment?.method;
  if (!payment.methods.includes(method) || (!row.oneOrderFlow && !row.payment.methods.includes(method))) fail('payment_method_not_allowed');
  probedLinks(ctx, row.input.artworkLinks);
  // Snapshot the accepted production window before the new job itself
  // enters the shop queue. Quote validity has served its purpose at checkout.
  const submitBy = row.oneOrderFlow && row.mode === 'dated' && method === 'qr'
    ? datedPayExpiry(resultQuote.priced, at, row.readyAt, Date.parse(at) + 86400000) : null;
  store.carts.push(cart);
  store.cartLines.push(...lines);
  if (row.oneOrderFlow && Object.hasOwn(row.selection, 'voucherId')) {
    const voucherId = resultQuote.priced.quote.voucher?.id ?? null;
    store.voucherCartChoices.push({ id: cart.id, voucherId, removed: voucherId === null });
  }
  const checked = checkedArtworkRequest(lines);
  checked.headers = req.headers;
  const input = row.express ? { looksRight: body.looksRight, expressConfirmation: body.expressConfirmation }
    : method === 'cash' ? { payment: { method } } : {};
  if (row.express && method === 'cash') input.expressPickupPin = 'on_my_way';
  if (body.approval) Object.assign(input, { approval: { ...body.approval, expectedCartVersion: cart.version } });
  // Checkout writes to the real store. Limit the negotiated option to this
  // call even if the surrounding catalogue already is the approved view.
  const original = Object.fromEntries(Object.keys(privateRates).map(key => [key, store[key]]));
  let result;
  try {
    Object.assign(store, privateRates);
    result = checkoutBasket(store, client, cart, input, id, at, checked, { agreement: row, approvalByEditCount: true });
  } finally {
    Object.assign(store, original);
  }
  const order = store.orders.find(o => o.id === result.order.id);
  if (row.oneOrderFlow || row.customListing) order.oneOrderFlow = true;
  if (submitBy && order.payments.initial.amountMinor > 0) {
    // Even a checkout seconds before the shop cutoff gets time to transfer and send proof.
    order.payments.initial.submitBy = new Date(Math.max(Date.parse(submitBy), Date.parse(at) + 30 * 60000)).toISOString();
  }
  if (row.oneOrderFlow && resultQuote.quote.priceChange) row.acceptedPriceChange = {
    ...resultQuote.quote.priceChange, acceptedTotalMinor: body.acceptedTotalMinor, quoteId: body.quoteId, at,
  };
  if (order.totalMinor !== (row.oneOrderFlow ? payment.totalMinor : row.offerMinor) || (row.shopPayMinor != null && order.supplierSubtotalMinor !== row.shopPayMinor)
      || (method === 'qr' && order.payments.initial.amountMinor !== payment.dueMinor)
      || !!row.bigOrder !== !!order.bigOrder) fail('order_flow_changed');
  if (row.express) {
    order.expressOrder.priceMode = row.fixed ? 'fixed' : 'discussion';
    commitExpressAcceptance(store, order, { at, id, actorId: row.offeredBy, actorRole: row.offeredRole,
      acceptedAt: row.fixed ? row.offeredAt : at });
    order.expressOrder.payBy = row.expiresAt;
    order.expressOrder.paymentOptions.payBy = row.expiresAt;
  }
  row.orderId = order.id;
  row.status = 'ordered';
  changed(ctx, row, 'checkout');
  return order;
}

function write(ctx, row, action) {
  const { body, req, side, store, at, user, url } = ctx;
  const key = req.headers['idempotency-key'];
  if (!record(body) || typeof key !== 'string' || !key.trim() || key.length > 200) fail('invalid_request', 400);
  const token = hash(ctx.one ? [user.id, side, 'one', key] : [user.id, side, key]), fingerprint = hash([url.pathname, body]);
  const previous = store.orderFlowRequests.find(r => r.writes.some(w => w.token === token));
  if (previous) {
    if (previous.writes.find(w => w.token === token).fingerprint !== fingerprint) fail('idempotency_key_conflict');
    row = scoped(ctx, previous.id);
    return { status: action === 'request' ? 201 : 200, body: response(row, side, at, action) };
  }
  let order;
  if (action === 'request') row = submit(ctx);
  else {
    expectVersion(row, body, at);
    if (action === 'checkout') order = checkout(ctx, row);
    else reply(ctx, row);
  }
  row.writes.push({ token, fingerprint });
  return { status: action === 'request' ? 201 : 200, body: response(row, side, at, action), mutated: true, order };
}

function response(row, side, at, action) {
  return action === 'checkout' ? { orderId: row.orderId, express: !!row.express } : { deal: deal(row, side, at) };
}

export function isOrderFlowOfferPreview(method, pathname) {
  return method === 'POST' && /^\/supplier\/one-order-flow\/requests\/[^/]+\/offer-preview$/.test(pathname);
}

export async function routeOrderFlow(args) {
  const { req, url, store, user, readBody, now, id, presign } = args;
  const match = /^\/(me|supplier|ops)\/((?:one-)?order-flow)\/(services|calendar|shops|requests)(?:\/([^/]+)(?:\/(reply|quote|checkout|offer-preview))?)?$/.exec(url.pathname);
  if (!match) return null;
  const [, scope, flow, route, requestId, action] = match;
  const one = flow === 'one-order-flow';
  const previewOffer = isOrderFlowOfferPreview(req.method, url.pathname);
  if (action === 'offer-preview' && !previewOffer) fail('not_found', 404);
  const handoff = adminOnly(store, one) && route === 'requests' && scope !== 'supplier';
  if ((!enabled(store, one) && !handoff) || (!one && route === 'calendar') || (one && scope === 'ops') || (!one && action === 'quote')
      || (requestId && route !== 'requests')) fail('not_found', 404);
  const side = scope === 'me' ? 'client' : scope;
  if (!user) fail('unauthorized', 401);
  const role = side === 'ops' ? ['super_admin', 'ops_admin'].find(r => identityHasMembership(user, r)) : side;
  if (!role || !identityHasMembership(user, role)) fail('forbidden', 403);
  if (side === 'ops' && !bigOrdersEnabled(store.settings)) fail('not_found', 404);
  const at = now();
  const ctx = { ...args, at, side, one, handoff, user: selectActorRole(store, user, role, { restrictMemberships: true }) };
  const read = req.method === 'GET';
  // Ordinary shop requests stay off, whatever else is in the body.
  if (handoff && !requestId && req.method === 'POST' && (await readBody(req))?.target !== 'admin') fail('not_found', 404);
  const row = requestId && scoped(ctx, requestId);
  if (read && route === 'requests' && !action) {
    if (!row) {
      if (side === 'client') return { status: 200, body: { requests: clientRequests(store, user.id, at, null, one) } };
      if (side !== 'supplier') fail('not_found', 404);
      const requests = store.orderFlowRequests.filter(r => inFlow(r, one) && sameAudience(store, r) && r.supplierId === user.id && active(r, at))
        .map(r => ({ ...(one ? { ...flowSummary(r), ...supplierCard(r, r.status), status: r.status } : {}),
          id: r.id, version: r.version, summary: r.job.service.name, date: r.date, expiresAt: r.expiresAt }));
      return { status: 200, body: { requests } };
    }
    const body = { deal: deal(row, side, at) };
    if (one || side !== 'client' || url.searchParams.get('include') === 'request') {
      const job = structuredClone(row.job);
      if (side !== 'client' && active(row, at)) {
        for (const art of job.files) {
          const file = store.files.find(f => f.fileId === art.file.fileId && f.ownerId === row.clientId && f.purpose === 'artwork'
            && f.state === 'ready' && !f.deletedAt && !f.deleteRequestedAt && !f.savedFileDeletionRequestedAt && f.artworkCheck?.status === 'passed');
          if (!file) fail('file_not_ready');
          art.file.downloadUrl = (await presign(file.objectKey)).url;
        }
      } else if (side !== 'client') { job.files = []; job.links = []; }
      if (one) {
        body.request = { job, date: row.date, usualReadyAt: row.usualReadyAt,
          ...(side === 'client' ? { shop: row.shop } : {}) };
      } else if (side === 'client') {
        body.request = { job, selection: row.supplierId ? { shop: row.shop, proposal: { date: row.date, addressId: row.selection.addressId } } : null };
      } else {
        body.request = { job, date: row.date, need: row.need, fulfillmentMode: row.selection ? row.selection.addressId ? 'delivery' : 'pickup' : null };
        if (side === 'ops') {
          body.request.selection = row.selection;
          // Only the assigned operator choosing a destination needs the
          // client's saved labels. Never list private pins or street addresses.
          if (row.bigOrder.assignedAdminId === user.id && editable(statusOf(row, at))) {
            body.request.destinations = store.clientAddresses.filter(a => a.clientId === row.clientId && !a.deletedAt)
              .map(({ id, label }) => ({ addressId: id, label }));
          }
        }
      }
    }
    return { status: 200, body };
  }
  if (req.method !== 'POST' && !(read && route === 'services')) fail('not_found', 404);
  if (side !== 'client' && !previewOffer && !(route === 'requests' && action === 'reply')) fail('forbidden', 403);
  const client = store.users.find(u => u.id === (row?.clientId ?? user.id));
  if (!client || (row && !sameReviewData(row, client)) || (client.accountStatus ?? 'active') !== 'active') fail('client_unavailable');
  ctx.client = selectActorRole(store, client, 'client', { restrictMemberships: true });
  ctx.body = read ? null : await readBody(req);
  const result = withClientCatalog(store, ctx.client, () => {
    if (route === 'services' && read && !requestId) {
      const category = url.searchParams.get('categoryCode');
      const query = one && url.searchParams.get('q')?.trim();
      if (!category && !query) fail('category_required', 400);
      const services = catalogue(store, ctx.client, at, category, null, one).map(r => r.print)
        .filter(print => findService(print, query));
      const requests = clientRequests(store, user.id, at, category, one);
      return { status: 200, body: { services, requests } };
    }
    if (one && ['calendar', 'shops'].includes(route) && !requestId && record(ctx.body)) {
      const job = prepareJob(store, ctx.client, ctx.body, at, true);
      if (job.limit.isBigOrder) return { status: 200, body: { target: 'admin', triggers: job.limit.triggers } };
      const preview = prepareFlowPreview(store, job);
      if (preview?.pending) return { status: 202, body: { previewPending: true }, mutated: preview.mutated };
      return { status: 200, body: route === 'calendar' ? flowCalendar(store, job, ctx.body, id) : printerMap(store, job, ctx.body, id, previousShops(ctx)).body, mutated: !!preview?.mutated };
    }
    if (route === 'shops' && !requestId && record(ctx.body)) {
      const job = prepareJob(store, ctx.client, ctx.body, at);
      const preview = prepareFlowPreview(store, job);
      if (preview?.pending) return { status: 202, body: { shops: [], previewPending: true }, mutated: preview.mutated };
      return { status: 200, body: { shops: shopQuotes(store, job, ctx.body.origin, id) }, mutated: !!preview?.mutated };
    }
    if (route !== 'requests' || (!!row !== !!action)) fail('not_found', 404);
    if (previewOffer) {
      if (!record(ctx.body) || Object.keys(ctx.body).some(key => !['expectedVersion', 'unitMinor', 'readyAt'].includes(key))) fail('invalid_request', 400);
      expectVersion(row, ctx.body, at);
      if (!editable(row.status)) fail('request_closed');
      if (row.fixed) fail('express_fixed_price');
      if (!positive(ctx.body.unitMinor)) fail('invalid_shop_price', 400);
      const { priced } = offerTerms(ctx, row, { preview: true });
      return { status: 200, body: { shopPayMinor: priced.shopPayMinor } };
    }
    if (action === 'quote') {
      if (!record(ctx.body)) fail('invalid_request', 400);
      expectVersion(row, ctx.body, at);
      const { quote, addressId } = paymentQuote(ctx, row, ctx.body);
      row.lastQuote = { quoteId: quote.quoteId, fulfillmentMode: quote.fulfillmentMode, addressId };
      ctx.audit(store, { actor: ctx.user, action: 'order_flow.quote', entityType: 'order_flow_request', entityId: row.id,
        detail: { version: row.version, fulfillmentMode: quote.fulfillmentMode, totalMinor: quote.payment.totalMinor } });
      return { status: 200, body: quote, mutated: true };
    }
    return write(ctx, row, action || 'request');
  });
  if (result.order) result.client = ctx.client;
  if (result.order?.expressOrder && ctx.body.payment.method === 'cash') {
    await routeAcceptFirst({ req, url: new URL('/orders/' + result.order.id + '/express/pay', url), store, user: ctx.client,
      readBody: async () => ({ method: 'cash_at_pickup', expectedAmountMinor: result.order.totalMinor,
        fileReplacementAcknowledged: ctx.body.fileReplacementAcknowledged }), id, now });
  }
  return result;
}
