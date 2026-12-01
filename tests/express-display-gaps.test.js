import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, caller, addShop } from './fixtures/scheduling.js';
import { expressAnswerTime } from '../src/express-checkout-rules.js';
import { validateOperationalSettings, publicOrderFor } from '../src/operational-model.js';
import { publicExpress } from '../src/express-orders.js';
import { routeExpressOrders } from '../src/express-routes.js';
import { homePrinterResponse, snapshotHomePrinter } from '../src/home-printers.js';
import { orderTracker } from '../src/order-tracker.js';

const AT='2026-09-23T01:00:00.000Z';
const later=seconds=>new Date(Date.parse(AT)+seconds*1000).toISOString();
const location={lat:7.064,lng:125.6085};
const files=[{fileId:'file_art',copies:1,colour:'bw',paper:'a4',sides:'one',layout:'fit_to_paper',acceptedWarnings:[]}];
function setup(pages=50) {
  const {store,client}=fixture({express:true});
  client.accountType='individual';
  for(const item of store.catalogItems)Object.assign(item,{express:true,pricingUnit:'per_page',subcategoryCode:'document_printing',printLayouts:['fit_to_paper'],basePriceMinor:100});
  for(const service of store.supplierServices)Object.assign(service,{categoryCode:'document_publication',turnaroundHours:1,standardTurnaroundHours:1});
  store.files.find(f=>f.fileId==='file_art').detected={pageCount:pages};
  return {store,client,call:caller(store,client,AT)};
}
const request=(fulfillmentMode='delivery')=>({acceptFirst:true,location,fulfillmentMode,files,supplierId:'shop_a',...(fulfillmentMode==='delivery'?{dropoff:{...location,label:'Destination'}}:{})});

test('owning client Express orders identify only a shop, including on a different phone after pickup',()=>{
 const {store,client}=setup();
 const profile=store.supplierProfiles[0],supplier=store.users.find(u=>u.id===profile.userId);
 const order={id:'identity-order',clientId:client.id,supplierId:profile.userId,state:'issue_window_open',orderType:'express',
  supplierSubtotalMinor:100,serviceFeeMinor:500,payments:{},timeline:[],expressOrder:{version:1,events:[],printSettings:[],pickedUpAt:AT}};
 store.orders.push(order);
 const logo={fileId:'logo',ownerId:supplier.id,purpose:'supplier_shop_image',state:'ready',objectKey:'private/logo.png'};
 store.files.push(logo);store.supplierShopMedia=[{supplierId:supplier.id,slot:'logo',fileId:logo.fileId}];
 assert.equal(publicOrderFor(order,client,store).shopName,profile.shopName);
 assert.deepEqual(publicOrderFor(order,client,store).logo,{fileId:'logo',url:'/catalog/media/logo'});
 for(const user of [{id:'other',role:'client'},supplier,{id:'ops',role:'ops_admin'}]) {
  assert.equal(publicOrderFor(order,user,store).shopName,undefined);
  assert.equal(publicOrderFor(order,user,store).logo,undefined);
 }
 logo.deleteRequestedAt=AT;assert.equal(publicOrderFor(order,client,store).logo,null);delete logo.deleteRequestedAt;
 profile.shopName='';assert.equal(publicOrderFor(order,client,store).shopName,null,'never fall back to a personal name');
 profile.homePrinter={barangay:'Area'};order.shopName='stale private name';order.logo={fileId:'stale'};
 for(const state of ['supplier_assigned','production','issue_window_open','cancelled']) {
  order.state=state;
  assert.equal(publicOrderFor(order,client,store).shopName,undefined);
  assert.equal(publicOrderFor(order,client,store).logo,undefined);
 }
 delete profile.homePrinter;order.homePrinter={supplierId:profile.userId,barangay:'Area'};
 assert.equal(publicOrderFor(order,client,store).shopName,undefined,'a historical home snapshot stays private after profile changes');
});

test('delivery minimum is exposed on both list routes; printing alone meets the inclusive boundary',async()=>{
  for(const pages of [49,50,51]) {
    const {store,call}=setup(pages);
    const listed=await call('POST','/express/shops',{...request(),sort:'all_davao'});
    assert.equal(listed.body.expressDeliveryMinimumMinor,5000);
    const card=listed.body.shops.find(s=>s.supplierId==='shop_a');
    assert.equal(card.quote.printingMinor,pages*100);
    assert.equal(card.deliveryMinimumMet,pages>=50);
    assert.equal(card.selectable,pages>=50);
    if(pages<50) {
      assert.ok(card.quote.totalMinor>5000,'service fee and delivery cannot meet the printing minimum');
      assert.equal(card.unavailabilityReason,'express_delivery_minimum_not_met');
      await assert.rejects(call('POST','/express/drafts',request()),e=>e.code==='express_delivery_minimum_not_met');
      assert.equal(store.carts.length,0);assert.equal(store.cartLines.length,0);
    } else assert.equal((await call('POST','/express/drafts',request())).status,201);
    const get=await call('GET',`/express/shops?lat=${location.lat}&lng=${location.lng}`);
    assert.equal(get.body.expressDeliveryMinimumMinor,5000);
    const query=new URLSearchParams({lat:String(location.lat),lng:String(location.lng),fulfillmentMode:'delivery',acceptFirst:'true',files:JSON.stringify(files)});
    assert.equal((await call('GET',`/express/shops?${query}`)).body.shops.find(s=>s.supplierId==='shop_a').deliveryMinimumMet,pages>=50);
  }
});

test('pickup has no minimum, including legacy checkout; clients cannot override the delivery setting',async()=>{
  const {call}=setup(1);
  for(const acceptFirst of [true,false]) {
    assert.equal((await call('POST','/express/drafts',{...request('pickup'),acceptFirst})).status,201);
    await assert.rejects(call('POST','/express/drafts',{...request(),acceptFirst,expressDeliveryMinimumMinor:0}),e=>e.code==='express_delivery_minimum_not_met');
  }
  await assert.rejects(call('POST','/express/drafts',{...request(),supplierId:undefined,selection:'just_print_it',fareLimit:'any'}),e=>e.code==='express_delivery_minimum_not_met');
});

test('a draft locks the minimum across setting changes and checkout revalidates its principal',async()=>{
  const {store,call}=setup();
  const draft=await call('POST','/express/drafts',request());
  store.settings.expressDeliveryMinimumMinor=10000;
  const checkout={looksRight:true,expressConfirmation:draft.body.confirmation};
  const line=store.cartLines[0];line.expressPrint.rateMinor=99;
  await assert.rejects(call('POST',`/me/carts/${draft.body.cartId}/checkout`,checkout),e=>e.code==='express_delivery_minimum_not_met');
  line.expressPrint.rateMinor=100;
  const placed=await call('POST',`/me/carts/${draft.body.cartId}/checkout`,checkout);
  const order=store.orders.find(o=>o.id===placed.body.order.id);
  assert.equal(order.expressOrder.deliveryMinimumMinor,5000);
  let sequence=0;
  await routeExpressOrders({req:{method:'POST'},url:new URL(`http://test/orders/${order.id}/express/decline`),store,user:{id:'shop_a',role:'supplier'},
    readBody:async()=>({reason:'Unavailable'}),id:p=>`${p}_next_${++sequence}`,now:()=>later(10)});
  assert.equal(order.expressOrder.reroute.status,'moved');
  assert.equal(store.orders.find(o=>o.id===order.expressOrder.reroute.nextOrderId).expressOrder.deliveryMinimumMinor,5000);
});

function offer(status,seconds,patch={}) {
  return {id:`history_${status}_${seconds}`,orderType:'express',state:'supplier_assigned',expressOrder:{acceptFlow:2,events:status==='declined'?[{state:status,supplierId:'shop_a',at:later(seconds)}]:[]},
    shopAcceptance:{supplierId:'shop_a',status,assignedAt:AT,deadlineAt:later(60),...(status==='accepted'?{acceptedAt:later(seconds)}:{})},...patch};
}
test('answer times use actual accept-first answers over 30 days, with null for no evidence',async()=>{
  const {store,call,client}=setup();
  store.orders.push(offer('accepted',10),offer('declined',30),offer('timed_out',60),offer('pending',0),
    offer('accepted',50,{reviewData:true}),offer('accepted',50,{removedAt:AT}),
    offer('accepted',50,{orderType:'regular'}),offer('accepted',50,{shopAcceptance:{supplierId:'shop_a',status:'accepted',assignedAt:'2026-07-01T00:00:00Z',acceptedAt:'2026-07-01T00:00:50Z'}}));
  assert.deepEqual(expressAnswerTime(store,'shop_a',later(70)),{averageAnswerSeconds:20,answerTimeSampleCount:2,answerTimeWindowDays:30});
  assert.equal(expressAnswerTime(store,'shop_b',later(70)).averageAnswerSeconds,null);
  const missing=offer('accepted',0);delete missing.shopAcceptance.acceptedAt;store.orders.push(missing);
  const list=await caller(store,client,later(70))('GET',`/express/shops?lat=${location.lat}&lng=${location.lng}`);
  assert.equal(list.body.shops.find(s=>s.supplierId==='shop_a').averageAnswerSeconds,20);
  const draft=await caller(store,client,later(70))('POST','/express/drafts',request('pickup'));
  const placed=await caller(store,client,later(70))('POST',`/me/carts/${draft.body.cartId}/checkout`,{looksRight:true,expressConfirmation:draft.body.confirmation});
  const order=store.orders.find(o=>o.id===placed.body.order.id);
  assert.equal(publicExpress(order,client).averageAnswerSeconds,20);
  assert.equal(publicExpress(order,client).answerTimeSampleCount,2);
});

test('Away counts include eligible printers outside Nearby and exclude closed printers',async()=>{
  const {store,call}=setup();
  addShop(store,'far_shop',{lat:7.15,lng:125.6085});
  Object.assign(store.catalogItems.at(-1),{express:true,pricingUnit:'per_page',subcategoryCode:'document_printing',printLayouts:['fit_to_paper'],basePriceMinor:100});
  Object.assign(store.supplierServices.at(-1),{categoryCode:'document_publication',turnaroundHours:1,standardTurnaroundHours:1});
  const path=`/express/shops?lat=${location.lat}&lng=${location.lng}`;
  const get=await call('GET',path);
  assert.equal(get.body.awayShopCount,get.body.shops.filter(s=>s.selectable&&['B','C'].includes(s.zone.code)).length);
  const post=await call('POST','/express/shops',{...request('pickup'),sort:'all_davao'});
  assert.ok(post.body.awayShopCount>=1);
  assert.equal(post.body.awayShopCount,post.body.shops.filter(s=>s.selectable&&['B','C'].includes(s.zone.code)).length);
  store.supplierProfiles.find(p=>p.userId==='far_shop').isClosed=true;
  assert.equal((await call('POST','/express/shops',{...request('pickup'),sort:'all_davao'})).body.awayShopCount,post.body.awayShopCount-1);
});

test('a shop reroute candidate retains its identity and exact distance when leaving a home',()=>{
  const {store,client}=setup();
  const profile=store.supplierProfiles[0];profile.homePrinter={barangay:'Private area',street:'Private street'};
  const order={id:'home_order',supplierId:profile.userId,clientId:client.id,pickup:profile.shop};
  store.orders.push(order);snapshotHomePrinter(store,order);
  const candidate={supplierId:'shop_b',name:'Public shop',shopName:'Public shop',distanceMeters:1234,distanceKm:1.234,location:store.supplierProfiles[1].shop};
  const payload={order:{id:order.id,supplierId:profile.userId,expressOrder:{reroute:{candidate}},quote:{supplierId:'shop_b',supplierName:'Public shop',distanceMeters:1234}}};
  const projected=homePrinterResponse(store,payload,client);
  assert.deepEqual(projected.order.expressOrder.reroute.candidate,candidate);
  assert.equal(projected.order.quote.supplierName,'Public shop');assert.equal(projected.order.quote.distanceMeters,1234);
  const home=homePrinterResponse(store,{order:{id:order.id,expressOrder:{reroute:{candidate:{supplierId:profile.userId,name:profile.shopName,distanceMeters:1234}}}}},client).order.expressOrder.reroute.candidate;
  assert.equal(home.name,'Private area');assert.equal(home.distanceMeters,1500);
  const notification=homePrinterResponse(store,{orderId:order.id,userId:client.id,body:profile.shopName},client);
  assert.equal(notification.body,'Private area','a recipient identity does not remove home text masking');
});

test('only the accepted home client sees the snapshotted first name, until pickup or cancellation',()=>{
  const {store,client}=setup();
  const profile=store.supplierProfiles[0];profile.homePrinter={barangay:'Private area',street:'Private street'};
  store.users.find(u=>u.id===profile.userId).name='First Family';
  const order={id:'home_order',orderType:'express',supplierId:profile.userId,clientId:client.id,state:'supplier_assigned',pickup:profile.shop,fulfillmentMode:'delivery',
    shopAcceptance:{supplierId:profile.userId,status:'pending'},expressOrder:{acceptFlow:2,events:[],printSettings:[]},payments:{}};
  store.orders.push(order);snapshotHomePrinter(store,order);
  assert.equal(publicExpress(order,client).homePrinterFirstName,undefined);
  Object.assign(order.shopAcceptance,{status:'accepted',acceptedAt:AT});order.state='production';
  const response=()=>homePrinterResponse(store,{order:{id:order.id,supplierId:profile.userId,expressOrder:publicExpress(order,client)}},client).order.expressOrder;
  assert.equal(response().homePrinterFirstName,'First');
  store.users.find(u=>u.id===profile.userId).name='Changed Family';assert.equal(response().homePrinterFirstName,'First');
  for(const user of [{id:'other',role:'client'},{id:profile.userId,role:'supplier'},{id:'ops',role:'ops_admin'}]) {
    assert.equal(publicExpress(order,user)?.homePrinterFirstName,undefined);
  }
  order.state='cancelled';assert.equal(response().homePrinterFirstName,undefined);
  order.state='issue_window_open';order.expressOrder.pickedUpAt=AT;assert.equal(response().homePrinterFirstName,undefined);
  assert.equal(JSON.stringify(publicOrderFor(order,client,store)).includes('First Family'),false);
});

test('ready tracker names the actual ready actor for all products and stays null without evidence',()=>{
  const {store,client}=setup();store.users.push({id:'worker',name:'First Family'});
  const order={id:'tracked',supplierId:'shop_a',clientId:client.id,state:'ready_for_dispatch',fulfillmentMode:'pickup',timeline:[{state:'ready_for_dispatch',at:AT,by:'worker'}]};
  for(const orderType of ['express','regular']) {
    order.orderType=orderType;assert.equal(orderTracker(store,order,client,AT).steps[3].byFirstName,'First');
  }
  order.timeline=[];order.readyAt=AT;assert.equal(orderTracker(store,order,client,AT).steps[3].byFirstName,null);
  order.state='production';assert.equal(orderTracker(store,order,client,AT).steps[3].byFirstName,null);
});

test('display settings validate money and bounded plain display text',()=>{
  for(const value of [-1,1.5,Number.MAX_SAFE_INTEGER+1,'5000',null])assert.throws(()=>validateOperationalSettings({...setup().store.settings,expressDeliveryMinimumMinor:value}),e=>e.code==='invalid_express_delivery_minimum');
  for(const value of ['', ' ', ' padded ', 'x'.repeat(81), 'two\nlines',null,42])assert.throws(()=>validateOperationalSettings({...setup().store.settings,paymentGatewayDisplayName:value}),e=>e.code==='invalid_payment_gateway_display_name');
  validateOperationalSettings({...setup().store.settings,expressDeliveryMinimumMinor:0,paymentGatewayDisplayName:'Payment gateway'});
});
