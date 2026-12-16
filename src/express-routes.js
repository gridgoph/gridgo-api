import { routeExpressFileReplacement } from './express-file-replacement.js';
import { replacementWorkHold } from './express-replacement-policy.js';
import { askPriceFields, askPriceStatus, saveAskPrices } from './express-ask-price.js';
import { setShopExtras, applyShopExtras } from './express-chat-extras.js';
import { homeProfile, homePrinterStatus, recordHomeOffer, recordHomeGiveBack } from './home-printers.js';
import { supplierCanWork } from "./supplier-verification.js";
import { notifyAdmins } from './domain-events.js';
import { queueInvalidate, queueOrderInvalidate, riderCanWork } from './notifications.js';
import { clientOnMyWay, riderOnMyWay, resetPickupPin, checkPinAttempt, pickupPinOrder } from './pickup-pin.js';
import { actorUserId, isShopStaff } from './shop-team.js';
import { createInviteCode, publicTesterInvites } from './tester-invites.js';
import { timingSafeEqual } from 'node:crypto';
import { expressFail as fail, publicExpress, declineExpress, expressEvent, startExpressAcceptance } from './express-orders.js';
import { assertRefundWorkAllowed } from './refund-policy.js';
import { paymentSettled } from './operational-model.js';
import { completeHandover } from './hub-handover.js';
import { claimBlocksHandover } from './shop-handover.js';
import { acknowledgeInstructions } from './special-instructions.js';
import { isReviewData } from './review-data.js';
import { routeAcceptFirst, commitExpressAcceptance, acceptFirstPickupPayment, refuseAskPrice } from './express-accept-first.js';
import { recordCounterCash } from './shop-money.js';
import { confirmVoucher } from './vouchers.js';
import {supplierMatchBlockersFor} from './supplier-eligibility.js';
import { assertAskPriceOpen, assertDiscussionOpen, discussionActive, isLowerPrice, lowerPrice, priceDiscussion, publicPriceDiscussion,
  resolvePriceDiscussion, sendPriceOffer, startPriceDiscussion } from './express-price-discussion.js';

export async function routeExpressOrders({req,url,store,user,readBody,id,now,audit,database}) {
 const replacement = await routeExpressFileReplacement({req,url,store,user,readBody,id,now});
 if (replacement) return replacement;
 if(url.pathname==='/me/express-settings' && ['GET','PATCH'].includes(req.method)) {
   if(user?.role!=='supplier' || isShopStaff(user))fail(403,'shop_owner_required');
   const profile=store.supplierProfiles.find(profile=>profile.userId===user.id);
   if(!profile)fail(404,'shop_not_found');
   const response=()=>({expressEnabled:profile.expressEnabled!==false,version:profile.version||1,askPrice:askPriceStatus(store,user.id,now())});
   if(req.method==='GET')return {status:200,body:response()};
   const body=await readBody(req);
   if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['expressEnabled','expectedVersion'].includes(key))
     ||typeof body.expressEnabled!=='boolean'||!Number.isSafeInteger(body.expectedVersion))fail(400,'invalid_express_settings');
   if(body.expectedVersion!==(profile.version||1))fail(409,'shop_profile_stale');
   const before=response();profile.expressEnabled=body.expressEnabled;profile.version=(profile.version||1)+1;profile.updatedAt=now();
   audit(store,{actor:user,action:'shop.express_settings_updated',entityType:'supplier_profile',entityId:user.id,before,after:response()});
   notifyAdmins(store,'ops_express_settings_updated','Shop Express availability changed',null,`${user.id}:${profile.version}`,{createId:id,at:profile.updatedAt});
   queueInvalidate(store,{resource:'catalog',userIds:[user.id]});
   return {status:200,body:response(),mutated:true};
 }

 if(url.pathname==='/me/express-friend-pass' && ['GET','POST'].includes(req.method)) {
   if(!store.userRoleMemberships.some(m=>m.userId===user?.id&&m.role==='client'))fail(403,'forbidden');
   if(req.method==='POST')createInviteCode(store,user.id,{at:now()});
   const invitation=publicTesterInvites(store,user.id);
   const successful=(store.testerInvites||[]).filter(i=>i.inviterId===user.id&&(store.voucherCampaigns||[]).some(c=>c.id===`express_friend_${i.id}`)).length;
   return {status:200,body:{friendPass:{link:invitation.link,signups:invitation.joined,successful}},mutated:req.method==='POST'};
 }
 if(url.pathname==='/ops/express/price-changes' && req.method==='GET') {
   if(!['ops_admin','super_admin'].includes(user?.role)||!store.userRoleMemberships.some(m=>m.userId===user.id&&m.role===user.role))fail(403,'forbidden');
   const limit = Number(url.searchParams.get('limit') ?? '50'), offset = Number(url.searchParams.get('offset') ?? '0');
   if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) fail(400, 'invalid_express_price_page');
   const shops = new Map(store.supplierProfiles.map(profile => [profile.userId, profile.shopName]));
   const lowered = order => (order.removedAt ? [] : order.expressOrder?.priceChanges || []).filter(change => change.direction === 'lowered')
     .map(change => ({ at: change.at, orderId: order.id, orderNumber: order.orderNumber ?? order.id, supplierId: order.supplierId,
       shopName: shops.get(order.supplierId) ?? 'Print shop', source: 'shop_lowered', product: priceDiscussion(order)?.product ?? order.expressOrder.product ?? null,
       listedPrintingMinor: change.oldPrintingMinor, newPrintingMinor: change.newPrintingMinor, reason: change.reason, note: change.note,
       result: 'lowered', chat: { path: `/orders/${encodeURIComponent(order.id)}/client-shop-chat`, messageId: change.id } }));
   const changes = store.orders.flatMap(order => {
     const discussion = priceDiscussion(order);
     if (!discussion || order.removedAt
       || (!['agreed', 'disagreed', 'timed_out'].includes(discussion.status)
         && !(discussion.source === 'ask_price' && ['declined', 'pending_review'].includes(discussion.status)))) return [];
     const { offer } = discussion;
     return [{ at: discussion.resolvedAt, orderId: order.id, orderNumber: order.orderNumber ?? order.id,
       supplierId: discussion.supplierId, shopName: shops.get(discussion.supplierId) ?? 'Print shop',
       source: offer?.source ?? discussion.source ?? 'discussion', product: discussion.product, listedPrintingMinor: discussion.source === 'ask_price' ? null : discussion.listedPrintingMinor,
       newPrintingMinor: offer?.newPrice.printingMinor ?? null, reason: offer?.reason ?? null, note: offer?.note ?? null,
       result: discussion.status, chat: { path: `/orders/${encodeURIComponent(order.id)}/client-shop-chat`,
         messageId: offer?.id ?? discussion.messageId ?? null } }];
   }).concat(store.orders.flatMap(lowered)).sort((a,b) => b.at.localeCompare(a.at) || b.orderId.localeCompare(a.orderId));
   return { status: 200, body: { priceChanges: changes.slice(offset, offset + limit),
     nextOffset: changes.length > offset + limit ? offset + limit : null } };
 }
 const askAction = /^\/orders\/([^/]+)\/express\/ask-price(?:\/(not-now))?$/.exec(url.pathname);
 if (askAction && ['GET', 'POST'].includes(req.method)) {
   if (!user) fail(401, 'unauthorized');
   if (user.role !== 'supplier' || isShopStaff(user)) fail(403, 'shop_owner_required');
   const order = store.orders.find(row => row.id === decodeURIComponent(askAction[1]));
   if (!order?.expressOrder?.askPrice) fail(404, 'order_not_found');
   if (order.supplierId !== user.id) fail(403, 'forbidden');
   if (!supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
   const ctx = { at: now(), id, actor: user };
   assertRefundWorkAllowed(store, order);
   assertAskPriceOpen(order, ctx.at);
   if (req.method === 'GET' && !askAction[2]) return { status: 200, body: { orderId: order.id,
     acceptBy: order.shopAcceptance.deadlineAt, product: order.expressOrder.product,
     priceGroups: askPriceFields(store, order), printSettings: publicExpress(order, user).printSettings } };
   if (req.method !== 'POST') fail(405, 'method_not_allowed');
   const body = await readBody(req);
   if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_request');
   let saved;
   if (askAction[2]) {
     if (Object.keys(body).length) fail(400, 'invalid_request');
     refuseAskPrice(store, order, 'declined', ctx);
   } else {
     if (Object.keys(body).some(key => !['pricesMinor', 'specialInstructionsRead'].includes(key))) fail(400, 'invalid_express_ask_prices');
     if (order.fileCheck?.status !== 'passed') fail(409, 'artwork_file_check_required');
     acknowledgeInstructions(store, order, user, body, ctx.at, audit);
     const { printingMinor, ...result } = saveAskPrices(store, order, user, body.pricesMinor, ctx);
     saved = result;
     if (saved.listingStatus === 'live') {
       await sendPriceOffer(database, store, order, user, { printingMinor }, ctx, 'ask_price');
     } else if (saved.listingStatus === 'pending_review') {
       refuseAskPrice(store, order, 'pending_review', ctx);
     } else refuseAskPrice(store, order, 'declined', { ...ctx, pricesUnpublished: true });
   }
   return { status: 200, mutated: true, body: { orderId: order.id, state: order.state, expressOrder: publicExpress(order, user), ...saved } };
 }
 const priceAction = /^\/orders\/([^/]+)\/express\/(price-discussion|price-offer)$/.exec(url.pathname);
 if (priceAction && (req.method === 'POST' || (req.method === 'GET' && priceAction[2] === 'price-discussion'))) {
   const order = store.orders.find(row => row.id === decodeURIComponent(priceAction[1]) && row.orderType === 'express');
   if (!order) fail(404, 'order_not_found');
   const shop = user?.role === 'supplier' && order.supplierId === user.id;
   const client = user?.role === 'client' && order.clientId === user.id;
   if (!shop && !(req.method === 'GET' && client)) fail(403, 'forbidden');
   if (shop && !supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
   const response = mutated => ({ status: 200, body: { orderId: order.id, state: order.state,
     ...(mutated ? { expressOrder: publicExpress(order, user) } : { priceDiscussion: publicPriceDiscussion(order, { workOnly: isShopStaff(user) }) }) }, mutated });
   if (req.method === 'GET') return response(false);
   const body = await readBody(req);
   if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_request');
   assertRefundWorkAllowed(store, order);
   const ctx = { at: now(), id };
   if (priceAction[2] === 'price-discussion') {
     if (Object.keys(body).length) fail(400, 'invalid_request');
     await startPriceDiscussion(database, store, order, user, ctx);
   } else {
     if (Object.keys(body).some(key => !['printingMinor', 'reason', 'note', 'specialInstructionsRead'].includes(key))) fail(400, 'invalid_express_price_offer');
     if (order.fileCheck?.status !== 'passed') fail(409, 'artwork_file_check_required');
     if (isLowerPrice(store, order, body)) {
       // A lower price in a discussion is the shop's acceptance, so it passes the accept gates.
       await lowerPrice(database, store, order, user, body, ctx, { beforeAccept: () => {
         if (supplierMatchBlockersFor(store, ctx.at)(user.id, store.supplierProfiles.find(p => p.userId === user.id))
           .some(code => ['shop_payment_overdue', 'shop_missed_jobs'].includes(code))) fail(409, 'shop_new_jobs_paused');
         const home = homeProfile(store, user.id);
         const homeReason = home && homePrinterStatus(store, home, ctx.at).reason;
         if (homeReason) fail(409, homeReason);
         acknowledgeInstructions(store, order, user, body, ctx.at, audit);
       }, accept: () => commitExpressAcceptance(store, order, { ...ctx, actorId: actorUserId(user) }) });
     } else {
       assertDiscussionOpen(order, ctx.at);
       acknowledgeInstructions(store, order, user, body, ctx.at, audit);
       await sendPriceOffer(database, store, order, user, body, ctx);
     }
   }
   return response(true);
 }
 if(url.pathname==='/ops/express/daily' && req.method==='GET') {
   if(!['ops_admin','super_admin'].includes(user?.role)||!store.userRoleMemberships.some(m=>m.userId===user.id&&m.role===user.role))fail(403,'forbidden');
   const date=url.searchParams.get('date')||new Date(Date.parse(now())+8*3600000).toISOString().slice(0,10);
   if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(`${date}T00:00:00Z`)))fail(400,'invalid_date');
   const orders=store.orders.filter(o=>o.orderType==='express'&&!isReviewData(o)&&new Date(Date.parse(o.createdAt)+8*3600000).toISOString().slice(0,10)===date);
   const totalMinor=orders.reduce((n,o)=>n+BigInt(o.totalMinor),0n);if(totalMinor>BigInt(Number.MAX_SAFE_INTEGER))fail(409,'report_amount_overflow');
   return {status:200,body:{date,orderCount:orders.length,cancelledCount:orders.filter(o=>o.state==='cancelled').length,totalMinor:Number(totalMinor),
    lowRatings:(store.shopReviews||[]).filter(r=>r.qualityStars<=2&&orders.some(o=>o.id===r.orderId)).map(r=>({orderId:r.orderId,supplierId:r.supplierId,qualityStars:r.qualityStars,at:r.createdAt}))}};
 }
 const extrasMatch=/^\/orders\/([^/]+)\/express\/extras$/.exec(url.pathname);
 if(extrasMatch && req.method==='PATCH') {
   const order=store.orders.find(o=>o.id===extrasMatch[1]);
   if(!order)fail(404,'order_not_found');
   if(user?.role!=='supplier'||order.supplierId!==user.id)fail(403,'forbidden');
   if(!supplierCanWork(store,user.id))fail(403,'supplier_not_approved');
   const extras=await setShopExtras(database,store,user,order,await readBody(req),{at:now(),id});
   return {status:200,body:{orderId:order.id,shopExtras:extras},mutated:true};
 }
 const party=/^\/orders\/([^/]+)\/express\/(on-my-way|pickup-pin\/reset)$/.exec(url.pathname);
 if(party&&req.method==='POST') {
   const order=store.orders.find(o=>o.id===party[1]&&o.orderType==='express');
   if(!order)fail(404,'order_not_found');
   const at=now(),body=await readBody(req);
   if(party[2]==='pickup-pin/reset') {
     if(!['ops_admin','super_admin'].includes(user?.role)||!store.userRoleMemberships.some(m=>m.userId===user.id&&m.role===user.role))fail(403,'forbidden');
     resetPickupPin(store,order,body,{at,id,audit,user});
   } else if(user?.role==='client') {
     if(order.clientId!==user.id)fail(403,'forbidden');
     clientOnMyWay(store,order,body,{at,id,audit,user});
   } else if(user?.role==='rider') {
     if(!riderCanWork(store,user.id))fail(403,'forbidden');
     riderOnMyWay(store,order,user,{at,id,audit});
   } else fail(403,'forbidden');
   return {status:200,body:{orderId:order.id,state:order.state,expressOrder:publicExpress(order,user)},mutated:true};
 }
 const clientAction=await routeAcceptFirst({req,url,store,user,readBody,id,now});
 if(clientAction)return clientAction;
 const match=/^\/orders\/([^/]+)\/express\/(accept|decline|pickup|give-back)$/.exec(url.pathname);
 if(!match||req.method!=='POST')return null;
 if(user?.role!=='supplier')fail(403,'forbidden');
 const order=store.orders.find(o=>o.id===match[1]&&o.orderType==='express');
 if(!order)fail(404,'order_not_found');
 if(order.supplierId!==user.id)fail(403,'forbidden');
 // A shop may finish an already accepted order while temporarily closed, but
 // active supplier standing remains mandatory.
 if(!supplierCanWork(store,user.id))fail(403,'supplier_not_approved');
 const at=now(),body=await readBody(req),action=match[2];
 if(!body||typeof body!=='object'||Array.isArray(body))fail(400,'invalid_request');
 assertRefundWorkAllowed(store,order);
 const response=()=>({status:200,body:{orderId:order.id,state:order.state,expressOrder:publicExpress(order,user)},mutated:true});
 if (replacementWorkHold(order)) fail(409, 'express_file_replacement_pending');
 if(action==='give-back') {
   const profile=homeProfile(store,user.id);if(!profile)fail(409,'home_printer_required');
   if(claimBlocksHandover(store,order))fail(409,'payout_held');
   if(order.shopAcceptance?.status!=='accepted'||!['payment_authorized','production','supplier_self_qc'].includes(order.state))fail(409,'home_give_back_unavailable');
   if(typeof body.reason!=='string'||!body.reason.trim()||body.reason.length>2000)fail(400,'shop_cancel_reason_required');
   if((order.payoutMilestones||[]).some(p=>p.status==='released')||(store.refundSupplierPayouts||[]).some(p=>p.orderId===order.id&&p.status==='released'))fail(409,'express_reassignment_payout_released');
   recordHomeGiveBack(store,profile,order,at);
   order.state='supplier_assigned';order.shopAcceptance.status='pending';
   declineExpress(store,order,{at,id,kind:'given_back',actorId:actorUserId(user),reason:body.reason.trim()});
   for(const job of store.orderJobs||[])if(job.orderId===order.id&&order.state!=='cancelled')job.state='approved_for_production';
   return response();
 }
 if(action==='pickup') {
   const e=order.expressOrder;
   if(order.fulfillmentMode==='delivery'&&e.riderPin) {
     // Delivery: the shop checks the rider's PIN. It moves nothing; the rider's
     // own pickup checks still hand the package over.
     if(e.riderPin.riderId!==order.riderId||order.state!=='rider_assigned')fail(409,'express_rider_pin_unavailable');
     if(e.riderPin.verifiedAt)return response();
     const refused=checkPinAttempt(store,order,e.riderPin,body.code,{at,id,kind:'rider'});
     if(refused)return refused;
     e.riderPin.verifiedAt=at;e.riderPin.verifiedBy=actorUserId(user);order.updatedAt=at;
     audit(store,{actor:user,action:'express.rider_pin_verified',entityType:'order',entityId:order.id,orderId:order.id});
     queueOrderInvalidate(store,order,['orders','jobs','dispatch']);
     return response();
   }
   if(order.fulfillmentMode!=='pickup')fail(409,'express_pickup_required');
   if(e.pickedUpAt)return response();
   if(order.state!=='ready_for_dispatch')fail(409,'express_not_ready');
   // Accept-first: cash is confirmed by this PIN entry; a released QR receipt may still be in review.
   // The cash confirmation is checked before the PIN, so a cash mistake is never a PIN guess.
   const release=acceptFirstPickupPayment(order,body);
   if(!release&&(!paymentSettled(order.payments?.initial)||!paymentSettled(order.payments?.final_online)))fail(409,'payment_required');
   if(claimBlocksHandover(store,order))fail(409,'payout_held');
   if(pickupPinOrder(order)) {
     // Version 2: the PIN exists only after "I'm on my way"; wrong tries wait, then lock.
     if(!e.pickupPin)fail(409,'express_pickup_pin_not_issued');
     const refused=checkPinAttempt(store,order,e.pickupPin,body.code,{at,id,kind:'client'});
     if(refused)return refused;
   } else {
     if(Date.parse(e.retryAfter||'')>Date.parse(at))return {status:429,body:{error:'express_pickup_attempts_exceeded',retryAfter:e.retryAfter},mutated:false};
     if(e.retryAfter){delete e.retryAfter;e.failedAttempts=0;}
     const code=typeof body.code==='string'?body.code:'';
     if(!/^\d{6}$/.test(code)||!timingSafeEqual(Buffer.from(code),Buffer.from(e.pickupCode))) {
       e.failedAttempts=(e.failedAttempts||0)+1;
       if(e.failedAttempts>=5)e.retryAfter=new Date(Date.parse(at)+15*60000).toISOString();
       return {status:409,body:{error:'express_pickup_code_mismatch'},mutated:true};
     }
   }
   e.pickedUpAt=at;
   if(release==='cash') {
     Object.assign(order.payments.initial,{status:'confirmed',confirmedAt:at,confirmedBy:actorUserId(user),confirmationSource:'counter_cash',amountReceivedMinor:order.payments.initial.amountMinor});
     order.paymentStatus='paid';
     confirmVoucher(store,[order],{id,at,actorId:actorUserId(user)});
     recordCounterCash(store,order,{amountMinor:order.totalMinor,reason:'Cash collected at Express pickup.'},{at,id,actor:user});
   }
   const pin=pickupPinOrder(order);
   if(pin)e.pickupHandover={at,method:'pickup_pin',byUserId:actorUserId(user),cashReceived:release==='cash'};
   completeHandover(store,order,{actor:{...user,id:actorUserId(user)},at,id,note:pin?'Client collected Express order with the pickup PIN.':'Client collected Express order using the counter code.'});
   for(const job of store.orderJobs||[])if(job.orderId===order.id){job.state='delivered';job.updatedAt=at;}
   expressEvent(store,order,'picked_up',{at,id,actorId:actorUserId(user)});
   return response();
 }
 if(action==='accept'&&order.shopAcceptance?.status==='accepted')return response();
 if(action==='accept'&&supplierMatchBlockersFor(store,at)(user.id,store.supplierProfiles.find(p=>p.userId===user.id))
   .some(code=>['shop_payment_overdue','shop_missed_jobs'].includes(code)))fail(409,'shop_new_jobs_paused');
 if(order.state!=='supplier_assigned')fail(409,'express_acceptance_not_pending');
 if(!order.shopAcceptance)startExpressAcceptance(order,at,store.settings);
 if (order.expressOrder.askPrice) {
   if (action === 'accept') fail(409, 'express_ask_price_required');
   if (priceDiscussion(order)?.status === 'awaiting_prices') {
     const status = Date.parse(at) >= Date.parse(order.shopAcceptance.deadlineAt) ? 'timed_out' : 'declined';
     refuseAskPrice(store, order, status, { at, id, actor: user });
     return response();
   }
   if (discussionActive(order)) fail(409, 'express_price_discussion_active');
 }
 if (discussionActive(order)) {
   assertDiscussionOpen(order, at);
   if (action === 'accept') fail(409, 'express_price_discussion_active');
   if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 2000) fail(400, 'shop_cancel_reason_required');
   resolvePriceDiscussion(store, order, 'declined', { at, id, actor: user });
   order.shopAcceptance.status = 'pending';
   declineExpress(store, order, { at, id, kind: 'declined', actorId: actorUserId(user), reason: body.reason.trim() });
   return response();
 }
 if (order.shopAcceptance.status !== 'pending') fail(409, 'express_acceptance_not_pending');
 if(Date.parse(at)>=Date.parse(order.shopAcceptance.deadlineAt)) {
   declineExpress(store,order,{at,id,kind:'timed_out',actorId:actorUserId(user)});
   return {status:409,body:{error:'shop_acceptance_expired'},mutated:true};
 }
 if(action==='decline') {
   if(typeof body.reason!=='string'||!body.reason.trim()||body.reason.length>2000)fail(400,'shop_cancel_reason_required');
   declineExpress(store,order,{at,id,kind:'declined',actorId:actorUserId(user),reason:body.reason.trim()});return response();
 }
 if(order.fileCheck?.status!=='passed')fail(409,'artwork_file_check_required');
 const payAfterAcceptance=order.expressOrder?.paymentTiming==='after_acceptance';
 if(!order.cash&&!payAfterAcceptance&&!paymentSettled(order.payments?.initial))fail(409,'payment_required');
 acknowledgeInstructions(store,order,user,body,at,(_store,event)=>store.auditLog.push({id:id('aud'),at,actorId:actorUserId(user),actorRole:'supplier',...event,actor:undefined}));
 const home=homeProfile(store,user.id);
 if(home) {const status=homePrinterStatus(store,home,at);if(status.reason)fail(409,status.reason);recordHomeOffer(store,user.id,'accepted',at);}
 applyShopExtras(store,order,at);
 commitExpressAcceptance(store, order, { at, id, actorId: actorUserId(user) });
 return response();
}
