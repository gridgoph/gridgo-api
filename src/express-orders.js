import { marketEnabled, marketListing, marketOptionRate } from './market-prices.js';
import { sourceOf } from './market-policy.js';
import { currentPrintSupported } from './paper-express.js';
import { paperPlanRate, paperTrial, documentPapers } from './paper-eligibility.js';
import { shouldRefundShopFailure, requestShopFailureRefund } from './shop-failure-refund.js';
import { EXPRESS_REPLACEMENT_LIMIT, expressProductionPrints, paidReplacementTotals, pendingReplacement, replacementAwaitingPayment, replacementCount,
  replacementHistory, replacementLocked, replacementPaidBasis, replacementPaymentView, replacementSummary } from './express-replacement-policy.js';
import { priceDiscussion, publicPriceChanges, publicPriceDiscussion } from './express-price-discussion.js';
import { publicShopExtras } from './express-chat-extras.js';
import { topShopBadge, nearestTopShopOrder } from './shop-leaderboard-months.js';
import { publicExpressPrint } from './express-shop-pricing.js';
import {recordMissedOffer} from './shop-job-policy.js';
import {shopMoneySettings} from './shop-money-settings.js';
import { homePrinterStatus, recordHomeOffer, snapshotHomePrinter, homeDistance, homePrinterNameVisible } from './home-printers.js';
import { groupExpressMoved, cancelGroupExpressOrder } from './group-express-recovery.js';
import { supplierVerified, rankVerifiedWithinDistance } from "./supplier-verification.js";
import { staffExpressProjection } from './shop-staff-order.js';
import { assertDocumentRequest, documentColourCode } from './document-capabilities.js';
import { expressPricingOf, expressTableListing, readyByCloseListing, tableExpressOptions, tableFirstExpressListings } from './add-products-express.js';
import { listingAcceptsArtwork } from './file-formats.js';
import { randomInt } from 'node:crypto';
import { approvedCatalogView, cloneApprovedCatalogView } from './catalog-review-state.js';
import { expressOrderProduct, expressPriceSettings, expressProductForOrder, listingExpress } from './express.js';
import { catalogItemBlockers, itemTurnaroundHours, publicCatalogItem, catalogGroupsForItem, selectedCatalogPrice } from './supplier-catalog.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { publicShopRating, shopJobsAhead } from './shop-rating.js';
import { distanceMetersBetween, distanceZoneForDistance, deliveryFeeForDistance } from './operational-model.js';
import { sameReviewData } from './review-data.js';
import { expressAvailability } from './shop-availability.js';
import { isOpenAt } from './availability.js';
import { operatingHours } from './operating-hours.js';
import { projectExpressNightFinish, projectShopFinish, projectListingGroup, readyByCloseProjection } from './order-match.js';
import { testerProgress } from './founding-testers.js';
import { privilegedAdminMemberships, queueOrderInvalidate } from './notifications.js';
import { PICKUP_PIN_VERSION, publicPickupPin, voucherCashBlocked } from './pickup-pin.js';
import { EXPRESS_ACCEPT_FIRST_MS, expressRoutingRules, expressAnswerTime, restrictPaymentOptions } from './express-checkout-rules.js';
import { buildExpressShopFactIndex, expressShopLogo, expressShopServices, expressPaymentMethods } from './express-shop-facts.js';
import { shopVisibleTo } from './shop-map-visibility.js';

export const EXPRESS_ACCEPT_MS = 5 * 60_000;
/** Accept-first refusals are routed by express-accept-first.js, registered at load
 * to keep this module free of an import cycle with checkout. */
let acceptFirstRefusal = null;
export function onAcceptFirstRefusal(handler) { acceptFirstRefusal = handler; }
export function expressFail(status, code, message = code, details = undefined) {
  throw Object.assign(new Error(message), { status, code, details });
}
export function expressRates(settings) { return settings?.expressRates ?? {bwMinor:300,colourMinor:500}; }
export function validateExpressRates(rates) {
  if (!rates || typeof rates !== 'object' || Array.isArray(rates) || Object.keys(rates).some(k=>!['bwMinor','colourMinor'].includes(k))
    || ![rates.bwMinor,rates.colourMinor].every(n=>Number.isSafeInteger(n)&&n>0)) expressFail(400,'invalid_express_rates');
  return rates;
}
export function expressLinePrice(line) {
  if(line.expressPrint?.pagePricing) {
    const {pages}=line.expressPrint.pagePricing,quantity=line.quantity;
    if(!Number.isSafeInteger(quantity)||quantity<1||pages.length!==line.documentPages?.printed||pages.some(p=>!Number.isSafeInteger(p.priceMinor)||p.priceMinor<0))expressFail(400,'invalid_express_print');
    const value=pages.reduce((sum,p)=>sum+BigInt(p.priceMinor),0n)*BigInt(quantity),units=BigInt(pages.length)*BigInt(quantity)*1000n;
    if(value>BigInt(Number.MAX_SAFE_INTEGER)||units>BigInt(Number.MAX_SAFE_INTEGER))expressFail(400,'invalid_money');
    if(Number(value)!==line.expressPrint.pagePricing.subtotalMinor)expressFail(400,'invalid_express_print');
    const rates=new Set(pages.map(p=>p.priceMinor));
    return {unit:'per_page',quantity,unitRateMinor:rates.size===1?pages[0].priceMinor:0,billableMilliUnits:Number(units),lineSubtotalMinor:Number(value)};
  }
  const rate=line.expressPrint?.rateMinor, pages=line.documentPages?.printed, quantity=line.quantity;
  if (!(Number.isSafeInteger(rate) && (rate > 0 || rate === 0 && line.expressPrint.askPrice === true)) || ![pages,quantity].every(n=>Number.isSafeInteger(n)&&n>0)) expressFail(400,'invalid_express_print');
  const value=BigInt(rate)*BigInt(pages)*BigInt(quantity), units=BigInt(pages)*BigInt(quantity)*1000n;
  if(value>BigInt(Number.MAX_SAFE_INTEGER)||units>BigInt(Number.MAX_SAFE_INTEGER)) expressFail(400,'invalid_money');
  return {unit:'per_page',quantity,unitRateMinor:rate,billableMilliUnits:Number(units),lineSubtotalMinor:Number(value)};
}
export function expressPoint(point) {
  if(!point || !Number.isFinite(point.lat)||!Number.isFinite(point.lng)||Math.abs(point.lat)>90||Math.abs(point.lng)>180) expressFail(400,'invalid_express_location');
  return {lat:point.lat,lng:point.lng,...(typeof point.label==='string'?{label:point.label.slice(0,500)}:{})};
}
export function expressProductListing(item, productType) {
  const config = expressPriceSettings(productType);
  return config?.pricingUnits.includes(item.pricingUnit) && item.subcategoryCode === config.subcategoryCode
    && (!config.pricePath || !item.pricedByColour);
}
/** Shop cards use the fastest listing; an actual job must fit its selected work. */
export function assertExpressNightJob(source, supplierId, lines, fulfillmentMode, at) {
  const store=approvedCatalogView(source),profile=store.supplierProfiles.find(p=>p.userId===supplierId);
  const availability=expressAvailability(profile,store.settings,at,fulfillmentMode);
  if(!availability)expressFail(409,'express_shop_unavailable');
  const byClose=lines.some(line=>readyByCloseListing(store.settings,store.catalogItems.find(item=>item.id===line.catalogItemId)));
  if(!availability.nightWindow&&!byClose)return;
  // Same day (until close) throws express_same_day_unavailable when it cannot finish before closing.
  const {projection}=projectListingGroup(store,lines,{now:at});
  // Riders' hours bind a night delivery only, as for every daytime Express listing.
  if(availability.nightWindow && fulfillmentMode==='delivery' && !isOpenAt(operatingHours(store.settings).schedule,projection.promiseBy))expressFail(409,'express_shop_unavailable');
}
/** Called inside an open night window. A delivery must finish while riders can work. */
export function expressNightShopProjection(store, supplierId, productType, fulfillmentMode, hours, at, capacityBlocked = null) {
  if (!expressPriceSettings(productType)?.nightAllowed) return null;
  try {
    const { projection } = projectExpressNightFinish(store, supplierId, hours, at);
    if (fulfillmentMode === 'delivery' && !isOpenAt(operatingHours(store.settings).schedule, projection.promiseBy)) return null;
    return projection;
  } catch (error) {
    if (error.code === 'express_night_capacity') {
      capacityBlocked?.add(supplierId);
      return null;
    }
    throw error;
  }
}

export function expressShopList(source,user,{location,sort='nearest',fulfillmentMode='pickup',includeClosed=false,productType='documents',forMap=false,acceptFirst=false,capacityBlocked=null,trial=paperTrial(source)}={},at) {
  location=expressPoint(location);
  if(!['pickup','delivery'].includes(fulfillmentMode)) expressFail(400,'invalid_fulfillment_mode');
  if(!['nearest','top_rated','fewest_jobs'].includes(sort)) expressFail(400,'invalid_express_sort');
  const store=approvedCatalogView(source), blockers=supplierMatchBlockersFor(store,at);
  const services = new Map((store.supplierServices || []).map(service => [service.id, service]));
  const usersById = new Map((store.users || []).map(u => [u.id, u]));
  const profilesById = new Map((store.supplierProfiles || []).map(p => [p.userId, p]));
  const itemsBySupplier = new Map();
  for (const item of store.catalogItems || []) {
    let list = itemsBySupplier.get(item.supplierId);
    if (!list) itemsBySupplier.set(item.supplierId, (list = []));
    list.push(item);
  }
  const approvedAtByUser = new Map();
  for (const c of store.approvalCases || []) {
    if (c.kind === 'supplier' && c.status === 'approved' && !approvedAtByUser.has(c.userId)) approvedAtByUser.set(c.userId, c.decidedAt);
  }
  const factIndex = buildExpressShopFactIndex(store, user);
  const rows=[];
  for(const profile of store.supplierProfiles||[]) {
    if(forMap && !shopVisibleTo(profile,user))continue;
    const supplierId=profile.userId, supplier=usersById.get(supplierId);
    if(profile.homePrinter&&(productType!=='documents'||homePrinterStatus(store,profile,at).newOrdersPaused
      ||fulfillmentMode==='pickup'&&!homePrinterStatus(store,profile,at).allowHomePickup))continue;
    const availability=expressAvailability(profile,store.settings,at,fulfillmentMode);
    const shopAvailability=profile.homePrinter?availability:expressAvailability(profile,store.settings,at,'pickup');
    if((!availability&&!includeClosed) || !supplier || !sameReviewData(user,supplier)
      || blockers(supplierId,profile).some(code=>!includeClosed||code!=='shop_closed') || profile.expressEnabled===false) continue;
    const listingStore=includeClosed&&!shopAvailability?cloneApprovedCatalogView(store,{supplierProfiles:store.supplierProfiles.map(p=>p.userId===supplierId
      ?{...p,isClosed:false,availability:{...p.availability,pausedUntil:null}}:p)}):store;
    // Table first (option A): the shop's Add products table prices every box it filled.
    // Use the public listing's eligibility and turnaround without rebuilding
    // the complete catalogue card (photos, options, hours) for each map pass.
    const listings=tableFirstExpressListings(store.settings,(itemsBySupplier.get(supplierId)||[]).filter(item=>(listingExpress(item,store.settings)
      || (trial && marketListing(store,item) && documentPapers.some(paper => marketEnabled(store,supplierId,{paper}))))
      && expressProductListing(item,productType) && !catalogItemBlockers(listingStore,item,{publicOnly:true,at,express:true}).length));
    if(!listings.length) continue;
    const jobsAhead=shopJobsAhead(store,supplierId,supplier);
    // The card's ready time is the table's Express ready time when the shop has one.
    const isTable=item=>expressTableListing(store.settings,item);
    const timed=listings.some(isTable)?listings.filter(isTable):listings;
    const hoursOf=items=>Math.min(...items.map(item=>itemTurnaroundHours(item,services.get(item.supplierServiceId))||1));
    // Same day (until close) on a table: only while its two-hour finish fits
    // before the shop closes today; otherwise the shop's other listings decide.
    const byClose=item=>readyByCloseListing(store.settings,item);
    const others=listings.filter(item=>!byClose(item));
    let projection = { promiseBy: null };
    if (availability?.nightWindow) {
      // The shop stays while any listing could finish in the window; a file's
      // own listing is checked by the draft (assertExpressNightJob).
      const night = duration => expressNightShopProjection(store, supplierId, productType, fulfillmentMode, duration, at,
        availability.nightWindow.temporary ? capacityBlocked : null);
      projection = (timed.some(byClose) ? null : night(hoursOf(timed)))
        ?? (timed === listings || !others.length ? null : night(hoursOf(others)));
      if (projection) capacityBlocked?.delete(supplierId);
      if (!projection) continue;
    } else if (availability) {
      const day=items=>{
        const sameDay=items.some(byClose);
        const finish=projectShopFinish(store, { supplierId, turnaroundHours: hoursOf(items), units: 1, now: at, ownHours: sameDay, acceptFirst: acceptFirst===true }).projection;
        return sameDay?readyByCloseProjection(store,supplierId,finish,at):finish;
      };
      projection = day(timed) ?? (timed === listings || !others.length ? null : day(others));
      if (!projection) continue;
    }
    const createdAt=approvedAtByUser.get(supplierId)||supplier.createdAt, age=Date.parse(at)-Date.parse(createdAt);
    const home=profile.supplierType==='home',barangay=home?(profile.barangay||'Barangay unavailable'):null;
    const distance=distanceMetersBetween(location,profile.shop),distanceZone=distanceZoneForDistance(distance,store.settings);
    const verified=supplierVerified(store,supplierId);
    rows.push({supplierId,verified,verificationLevel:verified?'verified':'starter',printerType:home?'home':'shop',barangay,
      catalogItemIds:listings.map(item=>item.id),name:home?barangay:profile.shopName||supplier.name||'Shop',address:home?barangay:profile.shop.label||'',
      location:home?null:structuredClone(profile.shop),distanceMeters:home?Math.max(500,Math.ceil(distance/500)*500):distance,distanceApproximate:home,distanceZone,
      zone:{...distanceZone,code:({nearby:'A',away:'B',long_distance:'C'})[distanceZone.key]||null},
      deliveryFeeMinor:fulfillmentMode==='delivery'?deliveryFeeForDistance(distance,store.settings):null,
      walkingTimeMinutes:fulfillmentMode==='pickup'?Math.ceil((home?Math.max(500,Math.ceil(distance/500)*500):distance)/80):null,walkingEstimateSource:fulfillmentMode==='pickup'?'straight_line_80m_per_minute':null,
      isOpenNow:!!shopAvailability,selectable:!!availability,openStatus:shopAvailability?(shopAvailability.nightWindow&&!shopAvailability.nightWindow.home?'night':'open'):'closed',
      rating:publicShopRating(store,supplierId),jobsAhead,...expressAnswerTime(store,supplierId,at),
      logo:expressShopLogo(store,supplierId,home,factIndex),services:expressShopServices(store,supplierId,at,factIndex),
      paymentMethods:expressPaymentMethods(store,user,{home,verified,fulfillmentMode,cashBarred:factIndex.cashBarred}),
      readyAt:availability?projection.promiseBy:null,deliveryAvailable:availability?.deliveryAvailable||false,nightWindow:availability?.nightWindow||null,busy:jobsAhead>=3,isNew:Number.isFinite(age)&&age>=0&&age<7*86400000});
  }
  for(const row of rows){row.topShopBadge=topShopBadge(store,row.supplierId,at);row.topShop=Boolean(row.topShopBadge);}
  rows.sort((a,b)=>(sort==='top_rated'?(b.rating?.average||0)-(a.rating?.average||0):sort==='fewest_jobs'?a.jobsAhead-b.jobsAhead:0)
    ||distanceMetersBetween(location,profilesById.get(a.supplierId).shop)-distanceMetersBetween(location,profilesById.get(b.supplierId).shop)||a.supplierId.localeCompare(b.supplierId));
  if(sort!=='nearest'&&rows.length>1) {const index=rows.findIndex(r=>r.isNew);if(index>=0){const [row]=rows.splice(index,1);rows.splice(1,0,row);}}
  const ranked=rows.some(row=>row.printerType==='home')?rows:rankVerifiedWithinDistance(rows);
  if(sort==='nearest')ranked.sort((a,b)=>Number(b.selectable)-Number(a.selectable)||nearestTopShopOrder(sort,a,b));
  return ranked;
}
export function expressStatus(order) {
  if(order.state==='cancelled')return order.expressOrder?.reroute?.status==='moved'?'moved':'cancelled';
  if(order.expressOrder?.pickedUpAt)return 'picked_up';
  if(['delivered','issue_window_open','completed','payout_released'].includes(order.state))return 'delivered';
  if(['ready_for_dispatch','rider_assigned','picked_up','out_for_delivery','awaiting_collection'].includes(order.state))return 'ready';
  if(['production','supplier_self_qc'].includes(order.state))return 'printing';
  if(['supplier_accepted','payment_authorized','awaiting_initial_payment'].includes(order.state)||order.shopAcceptance?.status==='accepted')return 'accepted';
  return 'sending';
}
export function publicExpress(order,user) {
  const e=order.expressOrder;if(!e)return null;
  const own=user?.role==='client'&&user.id===order.clientId, staff=['ops_admin','super_admin'].includes(user?.role), shop=user?.role==='supplier'&&user.id===order.supplierId;
  if(!own&&!staff&&!shop&&user?.id!==order.riderId)return null;
  const result = {status:expressStatus(order),paymentTiming:e.paymentTiming||'checkout',originalSupplierId:e.originalSupplierId,currentSupplierId:order.supplierId,declineCount:e.declines,
    ...(e.priceMode && (own || staff || shop) ? { priceMode: e.priceMode } : {}),
    acceptBy:order.shopAcceptance?.status==='pending'?order.shopAcceptance.deadlineAt:null,
    events:structuredClone(e.events||[]),refundRequired:e.refundRequired===true,repickRequired:e.repickRequired===true,payBy:e.payBy||null,
    // No code while the order cannot be handed over for cash (src/pickup-pin.js), as with the PIN.
    ...(own&&order.fulfillmentMode==='pickup'&&e.pickupCode&&['ready','picked_up'].includes(expressStatus(order))&&!voucherCashBlocked(order)?{pickupCode:e.pickupCode}:{}),
    ...(e.pickedUpAt&&(own||staff||shop)?{pickedUpAt:e.pickedUpAt}:{}),
    ...publicPickupPin(order,user,{own,shop,staff}),
    ...(own||staff||shop?{printSettings:structuredClone(e.printSettings||[])}:{})};
  const shopTopUp = shop && replacementAwaitingPayment(order);
  if (shopTopUp) result.printSettings = [];
  else if (result.printSettings && replacementCount(order)) {
    const withdrawn = e.fileReplacementRefund || replacementHistory(order).some(row => row.successorOrderId);
    result.printSettings = shop && withdrawn ? [] : expressProductionPrints(order, { includePending: shop });
  }
  if(own&&!staff&&!shop) {
    if(order.groupOrder)result.printSettings=result.printSettings.filter(p=>p.groupMemberId===user.id);
  }
  if(result.printSettings) {
    result.printSettings=result.printSettings.map(print=>publicExpressPrint(print,user?.role));
    const priceSource = sourceOf(result.printSettings);
    if (priceSource) result.priceSource = priceSource;
  }
  if (e.acceptFlow === 2 && (own || staff || shop)) {
    result.product = expressProductForOrder(order);
    if (e.askPrice) result.askPrice = true;
    if (e.knock) {
      result.fromKnock = true;
      if (own || staff) result.knockId = e.knock.id;
    }
    if (priceDiscussion(order)) result.priceDiscussion = publicPriceDiscussion(order);
    if (e.priceChanges?.length) result.priceChanges = publicPriceChanges(order, { staff });
    // Work-only disposition: this offer is the same shop's re-send of an unpaid replacement file.
    if (shop) result.fileReplacementResend = e.fileReplacementResend === true;
  }
  if(e.acceptFlow===2)Object.assign(result,acceptFirstProjection(order,{own,staff,shop}));
  else if ((own || staff) && e.fileReplacementRefund) {
    result.reroute = rerouteProjection(order);
    result.request = { requestId: e.requestId || order.id, attempt: e.attempt || 1,
      previousOrderId: e.previousOrderId || null, nextOrderId: e.reroute?.nextOrderId || null };
  }
  const visibleHistory = replacementHistory(order).filter(row => !shop || !['awaiting_payment', 'payment_cancelled', 'payment_expired'].includes(row.shopAnswer));
  if ((own || staff || shop) && (shopTopUp || visibleHistory.length || replacementCount(order) || e.fileReplacementAcknowledgedAt)) {
    const pending = pendingReplacement(order);
    const latest = visibleHistory.at(-1);
    const earnings = pending && replacementPaidBasis(order).principalMinor;
    result.fileReplacement = {
      changesLeft: Math.max(0, EXPRESS_REPLACEMENT_LIMIT - replacementCount(order)), locked: replacementLocked(order),
      ...(shopTopUp ? { workHold: { reason: 'awaiting_client_top_up', deadlineAt: e.fileReplacementAnswerBy ?? null } } : {}),
      ...((own || staff) ? { acknowledgedAt: e.fileReplacementAcknowledgedAt ?? null, payment: replacementPaymentView(latest),
        ...(e.fileReplacementRefund ? { refund: { id: e.fileReplacementRefund.requestId ?? e.fileReplacementRefund.replacementId,
          ...(e.fileReplacementRefund.simulated ? { simulated: true } : {}), status: e.fileReplacementRefund.status,
          amountMinor: e.fileReplacementRefund.amountMinor } } : {}) } : {}),
      pending: pending ? { ...replacementSummary(pending), printSettings: publicExpressPrint(pending.print,user.role),
        ...(shop || staff ? { shopEarningsMinor: earnings, previousShopEarningsMinor: earnings - (pending.payment?.principalMinor || 0) } : {}) } : null,
      latest: latest ? replacementSummary(latest) : null,
    };
  }
  if ((own || staff || shop) && result.product && replacementHistory(order).some(row => row.shopAnswer === 'accepted')) {
    const prints = expressProductionPrints(order);
    result.product = expressOrderProduct(e.routing?.productType, prints);
    if (result.money) result.money.printedPages = result.product.unitCount;
  }
  return ['staff','manager'].includes(user?.shopRole) ? staffExpressProjection(result) : result;
}
const REROUTE_OPTIONS = { price_check: ['accept', 'pick', 'cancel'], exhausted: ['search_away', 'keep_trying', 'pick', 'cancel'],
  retrying: ['pick', 'cancel'], discussion_choice: ['same_price', 'find_shop', 'cancel'], discussion_map: ['pick', 'cancel'] };
function rerouteProjection(order) {
  const e = order.expressOrder, r = e.reroute;
  return r ? { status:r.status,at:r.at,expiresAt:r.expiresAt||null,reason:r.reason||null,nextOrderId:r.nextOrderId||null,retryUntil:r.retryUntil||null,
    candidate:r.candidate?structuredClone(r.candidate):null,searchAway:r.searchAway?structuredClone(r.searchAway):null,
    ...(e.askPrice && r.status === 'discussion_choice' ? { samePriceAvailable: false } : {}),
    options:order.state==='supplier_assigned' || (order.state==='cancelled' && e.fileReplacementRefund?.status==='paid')
      ? REROUTE_OPTIONS[r.status] ?? [] : [],
    ...(['discussion_choice', 'discussion_map'].includes(r.status) ? { excludedSupplierIds: [...(e.routing.triedSupplierIds || [order.supplierId])] } : {})} : null;
}
/** Accept-first facts. The client sees its own price breakdown (shop price, GRIDGO
 * fee, delivery, discounts) but never payout stages; shops see only their offer. */
function acceptFirstProjection(order,{own,staff,shop}) {
  const e=order.expressOrder,status=expressStatus(order),out={acceptFlow:2,acceptWindowSeconds:order.shopAcceptance?.windowSeconds ?? EXPRESS_ACCEPT_FIRST_MS/1000};
  out.request={requestId:e.requestId||order.id,attempt:e.attempt||1,previousOrderId:e.previousOrderId||null,nextOrderId:e.reroute?.nextOrderId||null,
    shopInRound:e.routing?.roundAsked||1,shopsPerRound:expressRoutingRules(order).shopsPerRound};
  if(!own&&!staff)return shop?{request:{attempt:out.request.attempt},acceptFlow:2,acceptWindowSeconds:out.acceptWindowSeconds,
    ...(e.shopExtras?{shopExtras:publicShopExtras(order)}:{})}:out;
  Object.assign(out, e.answerTime || {averageAnswerSeconds:null,answerTimeSampleCount:0,answerTimeWindowDays:30});
  if(own&&homePrinterNameVisible(order,{id:order.clientId,role:'client'}))out.homePrinterFirstName=order.homePrinter.firstName||null;
  out.reroute=rerouteProjection(order);
  out.shopExtras=publicShopExtras(order);
  const schedule=order.serviceFeeSchedule;
  out.money={printingMinor:order.expressOrder?.shopExtras?.printingMinor??order.supplierSubtotalMinor,extrasMinor:order.expressOrder?.shopExtras?.appliedAt?order.expressOrder.shopExtras.price.extrasMinor:0,gridgoFeeMinor:order.grossServiceFeeMinor??order.serviceFeeMinor,
    feeRule:schedule?.version===3?{minimumMinor:schedule.minimumMinor,rateBasisPoints:schedule.rateBps,applied:order.serviceFeeWorking?.[0]?.applied??null,roundTotalUpToMinor:schedule.roundTotalUpToMinor}:null,
    deliveryFeeMinor:order.deliveryFeeMinor,discountMinor:(order.organizationDiscountMinor||0)+(order.voucherDiscountMinor||0)+(order.memberPerkMinor||0),totalMinor:order.totalMinor,
    printedPages:(e.printSettings||[]).reduce((sum,p)=>sum+(p.pages?.printed||0)*(p.copies||1),0)};
  const replacement = paidReplacementTotals(order);
  if (replacement.totalMinor) {
    out.money.printingMinor += replacement.principalMinor;
    out.money.gridgoFeeMinor += replacement.grossFeeMinor;
    out.money.discountMinor += replacement.grossFeeMinor - replacement.feeMinor;
    out.money.totalMinor += replacement.totalMinor;
  }
  if (e.askPrice && e.priceDiscussion?.status !== 'agreed') {
    Object.assign(out.money, { printingMinor: null, gridgoFeeMinor: null, discountMinor: null, totalMinor: null });
  }
  // A client is never told to pay cash at the counter for an order that cannot take it (voucherCashBlocked).
  const cashHidden=own&&!staff&&voucherCashBlocked(order);
  out.payment={method:cashHidden?null:e.paymentRelease?.method||(order.payments?.initial?.status==='pending_confirmation'?'qr_ph':null),release:e.paymentRelease&&!cashHidden?structuredClone(e.paymentRelease):null,
    review:e.paymentReview?structuredClone(e.paymentReview):null,start:e.paymentStart?structuredClone(e.paymentStart):null,lateReceipt:e.lateReceipt?structuredClone(e.lateReceipt):null,status:order.payments?.initial?.status||null,
    options:own&&status==='accepted'&&order.state==='awaiting_initial_payment'&&order.payments?.initial?.status==='not_submitted'?structuredClone(restrictPaymentOptions(order,e.paymentOptions)||null):null};
  const point=order.homePrinter?.supplierId===order.supplierId?order.homePrinter.pickupPoint:null;
  out.pickupPoint=null;
  if(own&&point&&order.fulfillmentMode==='pickup'&&['accepted','printing','ready'].includes(status)&&order.shopAcceptance?.status==='accepted') {
    const meters=Math.round(homeDistance(e.location,point));
    out.pickupPoint={kind:point.kind,description:point.description,lat:point.lat,lng:point.lng,barangay:order.homePrinter.barangay,
      distanceMeters:meters,walkingTimeMinutes:Math.max(1,Math.ceil(meters/80)),walkingEstimateSource:'straight_line_80m_per_minute',onlyVisibleToYou:true};
  }
  return out;
}
export function startExpressAcceptance(order,at,settings) {
  if(order.expressOrder?.acceptFlow===2) {
    const seconds=order.expressOrder.askPrice ? EXPRESS_ACCEPT_FIRST_MS / 1000 : shopMoneySettings(settings).acceptanceSeconds;
    order.shopAcceptance={supplierId:order.supplierId,assignedAt:at,deadlineAt:new Date(Date.parse(at)+seconds*1000).toISOString(),windowSeconds:seconds,status:'pending'};
    return;
  }
  order.shopAcceptance={supplierId:order.supplierId,assignedAt:at,deadlineAt:new Date(Date.parse(order.groupOrder?.shopDecision?.status==='pending'?order.groupOrder.shopDecision.deadlineAt:at)+EXPRESS_ACCEPT_MS).toISOString(),workingMinutes:5,status:'pending'};
  order.expressOrder.events.push({state:'sending',supplierId:order.supplierId,at});
}
export function expressEvent(store,order,state,{at,id,actorId=null,actorRole=actorId?'supplier':'system',reason=null}) {
  order.updatedAt=at;
  (order.expressOrder.events||=[]).push({state,at,supplierId:order.supplierId});
  (store.auditLog||=[]).push({id:id('aud'),at,actorId,actorRole,action:`express.${state}`,entityType:'order',entityId:order.id,orderId:order.id,reason,detail:{supplierId:order.supplierId,declines:order.expressOrder.declines}});
  // The parties already received the request agreement when Pay opened.
  if (state === 'accepted' && order.expressOrder.agreementSource) {
    queueOrderInvalidate(store,order,['orders','jobs']);
    return;
  }
  for(const recipient of [{userId:order.clientId,role:'client'},{userId:order.supplierId,role:'supplier'},...privilegedAdminMemberships(store)].filter(r=>!order.groupOrder||r.userId!==order.clientId)) {
    (store.notifications||=[]).push({id:id('ntf'),at,userId:recipient.userId,appRole:recipient.role,type:'express_order',orderId:order.id,title:'Express order update',body:`Your Express order is ${state.replaceAll('_',' ')}.`,read:false});
  }
  queueOrderInvalidate(store,order,['orders','jobs','notifications']);
}
export function declineExpress(store,order,{at,id,kind='declined',actorId=null,reason=null}) {
  const e=order.expressOrder;
  if(!e || order.state!=='supplier_assigned'||order.shopAcceptance?.status!=='pending')expressFail(409,'express_acceptance_not_pending');
  if((order.payoutMilestones||[]).some(p=>p.status==='released') || (store.refundSupplierPayouts||[]).some(p=>p.orderId===order.id&&p.status==='released'))expressFail(409,'express_reassignment_payout_released');
  const previous=order.supplierId;
  if(e.acceptFlow!==2)recordHomeOffer(store,previous,kind,at);
  e.declines++;e.declinedSupplierIds=[...new Set([...(e.declinedSupplierIds||[]),previous])];
  order.shopAcceptance.status=kind;
  if(kind==='timed_out' && !e.askPrice && !e.knock)recordMissedOffer(store,order,{at,id});
  e.events.push({state:kind,at,supplierId:previous,reason:kind==='timed_out'?(e.acceptFlow===2?`No response within ${order.shopAcceptance.windowSeconds||60} seconds.`:'No response within five minutes.'):reason});
  // A paid refusal ends this shop's work. Unpaid accept-first requests
  // retain their existing reroute and price-choice timers.
  if (shouldRefundShopFailure(store, order, kind)) {
    e.refundRequired = true;
    requestShopFailureRefund(store, order, { at, id, kind, actor: { id: actorId, role: 'supplier' } });
    return;
  }
  // Declines affect acceptance only; missed offers also drive availability.
  if(e.acceptFlow===2&&['declined','timed_out'].includes(kind)) {
    if(!acceptFirstRefusal)throw new Error('accept-first routing is not loaded');
    return acceptFirstRefusal(store,order,{at,id,kind,actorId,reason});
  }
  const client=store.users.find(u=>u.id===order.clientId);
  const manual=e.paymentTiming==='after_acceptance'||e.printSettings?.some(print=>print.printVersion===2||print.paper==='a3'||print.productType==='plans');
  const originalPickup=order.pickup||store.supplierProfiles.find(p=>p.userId===e.originalSupplierId)?.shop;
  const originalZone=e.printerZone?.key||(order.fulfillmentMode==='delivery'?order.distanceZone?.key:null)
    ||distanceZoneForDistance(distanceMetersBetween(originalPickup,e.location),store.settings).key;
  const zoneSettings=e.deliveryFeeBands?{...store.settings,deliveryFeeBands:e.deliveryFeeBands}:store.settings;
  const sameZone=shop=>distanceZoneForDistance(distanceMetersBetween(
    store.supplierProfiles.find(profile=>profile.userId===shop.supplierId).shop,
    order.fulfillmentMode==='delivery'?order.dropoff:e.location),zoneSettings).key===originalZone;
  const trial=e.paperPreview===true;
  const prints=trial?expressProductionPrints(order):e.printSettings||[];
  const canRoute = !manual && (kind === 'given_back' || e.declines < 3)
    && (!trial || (client && sameReviewData(order,client)));
  const replacement = canRoute && expressShopList(store,client,{
    location:order.fulfillmentMode==='delivery'?order.dropoff:e.location, fulfillmentMode:order.fulfillmentMode, trial,
  },at).find(shop=>!e.declinedSupplierIds.includes(shop.supplierId)
    && expressReplacementSupports(store,shop,prints,order.fulfillmentMode,at,trial)
    && sameZone(shop));
  if(replacement) {
    order.supplierId=replacement.supplierId;
    if(replacement.nightWindow)e.nightWindow=structuredClone(replacement.nightWindow);else delete e.nightWindow;
    order.pickup=structuredClone(store.supplierProfiles.find(p=>p.userId===replacement.supplierId).shop);
    snapshotHomePrinter(store,order);
    for(const job of store.orderJobs||[])if(job.orderId===order.id){job.supplierId=order.supplierId;job.pickup=structuredClone(order.pickup);job.updatedAt=at;}
    groupExpressMoved(store,order,{at,id});
    expressEvent(store,order,'moved',{at,id,actorId,reason:kind==='timed_out'?'No response within five minutes.':reason});startExpressAcceptance(order,at);
  } else {
    if(manual)e.repickRequired=true;
    order.state='cancelled';order.cancelledAt=at;order.cancelledBy=null;order.cancellationReason='No Express shop accepted the order.';
    e.refundRequired=Object.values(order.payments||{}).some(p=>p.status==='confirmed');
    for(const job of store.orderJobs||[])if(job.orderId===order.id){job.state='cancelled';job.updatedAt=at;}
    order.timeline.push({at,state:'cancelled',by:'system',note:order.cancellationReason});
    if(order.groupOrder)cancelGroupExpressOrder(store,order,e.declines>=3?'three_declines':'no_shop_in_zone',{at,id});
    expressEvent(store,order,'cancelled',{at,id,actorId,reason:kind==='timed_out'?'No response within five minutes.':reason});
  }
}
export function createExpressSnapshot(cart,lines,at,{pickupPin=false}={}) {
 const routing=lines[0].expressPrint?.routing;
 // Older whole-file prints also need the resolved tier checks at acceptance.
 const printSettings=lines.map(line=>({
    ...(line.expressPrint.priceSource ? {priceSource:line.expressPrint.priceSource,rateMinor:line.expressPrint.rateMinor} : {}),
    ...(line.expressPrint.printVersion!==2 && line.expressPrint.marketResolved ? {marketResolved:structuredClone(line.expressPrint.marketResolved)} : {}),
    ...((line.expressPrint.groupMemberId)?{groupMemberId:line.expressPrint.groupMemberId,groupMemberName:line.expressPrint.groupMemberName}:{}),...(line.expressPrint.printVersion===2?structuredClone(line.expressPrint):{}),fileId:line.expressPrint.outputFileId||line.artworkFileId,...(line.expressPrint.outputFileId?{sourceFileId:line.artworkFileId,outputAlreadyApplied:true,productionPrint:{layout:'actual_size_centered',orientation:'auto',colour:'as_prepared',pageRange:null}}:{}),pages:structuredClone(line.documentPages),copies:line.quantity,
    colour:line.expressPrint.colour,paper:line.expressPrint.paper,paperStock:line.expressPrint.paperStock,sides:line.expressPrint.sides,
    ...(line.expressPrint.productType?{productType:line.expressPrint.productType}:{}),
    ...(!routing&&(line.expressPrint.paper==='a3'||line.expressPrint.productType==='plans')?{rateMinor:line.expressPrint.rateMinor}:{}),layout:line.printLayout,note:line.specialInstructions||'',acceptedWarnings:structuredClone(line.expressPrint.acceptedWarnings)}));
 return {version:1,...(lines[0].expressPrint?.paperPreview===true?{paperPreview:true}:{}),originalSupplierId:lines[0].supplierId,location:structuredClone(cart.expressLocation),declines:0,declinedSupplierIds:[],
  ...(lines[0].expressPrint?.deliveryMinimumMinor!=null?{deliveryMinimumMinor:lines[0].expressPrint.deliveryMinimumMinor}:{}),
  ...(routing?{acceptFlow:2,routing:structuredClone(routing),
    product:expressOrderProduct(routing.productType,printSettings,lines.reduce((total,line)=>total+expressLinePrice(line).billableMilliUnits/1000,0))}:{}),
  // Version 2 has no counter code until the client taps "I'm on my way" (src/pickup-pin.js).
  ...(pickupPin?{handoverVersion:PICKUP_PIN_VERSION}:{pickupCode:String(randomInt(1000000)).padStart(6,'0')}),events:[{state:'sending',at,supplierId:lines[0].supplierId}],
  printSettings};
}

export function assertExpressPaymentSubmission(order,at) {
 if(order.expressOrder?.acceptFlow===2)expressFail(409,'express_pay_route_required');
 if(order.expressOrder?.paymentTiming!=='after_acceptance')return;
 if(order.shopAcceptance?.status!=='accepted')expressFail(409,'express_acceptance_required');
 if(order.expressOrder.payBy&&Date.parse(at)>=Date.parse(order.expressOrder.payBy))expressFail(409,'express_payment_expired');
}

/** Submitted evidence reserves the price while Operations confirms it. */
export function expireExpressPayments(store,{at,id}) {
 let changed=false;
 for(const order of store.orders||[]) {
  const e=order.expressOrder;
  if(order.orderType!=='express'||e?.paymentTiming!=='after_acceptance'||!e.payBy
    ||order.state!=='awaiting_initial_payment'||order.payments?.initial?.status!=='not_submitted'
    ||Date.parse(at)<Date.parse(e.payBy))continue;
  order.state='cancelled';order.cancelledAt=at;order.cancelledBy=null;order.cancellationReason='Express payment window expired. Choose a printer again.';
  e.repickRequired=true;
  for(const job of store.orderJobs||[])if(job.orderId===order.id){job.state='cancelled';job.updatedAt=at;}
  order.timeline.push({at,state:'cancelled',by:'system',note:order.cancellationReason});
  expressEvent(store,order,'payment_expired',{at,id});changed=true;
 }
 return changed;
}
const day=at=>new Date(Date.parse(at)+8*3600000).toISOString().slice(0,10);
export function expressGuide(store,user,at) {
 const record=store.users.find(u=>u.id===user.id)?.expressGuide||{},missions=testerProgress(store,user.id).missions;
 return {missions,popupLastShownDate:record.popupLastShownDate||null,guideSeen:record.guideSeen===true,guideCompleted:record.guideCompleted===true,
  showPopup:!missions.added&&record.popupLastShownDate!==day(at)};
}
export function updateExpressGuide(store,user,body,at) {
 if(!['popup_shown','guide_seen','guide_completed','file_added'].includes(body?.action))expressFail(400,'invalid_express_guide_action');
 if(body.action==='file_added') {
   if(!(store.files||[]).some(f=>f.fileId===body.fileId&&f.ownerId===user.id&&f.state==='ready'&&f.purpose==='artwork'))expressFail(404,'file_not_found');
   let tester=(store.foundingTesters||=[]).find(t=>t.clientId===user.id);
   if(!tester){tester={clientId:user.id};store.foundingTesters.push(tester);}tester.addedAt ||= at;
   return expressGuide(store,user,at);
 }
 const record=(store.users.find(u=>u.id===user.id).expressGuide||={});
 if(body.action==='popup_shown')record.popupLastShownDate=day(at);
 else {record.guideSeen=true;if(body.action==='guide_completed')record.guideCompleted=true;}
 return expressGuide(store,user,at);
}

/** Strip fee working/rates recursively on Express client surfaces only. */
export function expressClientProjection(value) {
 if(Array.isArray(value))return value.map(expressClientProjection);
 if(!value||typeof value!=='object')return value;
 const out={};
 for(const [key,item] of Object.entries(value)) {
   if(/(?:Bps|Percent)$/.test(key)||['serviceFeeSchedule','serviceFeeWorking','serviceFeeRateBps','serviceFeeMinor','grossServiceFeeMinor','clientServiceFeeMinor','voucherServiceFeeMinor','componentLines'].includes(key))continue;
   out[key]=expressClientProjection(item);
 }
 return out;
}

function expressReplacementSupports(source,shop,settings,fulfillmentMode,at,trial) {
 if(trial&&!settings.length)return false;
 const store=approvedCatalogView(source);
 const lines=[];
 const candidates=shop.catalogItemIds.map(id=>store.catalogItems.find(row=>row.id===id)).filter(Boolean);
 for(const print of settings) {
  const compatible=candidates.flatMap(item=>{
   const listing=publicCatalogItem(store,item,{express:true,at});
   const file=store.files.find(row=>row.fileId===print.fileId);
   if(!listing || !(item.printLayouts||[]).includes(print.layout) || !listingAcceptsArtwork(listing.acceptedFormats,file?.detectedContentType))return [];
   try {
     if(trial) {
       if(!currentPrintSupported(store,item,print,{at,frozen:true,newRecipient:true,candidates}))return [];
     } else {
       const standard=expressCatalogOptions(store,item,print);
       if(print.paper==='a3'&&standard.rateMinor!==print.rateMinor)return [];
     }
     return [{item,listing}];
   } catch(error) {if(error.status)return [];throw error;}
  }).sort((a,b)=>Number(expressTableListing(store.settings,b.item))-Number(expressTableListing(store.settings,a.item))||a.listing.turnaroundHours-b.listing.turnaroundHours);
  if(!compatible.length)return false;
  lines.push({catalogItemId:compatible[0].item.id,quantity:print.copies||1,expressPrint:print});
 }
 if(lines.length) {
  try { assertExpressNightJob(store,shop.supplierId,lines,fulfillmentMode,at); }
  catch(error) { if(['express_night_capacity','express_shop_unavailable','express_same_day_unavailable'].includes(error.code))return false;throw error; }
 }
 return true;
}

function expressPlanSizeMatches(label, paper) {
 const dimensions = /^(\d+)\s*(?:["”″]|'{1,2}|in(?:ch(?:es)?)?)?\s*(?:x|×|by)\s*(\d+)\s*(?:["”″]|'{1,2}|in(?:ch(?:es)?)?)?$/.exec(label);
 if (!dimensions) return label === paper;
 const [, width, height] = dimensions;
 return paper === `${width}x${height}` || paper === `${height}x${width}`;
}

/** Express offers only its standard print controls, never custom paid add-ons. */
export function expressCatalogOptions(store,item,print,{ownPrice=false,unpriced=false,tiers=null,paperPreview=false,marketProbe=false,marketLookup=false}={}) {
 const previewPlan=paperPreview&&print.productType==='plans';
 // Match exact size, type and ink without turning a legacy file into a prepared PDF.
 if(previewPlan)print={...print,printVersion:2,planType:print.planType||'whiteprint',ink:print.colour};
 assertDocumentRequest(store,item,{expressPrint:print});
 // An Add products table prices only from the boxes the shop filled.
 if(expressTableListing(store.settings,item))return tableExpressOptions(store,item,print,{unpriced,tiers});
 const normalize=value=>String(value||'').trim().toLowerCase().replace(/\s+/g,' ');
 const optionIds=[];let paperStock=null,hasA3=false;
 for(const group of catalogGroupsForItem(store,item.id,{includeInactiveOptions:false})) {
   if(group.kind==='addon') {if(group.required)expressFail(409,'express_listing_configuration_required');continue;}
   const name=normalize(group.name);let chosen;
   if(print.printVersion===2&&print.productType==='plans'&&/type|process/.test(name)) {
     chosen=group.options.find(o=>normalize(o.label).replaceAll(' ','_')===print.planType);
   } else if(/colou?r/.test(name)) {
     chosen=group.options.find(option=>{
       const label=normalize(option.label);
       return print.colour==='blue'?/blue/.test(label):documentColourCode(label)===(print.colour==='bw'?'bw':'colour');
     });
   } else if(/size/.test(name)||group.options.some(o=>o.specBinding?.fieldCode==='size')) {
     const pattern={a4:/\ba4\b/,a3:/\ba3\b/,a2:/\ba2\b|20x30/,a1:/\ba1\b|24x36/,a0:/\ba0\b/,'30x40':/30x40/,short:/short|letter|8[.]5.*11/,long:/long|folio|legal|8[.]5.*13/}[print.paper];
     chosen=group.options.find(o=>{
       const label=normalize(o.specBinding?.value||o.label);
       if(print.printVersion===2&&print.productType==='plans')return expressPlanSizeMatches(label,print.paper);
       return pattern?.test(label);
     });
     if(print.paper==='a3'&&chosen)hasA3=true;
   } else if(/sides/.test(name)) {
     chosen=group.options.find(o=>print.sides==='two'?/back|two|duplex/.test(normalize(o.label)):/one|single/.test(normalize(o.label)));
   } else if(/paper|material|stock/.test(name)) {
     chosen=print.paperStock?group.options.find(o=>normalize(o.label)===normalize(print.paperStock)):group.options[0];
     if(chosen)paperStock=chosen.label;
   } else if(!group.required)continue;
   if(!chosen)expressFail(409,'express_listing_configuration_required');
   optionIds.push(chosen.id);
 }
 // An unpriced legacy listing may have no size group at all. A real
 // size group without A3 was rejected above. Never borrow its A4 base.
 const missingA3Option=print.paper==='a3'&&!hasA3;
 if(missingA3Option&&!marketProbe&&!item.marketSources)expressFail(409,'express_listing_configuration_required');
 const priced=selectedCatalogPrice(store,item,optionIds);
 const prices=expressPricingOf(store.settings,item);
 const tier=tiers?.length ? ['full','light','bw'].find(key=>tiers.includes(key)) : print.colour==='bw'?'bw':'full';
 const ownTier=prices?.[print.paper]?.[tier];
 if(item.marketSources && !ownTier)expressFail(409,'express_listing_configuration_required');
 if(!unpriced && prices?.[print.paper] && tiers?.some(key=>!prices[print.paper][key]))expressFail(409,'express_listing_configuration_required');
 const optionRate=marketLookup && !unpriced ? marketOptionRate(store,item,print,priced) : priced.effectiveUnitPriceMinor;
 const rateMinor=unpriced ? 0 : previewPlan ? paperPlanRate(prices,print)
   : ownTier??(ownPrice||print.paper==='a3'||print.productType==='plans'?optionRate:expressRates(store.settings)[print.colour==='bw'?'bwMinor':'colourMinor']);
 if(!unpriced&&(!Number.isSafeInteger(rateMinor)||rateMinor<=0))expressFail(409,'express_listing_configuration_required');
 return {optionIds,paperStock,rateMinor,...(marketProbe && missingA3Option ? {missingA3Option:true} : {})};
}
