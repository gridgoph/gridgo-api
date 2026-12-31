import assert from 'node:assert/strict';
import test from 'node:test';
import {createDatabase} from '../src/database.js';
import {setDesignTester} from '../src/design-preview-cli.js';
import {loadStore, saveStore} from '../src/postgres-store.js';
import {resetDatabase} from './fixtures/reset-database.js';
import {routePreviewProducts} from '../src/preview-products.js';
import {PICKUP_CHECK_CODES} from '../src/operational-model.js';
import {fixture, AT, id, audit} from './fixtures/reschedule.js';
import {apiForTest} from './fixtures/reschedule-http.js';
import {alwaysOpenOperatingHours} from './helpers/operating-hours.mjs';
import {defaultShopSchedule} from '../src/availability.js';
import {defaultTaxonomy} from '../src/taxonomy.js';
import {defaultAcceptedFileFormats} from '../src/reference-data.js';

const board = '/me/preview-products';
const desk = '/ops/preview-products';
const products = '/preview/products';
const delivery = {fulfillmentMode: 'delivery', dropoff: {lat: 7.07, lng: 125.61, label: 'Gate'}};
const selection = {quantity: 3, optionIds: ['blue'], ...delivery};
const productionTime = {mode: 'same_day', hours: 2};
const draft = {
  name: 'Cut vinyl', description: 'Printed and trimmed', custom: true, categoryCode: 'marketing_collateral',
  pricing: {mode: 'each', tiers: [{minQty: 1, priceMinor: 400}, {minQty: 3, priceMinor: 300}]},
  groups: [{kind: 'spec', name: 'Colour', options: [{id: 'blue', name: 'Blue', extraMinor: 25}]}],
  photoFileIds: ['sample'], formatCodes: ['pdf'], productionTime, prep: 'Include bleed',
};
const decision = {status: 'approved', photosUnbranded: true, subcategoryCode: 'flyers'};
const version = row => ({expectedVersion: row.version});
const check = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};
const roster = (db, actor, mode) => setDesignTester([actor, mode, '--reason', 'Check product access'], db);
const mark = (db, actor, review) => db.query('UPDATE users SET review_data=$2 WHERE id=$1', [actor,review]);
async function setup(t, prepare = () => {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.taxonomy.subcategories.push({id:'cards',code:'business_cards',categoryCode:'marketing_collateral',name:'Business cards',active:true});
  store.settings.designPreview = {enabled: true};
  store.settings.operatingHours = alwaysOpenOperatingHours();
  store.files.push({...store.files.find(file => file.fileId === 'photo_supplier'), fileId: 'sample', objectKey: 'private/sample'});
  for (const [fileId, purpose] of [['art', 'artwork'], ['proof', 'payment_proof']]) {
    store.files.push({fileId, purpose, ownerId: 'client', state: 'ready', objectKey: 'private/' + fileId,
      originalFilename: fileId + '.pdf', size: 100, detectedContentType: 'application/pdf', declaredContentType: 'application/pdf',
      artworkCheck: {status: 'passed', checkedAt: AT}, createdAt: AT, references: []});
  }
  prepare(store);
  await db.transaction(() => saveStore(db, store));
  for (const actor of ['supplier','replacement','ops','client','rider']) await roster(db, actor, '--on');
  return {db, api: await apiForTest(t)};
}
const integration = {skip: !process.env.DATABASE_URL};

test('every non-uploadable product format needs a link even alongside PDF', integration, async t => {
  const {api} = await setup(t, store => { store.acceptedFileFormats = defaultAcceptedFileFormats(); });
  const mixed = {...draft, formatCodes: ['pdf', 'stl']};
  const {item} = check(await api('supplier','POST',board,{draft:mixed}),201);
  const path = board + '/' + item.id;
  assert.equal(item.submitAction, 'incomplete');
  check(await api('supplier','POST',path+'/submit',version(item)),400);
  assert.deepEqual(check(await api('ops','GET',desk)).items,[]);
  const ready = check(await api('supplier','PUT',path,{...version(item),
    draft:{...mixed,formatCodes:['pdf','stl','google_drive']}})).item;
  check(await api('supplier','POST',path+'/submit',version(ready)));
  assert.equal(check(await api('ops','GET',desk)).items[0].id,item.id);
});

test('preview product is private through draft, review, rejection, copy, pause and replacement', integration, async t => {
  const {api, db} = await setup(t);
  check(await api(null,'GET',board),401);
  check(await api('other','GET',products+'?supplierId=supplier'),404);
  check(await api('rider','GET',board),403);
  check(await api('admin','GET',desk),404);
  check(await api('supplier','POST',board,{draft:{photoFileIds:['photo_replacement']}}),409);
  let item = check(await api('supplier','POST',board,{draft:{name:'Partial'},status:'approved'}),201).item;
  const path = board + '/' + item.id, detail = products + '/' + item.id, review = desk + '/' + item.id + '/decision';
  assert.equal(item.status,'draft');
  assert.equal(item.submitAction,'incomplete');
  check(await api('replacement','GET',path),404);
  check(await api('supplier','POST',path+'/submit',version(item)),400);
  assert.deepEqual(check(await api('ops','GET',desk)).items,[]);
  item = check(await api('supplier','PUT',path,{...version(item),draft})).item;
  item = check(await api('supplier','POST',path+'/submit',version(item))).item;
  assert.equal(check(await api('ops','GET',desk)).items[0].id,item.id);
  check(await api('client','GET',detail),404);
  check(await api('supplier','POST',review,{...version(item),...decision}),403);
  check(await api('ops','POST',review,{...version(item),status:'approved',photosUnbranded:true}),400);
  check(await api('ops','POST',review,{...version(item),...decision,photosUnbranded:false}),400);
  const reason = 'Replace the cover';
  item = check(await api('ops','POST',review,{...version(item),status:'needs_revision',reason})).item;
  assert.equal(check(await api('supplier','GET',path)).item.reason,reason);
  item = check(await api('supplier','PUT',path,{...version(item),draft:{...draft,photoFileIds:['photo_supplier','sample']}})).item;
  item = check(await api('supplier','POST',path+'/submit',version(item))).item;
  const approve = () => api('ops','POST',review,{...version(item),...decision});
  const results = await Promise.all([approve(),approve()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  item = results.find(r=>r.status===200).body.item;
  const shown = check(await api('client','GET',detail)).item;
  assert.equal(shown.version,item.approvedVersion);
  assert.equal(shown.photos[0].fileId,'photo_supplier');
  assert.doesNotMatch(JSON.stringify(shown), /"priceMinor"|"extraMinor"|"draft"|"approved"|objectKey/);
  check(await api('other','GET',detail),404);
  check(await api('client','GET','/catalog/media/sample'),404);
  assert.ok(!JSON.stringify(check(await api('client','GET','/catalog/shops/supplier'))).includes(item.id));
  check(await api('supplier','POST',path+'/copy',{...version(item),name:draft.name}),409);
  const copy = check(await api('supplier','POST',path+'/copy',{...version(item),name:'Another print'}),201).item;
  assert.equal(copy.approved,null);
  assert.deepEqual(copy.draft.pricing,draft.pricing);
  check(await api('supplier','DELETE',board+'/'+copy.id,version(copy)));
  const revised = {...item.draft,pricing:{mode:'job',priceMinor:2500}};
  item = check(await api('supplier','PUT',path,{...version(item),draft:revised})).item;
  item = check(await api('supplier','POST',path+'/submit',version(item))).item;
  assert.equal(check(await api('client','GET',detail)).item.version,shown.version);
  item = check(await api('supplier','POST',path+'/visibility',{...version(item),paused:true})).item;
  item = check(await approve()).item;
  assert.equal(item.paused,true);
  check(await api('client','GET',detail),404);
  item = check(await api('supplier','POST',path+'/visibility',{...version(item),paused:false})).item;
  assert.deepEqual(item.approved.pricing,revised.pricing);
  check(await api('client','POST',detail+'/quote',{...version(shown),...selection}),409);
  await roster(db,'supplier','--off');
  check(await api('client','GET',detail),404);
  check(await api('supplier','GET',path),404);
  const saved = await loadStore(db);
  assert.ok(saved.files.find(f=>f.fileId==='sample').references.some(r=>r.type==='preview_product' && r.id===item.id));
  assert.equal(saved.catalogItems.length,2);
});

async function approved(api, pricing, review = decision) {
  const created = check(await api('supplier','POST',board,{draft:{...draft,pricing}}),201).item;
  const sent = check(await api('supplier','POST',board+'/'+created.id+'/submit',version(created))).item;
  return check(await api('ops','POST',desk+'/'+created.id+'/decision',{...version(sent),...review})).item;
}

test('preview priced order checks total and access, locks the chosen spec and survives product deletion', integration, async t => {
  const {api, db} = await setup(t);
  let item = await approved(api, draft.pricing);
  const path = products+'/'+item.id;
  const input = {...selection,expectedVersion:item.approvedVersion};
  const quote = check(await api('client','POST',path+'/quote',input)).quote;
  assert.equal(quote.status,'priced');
  check(await api('client','POST',path+'/cart',{...input,expectedClientItemSubtotalMinor:1}),409);
  const preview = check(await api('supplier','POST',board+'/preview',{draft,selection}));
  assert.equal(preview.quote.priceMinor,975);
  assert.equal(preview.quote.clientItemSubtotalMinor,quote.clientItemSubtotalMinor);
  const cart = check(await api('client','POST',path+'/cart',{...input,expectedClientItemSubtotalMinor:quote.clientItemSubtotalMinor}),201).cart;
  assert.equal(cart.clientQuote.clientItemSubtotalMinor,quote.clientItemSubtotalMinor);
  assert.doesNotMatch(JSON.stringify(cart), /"basePriceMinor"|"lineSubtotalMinor"|"fromPriceMinor"|"effectivePriceMinor"/);
  const cartPath = '/me/carts/'+cart.id;
  const line = cart.lines[0], linePath = cartPath+'/lines/'+line.id;
  check(await api('client','GET','/catalog/items/'+line.catalogItemId),404);
  check(await api('client','PATCH',linePath,{quantity:1}),409);
  check(await api('client','PATCH',linePath,{artworkAttachments:[{kind:'file',fileId:'art'}]}));
  assert.deepEqual(check(await api('client','GET','/me/quote-requests')).quoteRequests,[]);
  await roster(db,'client','--off');
  check(await api('client','GET',cartPath),404);
  await roster(db,'client','--on');
  const place = () => api('client','POST',cartPath+'/checkout',{payment:{method:'qr_manual',proofFileId:'proof',reference:'PRODUCT-001'}});
  const originalVersion = item.approvedVersion;
  const edit = board+'/'+item.id;
  item = check(await api('supplier','PUT',edit,{...version(item),draft:item.approved})).item;
  item = check(await api('supplier','POST',edit+'/submit',version(item))).item;
  assert.equal(item.status,'approved');
  assert.ok(item.version > originalVersion);
  assert.equal(item.approvedVersion,originalVersion);
  assert.equal(check(await api('client','GET',path)).item.version,originalVersion);
  // The reviewer can map the original free-name form to the same type again.
  item = check(await api('supplier','PUT',edit,{...version(item),draft})).item;
  item = check(await api('supplier','POST',edit+'/submit',version(item))).item;
  assert.equal(item.status,'pending');
  item = check(await api('ops','POST',desk+'/'+item.id+'/decision',{...version(item),...decision})).item;
  assert.equal(item.approvedVersion,originalVersion);
  const visibility = paused => api('supplier','POST',board+'/'+item.id+'/visibility',{...version(item),paused});
  item = check(await visibility(true)).item;
  assert.equal(check(await place(),409).error,'product_stale');
  item = check(await visibility(false)).item;
  const placed = check(await place(),201);
  assert.equal(placed.invoice.lines[0].productSelection.choices[0].name,'Blue');
  assert.equal(placed.invoice.lines[0].amountMinor,undefined);
  check(await api('supplier','DELETE',board+'/'+item.id,version(item)));
  await mark(db, 'supplier', true);
  const historical = check(await api('client','GET','/orders/'+placed.order.id+'/invoice')).invoice;
  assert.deepEqual(historical.lines[0].productSelection,placed.invoice.lines[0].productSelection);
  const saved = await loadStore(db);
  const order = saved.orders.find(o=>o.id===placed.order.id);
  assert.equal(order.supplierSubtotalMinor,975);
  assert.equal(order.supplierSubtotalMinor + order.serviceFeeMinor,quote.clientItemSubtotalMinor);
  assert.equal(saved.orderLineItems.find(l=>l.orderId===order.id).structuredSpecSnapshot.productSelection.productId,item.id);
  assert.equal(saved.orders.find(o=>o.id==='order').supplierSubtotalMinor,10000);
});

test('preview ask routes only to the selected service and remains private through acceptance', integration, async t => {
  const {api,db} = await setup(t);
  const item = await approved(api,{mode:'ask'});
  const path = products+'/'+item.id;
  const input = {...selection,expectedVersion:item.approvedVersion};
  check(await api('client','POST',path+'/cart',input),400);
  const brief = {...input,use:'Window',placement:'indoor',size:'Small',referenceFileIds:['art']};
  const request = check(await api('client','POST',path+'/request',brief),201).quoteRequest;
  const staff = '/ops/quote-requests/'+request.id;
  assert.equal(check(await api('ops','GET',staff)).quoteRequest.supplierId,'supplier');
  check(await api('admin','GET',staff),404);
  assert.deepEqual(check(await api('admin','GET','/ops/quote-requests')).quoteRequests,[]);
  const reply = supplierId => api('ops','POST',staff+'/replies',{supplierId,priceMinor:25000,productionTime});
  check(await reply('replacement'),409);
  const offer = check(await reply('supplier'),201).reply;
  check(await api('ops','POST',staff+'/publish',{replyIds:[offer.id]}));
  await roster(db,'supplier','--off');
  check(await api('ops','GET',staff),404);
  assert.deepEqual(check(await api('client','GET','/me/quote-requests')).quoteRequests,[]);
  await roster(db,'supplier','--on');
  await roster(db,'client','--off');
  check(await api('ops','GET',staff),404);
  const accept = () => api('client','POST','/me/quote-requests/'+request.id+'/accept',{option:'A'});
  check(await accept(),404);
  await roster(db,'client','--on');
  const accepted = check(await accept(),201);
  assert.equal(accepted.cart.lines[0].structuredSpec.productSelection.name,draft.name);
  assert.equal(accepted.cart.lines[0].artworkAttachments[0].fileId,'art');
  assert.equal(accepted.cart.clientQuote.clientItemSubtotalMinor,offer.clientPriceMinor);
});

test('review queue, decisions and private photo reads follow the current shop and reviewer marks', integration, async t => {
  const {api,db} = await setup(t);
  await mark(db,'supplier',true);
  const created = check(await api('supplier','POST',board,{draft}),201).item;
  const path = board+'/'+created.id;
  const item = check(await api('supplier','POST',path+'/submit',version(created))).item;
  const review = desk+'/'+item.id+'/decision';
  const approve = actor => api(actor,'POST',review,{...version(item),...decision});
  const queue = (actor, status='pending') => api(actor,'GET',desk+'?status='+status+'&includeReviewData=1');
  assert.deepEqual(check(await queue('ops')).items,[]);
  check(await approve('ops'),404);
  check(await api('ops','POST',review,{expectedVersion:0,status:'needs_revision',reason:'Wrong audience'}),404);
  for (const suffix of ['','/download-url','/content','/preview-url']) {
    check(await api('ops','GET','/files/sample'+suffix),403);
  }
  check(await api('ops','GET','/catalog/media/sample'),404);
  assert.equal(check(await api('supplier','GET',path)).item.version,item.version);

  await roster(db,'admin','--on');
  await mark(db,'admin',true);
  const pending = check(await queue('admin')).items;
  assert.deepEqual(pending.map(row => row.id),[item.id]);
  assert.equal(pending[0].photos[0].fileId,'sample');
  const photo = await api('admin','GET','/files/sample');
  assert.deepEqual(check(photo).file.references,[]);
  assert.match(photo.headers.get('cache-control'),/no-store/);
  await mark(db,'supplier',false);
  assert.deepEqual(check(await queue('admin')).items,[]);
  check(await approve('admin'),404);
  check(await api('admin','GET','/files/sample/download-url'),403);
  check(await approve('ops'));
  assert.deepEqual(check(await queue('admin','approved')).items,[]);
  assert.equal(check(await queue('ops','approved')).items[0].id,item.id);
  await roster(db,'supplier','--off');
  assert.deepEqual(check(await queue('ops','approved')).items,[]);
  check(await api('ops','GET','/files/sample'),403);
});

test('a transferred shop follows its active tester owners through review, Ask, files and checkout', integration, async t => {
  const {api,db} = await setup(t, store => {
    // The new owner has a personal account, with no supplier ID of their own.
    store.shopMemberships.push({shopId:'supplier',userId:'other',role:'owner',status:'active',createdAt:AT,updatedAt:AT});
  });
  const shop = {headers:{'X-GRIDGO-Role':'supplier','X-GRIDGO-Shop-Id':'supplier'}};
  const fixed = await approved(api,draft.pricing);
  const ask = check(await api('supplier','POST',board,{draft:{...draft,pricing:{mode:'ask'}}}),201).item;
  const pending = check(await api('supplier','POST',board+'/'+ask.id+'/submit',version(ask))).item;
  const approve = () => api('ops','POST',desk+'/'+ask.id+'/decision',{...version(pending),...decision});
  const list = () => api('client','GET',products+'?supplierId=supplier');
  const path = products+'/'+fixed.id;
  const input = {...selection,expectedVersion:fixed.approvedVersion};
  const {clientItemSubtotalMinor} = check(await api('client','POST',path+'/quote',input)).quote;
  const makeCart = () => api('client','POST',path+'/cart',{...input,expectedClientItemSubtotalMinor:clientItemSubtotalMinor});
  const cart = check(await makeCart(),201).cart;
  const cartPath = '/me/carts/'+cart.id;
  check(await api('client','PATCH',cartPath+'/lines/'+cart.lines[0].id,{artworkAttachments:[{kind:'file',fileId:'art'}]}));
  const place = () => api('client','POST',cartPath+'/checkout',{payment:{method:'qr_manual',proofFileId:'proof',reference:'TRANSFER-001'}});

  // The original identity is still enrolled, but no longer owns the shop.
  check(await api('other','DELETE','/me/shop-team/members/supplier',null,shop));
  assert.deepEqual(check(await list()).items,[]);
  check(await api('client','GET',path),404);
  check(await makeCart(),404);
  assert.deepEqual(check(await api('ops','GET',desk)).items,[]);
  check(await approve(),404);
  check(await api('ops','GET','/files/sample'),403);
  check(await api('client','GET',cartPath),404);
  check(await place(),404);

  await roster(db,'supplier','--off');
  await roster(db,'other','--on');
  await mark(db,'other',true);
  check(await api('other','GET',board,null,shop),404);
  check(await api('other','GET','/files/sample',null,shop),403);
  check(await approve(),404);
  assert.deepEqual(check(await list()).items,[]);
  await mark(db,'other',false);
  check(await api('other','GET',board,null,shop));
  check(await api('other','GET','/files/sample',null,shop));
  check(await api('ops','GET','/files/sample'));
  assert.equal(check(await api('ops','GET',desk)).items[0].id,ask.id);
  const published = check(await approve()).item;
  assert.equal(check(await list()).items.length,2);
  const brief = {...selection,expectedVersion:published.approvedVersion,use:'Window',placement:'indoor',size:'Small',referenceFileIds:['art']};
  const request = check(await api('client','POST',products+'/'+ask.id+'/request',brief),201).quoteRequest;
  const staff = '/ops/quote-requests/'+request.id;
  const {reply} = check(await api('ops','POST',staff+'/replies',{supplierId:'supplier',priceMinor:25000,productionTime}),201);
  check(await api('ops','POST',staff+'/publish',{replyIds:[reply.id]}));
  const accept = () => api('client','POST','/me/quote-requests/'+request.id+'/accept',{option:'A'});

  await roster(db,'supplier','--on');
  await roster(db,'other','--off');
  assert.deepEqual(check(await api('ops','GET','/ops/quote-requests')).quoteRequests,[]);
  check(await api('ops','GET',staff),404);
  check(await api('ops','GET','/files/art'),403);
  check(await accept(),404);
  check(await place(),404);
  await roster(db,'other','--on');
  await roster(db,'supplier','--off');
  check(await api('ops','GET','/files/art'));
  const accepted = check(await accept(),201);
  check(await api('client','GET','/me/carts/'+accepted.cart.id));
  const placed = check(await place(),201);
  await roster(db,'other','--off');
  check(await api('client','GET','/me/carts/'+accepted.cart.id),404);
  const invoice = check(await api('client','GET','/orders/'+placed.order.id+'/invoice')).invoice;
  assert.deepEqual(invoice.lines[0].productSelection,placed.invoice.lines[0].productSelection);
});

test('an enrolled registering manager cannot substitute for an active enrolled owner', integration, async t => {
  const {api,db} = await setup(t);
  const item = await approved(api,draft.pricing);
  const detail = () => api('client','GET',products+'/'+item.id);
  await db.query("UPDATE shop_memberships SET role='staff' WHERE shop_id='supplier' AND user_id='supplier'");
  await db.query("INSERT INTO shop_team_member_settings(shop_id,user_id,manager) VALUES ('supplier','supplier',true)");
  check(await detail(),404);
  check(await api('supplier','GET','/files/sample'),403);
  await db.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
    VALUES ('supplier','replacement','owner','active',now(),now())`);
  check(await detail());
  await db.query(`UPDATE users SET account_status='suspended',account_status_at=now(),
    account_status_reason='Test hold',account_status_by='admin' WHERE id='replacement'`);
  check(await detail(),404);
  check(await api('ops','GET','/files/sample'),403);
});

test('a real automatic revision requires a live service and invalidates prior carts', integration, async t => {
  const {api,db} = await setup(t);
  const item = await approved(api,draft.pricing);
  const path = products+'/'+item.id;
  const input = {...selection,expectedVersion:item.approvedVersion};
  const {clientItemSubtotalMinor} = check(await api('client','POST',path+'/quote',input)).quote;
  const {cart} = check(await api('client','POST',path+'/cart',{...input,expectedClientItemSubtotalMinor:clientItemSubtotalMinor}),201);
  const edit = board+'/'+item.id;
  const saved = check(await api('supplier','PUT',edit,{...version(item),draft:{...item.approved,prep:'Leave a margin'}})).item;
  assert.equal(saved.submitAction,'immediate');
  assert.equal(saved.approvedVersion,item.approvedVersion);
  const submit = () => api('supplier','POST',edit+'/submit',version(saved));
  await db.query("UPDATE supplier_services SET state='suspended' WHERE id='service_supplier'");
  assert.equal(check(await api('supplier','GET',edit)).item.submitAction,'unavailable');
  assert.equal(check(await submit(),409).error,'service_not_live');
  assert.deepEqual(check(await api('supplier','GET',edit)).item.approved,item.approved);
  await db.query("UPDATE supplier_services SET state='live' WHERE id='service_supplier'");
  const revised = check(await submit()).item;
  assert.equal(revised.status,'approved');
  assert.equal(revised.approvedVersion,revised.version);
  assert.ok(revised.approvedVersion > item.approvedVersion);
  assert.equal(check(await api('client','POST',path+'/quote',input),409).error,'product_stale');
  assert.equal(check(await api('client','POST','/me/carts/'+cart.id+'/checkout',{}),409).error,'product_stale');
});

test('Ask hides stale briefs, options, artwork and carts across either participant mark change', integration, async t => {
  const {api,db} = await setup(t);
  const item = await approved(api,{mode:'ask'});
  const brief = {...selection,expectedVersion:item.approvedVersion,use:'Window',placement:'indoor',size:'Small',referenceFileIds:['art']};
  const request = check(await api('client','POST',products+'/'+item.id+'/request',brief),201).quoteRequest;
  const staff = '/ops/quote-requests/'+request.id, mine = '/me/quote-requests/'+request.id;
  const body = {supplierId:'supplier',priceMinor:25000,productionTime};
  const {reply} = check(await api('ops','POST',staff+'/replies',body),201);
  const published = check(await api('ops','POST',staff+'/publish',{replyIds:[reply.id]})).quoteRequest;
  const accept = () => api('client','POST',mine+'/accept',{option:'A'});
  const hidden = async () => {
    for (const [actor,path] of [['client',mine],['ops',staff]]) {
      const list = path.slice(0,path.lastIndexOf('/'));
      assert.deepEqual(check(await api(actor,'GET',list+'?includeReviewData=1')).quoteRequests,[]);
      assert.equal(check(await api(actor,'GET',path),404).error,'quote_request_not_found');
      check(await api(actor,'POST',path+'/cancel',{reason:'Stale'}),404);
    }
    for (const [method,action] of [['POST','replies'],['PATCH','replies/'+reply.id],['POST','publish'],['PUT','validity']]) {
      check(await api('ops',method,staff+'/'+action,{...body,expectedVersion:0}),404);
    }
    check(await accept(),404);
    check(await api('ops','GET','/files/art'),403);
    check(await api('ops','GET','/files/art/download-url'),403);
    assert.deepEqual(check(await api('client','GET','/files/art')).file.references,[]);
  };
  await mark(db,'supplier',true);
  await hidden();
  await mark(db,'supplier',false);
  await mark(db,'client',true);
  await hidden();
  const unchanged = await loadStore(db);
  assert.equal(unchanged.quoteRequests[0].version,published.version);
  assert.equal(unchanged.carts.length,0);

  await mark(db,'supplier',true);
  check(await api('ops','GET',staff),404);
  await roster(db,'admin','--on');
  await mark(db,'admin',true);
  assert.equal(check(await api('admin','GET','/ops/quote-requests?status=published')).quoteRequests[0].id,request.id);
  check(await api('admin','GET','/files/art'));
  const {cart} = check(await accept(),201);
  const cartPath = '/me/carts/'+cart.id;
  check(await api('client','GET',cartPath));
  await mark(db,'supplier',false);
  check(await api('client','GET',cartPath),404);
  check(await api('client','PATCH',cartPath+'/lines/'+cart.lines[0].id,{specialInstructions:'Try again'}),404);
  check(await api('client','POST',cartPath+'/checkout',{}),404);
  check(await api('client','GET',mine),404);
  await mark(db,'client',false);
  check(await api('client','GET',cartPath));
  assert.equal(check(await api('ops','GET',staff)).quoteRequest.status,'accepted');

  // A full page of newer briefs for another audience cannot crowd out this one.
  await mark(db,'replacement',true);
  await db.query(`INSERT INTO quote_requests(id,client_id,status,subcategory_code,quantity,created_at,updated_at,data)
    SELECT 'hidden_' || n, client_id, 'requested', subcategory_code, quantity, created_at+interval '1 minute',
      updated_at, jsonb_set(data, '{product,supplierId}', '"replacement"')
    FROM quote_requests CROSS JOIN generate_series(1,200) n WHERE id=$1`, [request.id]);
  const queue = check(await api('ops','GET','/ops/quote-requests?status=open'));
  assert.deepEqual(queue.quoteRequests.map(row => row.id),[request.id]);
});

test('whole-job preview quotes check approved business card packs without multiplying the price', integration, async t => {
  const {api, db} = await setup(t);
  const item = await approved(api, {mode:'pack', packQty:100, priceMinor:30000}, {...decision, subcategoryCode:'business_cards'});
  const path = products+'/'+item.id;
  for (const quantity of [5, 4]) {
    const input = {...selection, quantity, expectedVersion:item.approvedVersion};
    const {quote} = check(await api('client','POST',path+'/quote',input));
    const {cart} = check(await api('client','POST',path+'/cart',{...input,expectedClientItemSubtotalMinor:quote.clientItemSubtotalMinor}),201);
    const base = '/me/carts/'+cart.id;
    check(await api('client','PATCH',base+'/lines/'+cart.lines[0].id,{artworkAttachments:[{kind:'file',fileId:'art'}]}));
    const response = await api('client','POST',base+'/checkout',{productSelection:{mode:'pack',packQty:1},
      payment:{method:'qr_manual',proofFileId:'proof',reference:'PACK-001'}});
    if (quantity === 5) {
      assert.equal(check(response,409).error,'big_order_request_required');
      assert.equal(response.body.triggers[0].orderedQuantity,500);
      assert.equal((await loadStore(db)).carts.find(c=>c.id===cart.id).state,'draft');
    } else {
      const {order} = check(response,201);
      assert.equal(order.bigOrderDecision.products[0].orderedQuantity,400);
      assert.equal((await loadStore(db)).orders.find(o=>o.id===order.id).supplierSubtotalMinor,4 * (30000 + 25));
    }
  }
});

test('file mutations hide withdrawn Ask references and preserve ordinary briefs on shared artwork', integration, async t => {
  const {api,db} = await setup(t, store => {
    store.taxonomy.subcategories.push({id:'signage',code:'business_store_signages',categoryCode:draft.categoryCode,name:'Signage',active:true});
  });
  const item = await approved(api,{mode:'ask'});
  const brief = {...selection,use:'Window',placement:'indoor',size:'Small',referenceFileIds:['art']};
  const ask = check(await api('client','POST',products+'/'+item.id+'/request',{...brief,expectedVersion:item.approvedVersion}),201).quoteRequest;
  const ordinary = check(await api('client','POST','/me/quote-requests',{...brief,productType:'business_store_signages'}),201).quoteRequest;
  const choice = saved => api('client','PATCH','/me/files/art',{saved});
  const read = async () => check(await api('client','GET','/files/art')).file.references;
  const ordinaryRef = {type:'quote_request',id:ordinary.id};
  const both = await read();
  assert.deepEqual(both.map(ref => ref.id).sort(),[ask.id,ordinary.id].sort());
  assert.deepEqual(check(await choice(true)).file.references,both);

  await mark(db,'supplier',true);
  assert.deepEqual(await read(),[ordinaryRef]);
  for (const saved of [false,false,true,true]) {
    const {file,usage} = check(await choice(saved));
    assert.deepEqual(file.references,[ordinaryRef]);
    assert.equal(Boolean(file.savedAt),saved);
    assert.equal(usage.usedBytes,saved ? 100 : 0);
  }
  await mark(db,'supplier',false);
  assert.deepEqual(await read(),both);
  for (const request of [ask,ordinary]) check(await api('client','POST','/me/quote-requests/'+request.id+'/cancel',{}));
  await roster(db,'client','--off');
  const deleted = check(await api('client','DELETE','/me/files/art',null,{waitForStorage:true}));
  assert.deepEqual(deleted.file.references,[ordinaryRef]);
  assert.equal(deleted.file.state,'deleted');
});

test('only tester owners see their options and prices, paper products cannot enter through custom review', integration, async t => {
  const {api,db} = await setup(t, store => {
    const schedule = defaultShopSchedule();
    for (const shift of schedule.week) shift.closesMinute = shift.opensMinute + 480;
    store.supplierProfiles.find(row => row.userId === 'supplier').schedule = schedule;
    store.supplierServices.push({...store.supplierServices[0], id:'express', expressAskPriceOnly:true});
    const taxonomy = defaultTaxonomy();
    store.taxonomy.categories.push(taxonomy.categories.find(c => c.code === 'corporate_event_merch'));
    store.taxonomy.subcategories.push(taxonomy.subcategories.find(t => t.code === 'custom_apparel'));
    store.taxonomy.subcategories.push({id:'docs',code:'document_printing',name:'Documents',active:true,categoryCode:draft.categoryCode});
  });
  const options = board+'/options', step = board+'/price-preview';
  for (const [method,path,body] of [['GET',options],['POST',step,{draft}]]) {
    check(await api(null,method,path,body),401);
    check(await api('client',method,path,body),403);
    check(await api('ops',method,path,body),403);
    await roster(db,'replacement','--off');
    check(await api('replacement',method,path,body),404);
    await roster(db,'replacement','--on');
  }
  const response = await api('supplier','GET',options+'?supplierId=replacement&includeReviewData=1');
  assert.match(response.headers.get('cache-control'), /no-store/);
  const {productTypes, services} = check(response);
  assert.deepEqual(services.map(s=>s.id).sort(),['express','service_supplier']);
  assert.deepEqual(services.map(s=>s.dayMinutes),[480,480]);
  assert.equal(services.find(s=>s.id==='express').expressAskPriceOnly,true);
  assert.deepEqual(productTypes.find(p=>p.code==='flyers').supplierServiceIds,['service_supplier']);
  const example = productTypes.find(p=>p.code==='flyers').starter;
  assert.equal(example.pricing.tiers[0].priceMinor, 300);
  assert.ok(example.formatCodes.includes('pdf'));
  assert.equal(productTypes.find(p=>p.code==='custom_apparel').usable,false);
  assert.equal(productTypes.find(p=>p.code==='custom_apparel').starter.name,'Shirts');
  assert.ok(productTypes.every(p=>!p.paperDestination || !p.starter));
  assert.doesNotMatch(JSON.stringify(response.body),/replacement|referenceRateMinor|objectKey|photo_supplier/);
  assert.deepEqual(productTypes.filter(p=>p.paperDestination).map(p=>p.paperDestination),['documents','plans','scanCopy']);
  const regular = check(await api('supplier','GET','/me/product-types')).productTypes;
  assert.ok(regular.some(p=>p.code==='document_printing'));
  assert.ok(regular.every(p=>!('paperDestination' in p)));
  assert.ok(regular.every(p=>!('starter' in p)));
  const created = check(await api('supplier','POST',board,{draft}),201).item;
  assert.equal(created.submitAction,'review');
  const path = board+'/'+created.id;
  const sent = check(await api('supplier','POST',path+'/submit',version(created))).item;
  const review = desk+'/'+created.id+'/decision';
  for (const subcategoryCode of ['document_printing','blueprint_cad_plotting','scan_copy']) {
    const form = {...draft,subcategoryCode};
    for (const route of [board,board+'/preview',step]) {
      assert.equal(check(await api('supplier','POST',route,{draft:form}),409).error,'paper_prices_required');
    }
    assert.equal(check(await api('supplier','PUT',path,{...version(sent),draft:form}),409).error,'paper_prices_required');
    assert.equal(check(await api('ops','POST',review,{...version(sent),...decision,subcategoryCode}),409).error,'paper_prices_required');
  }
  const unchanged = check(await api('supplier','GET',path)).item;
  assert.equal(unchanged.version,sent.version);
  assert.equal(unchanged.status,'pending');
  assert.equal(unchanged.approved,null);
  check(await api('ops','POST',review,{...version(sent),...decision}));
});

test('price step, complete preview and buyer quote agree for all modes, choices, rush and scheduled fees', integration, async t => {
  const {api} = await setup(t, store => {
    store.settings.scheduledServiceFee = {version:2,rounding:'half_up_once',effectiveFrom:'2020-01-01T00:00:00.000Z',
      brackets:[{upToMinor:1000,rateBps:1250},{upToMinor:null,rateBps:750}]};
  });
  const cases = [
    [draft.pricing, {}],
    [{mode:'pack',packQty:10,priceMinor:800}, {}],
    [{mode:'unit',unit:'roll',priceMinor:721}, {}],
    [{mode:'job',priceMinor:1200}, {quantity:1}],
    [{mode:'table',cells:[{id:'a',size:'A5',material:'Gloss',priceMinor:100},
      {id:'b',size:'A4',material:'Matte',priceMinor:500}]}, {cellId:'b'}],
    [{mode:'area',priceMinor:725,printerMaxWidthFeet:5,minWidthMilli:1000,minHeightMilli:1000},
      {widthMilli:1111,heightMilli:1111}],
    [{mode:'length',priceMinor:725,unit:'foot',minLengthMilli:1500}, {lengthMilli:101}],
    [{mode:'ask'}, {}],
  ];
  const groups = [{...draft.groups[0],options:[...draft.groups[0].options,{id:'red',name:'Red',extraMinor:75}]},
    {name:'Extras',kind:'addon',options:[{id:'cut',name:'Cut',extraMinor:10}]}];
  for (const [pricing, overrides] of cases) {
    const ask = pricing.mode === 'ask';
    const rush = ask ? undefined : {feeMinor:123, productionTime:{mode:'same_day',hours:1}};
    const partial = {pricing,groups,rush:rush && {feeMinor:rush.feeMinor}};
    const input = {quantity:3,optionIds:['red','cut'],rush:!ask,...overrides,priceMinor:1,clientItemSubtotalMinor:2};
    const response = await api('supplier','POST',board+'/price-preview',{draft:partial,selection:input});
    const step = check(response);
    assert.match(response.headers.get('cache-control'),/no-store/);
    assert.equal(step.item.requiredExtraMinor,25);
    assert.equal(step.item.photos,undefined);
    assert.equal(step.quote.productionTime,undefined);
    const complete = {...draft,pricing,groups,rush};
    const preview = check(await api('supplier','POST',board+'/preview',{draft:complete,selection:input}));
    assert.deepEqual(step.item.pricing,preview.item.pricing);
    assert.deepEqual({...step.quote,productionTime:preview.quote.productionTime},preview.quote);
    const created = check(await api('supplier','POST',board,{draft:complete}),201).item;
    const pending = check(await api('supplier','POST',board+'/'+created.id+'/submit',version(created))).item;
    const published = check(await api('ops','POST',desk+'/'+created.id+'/decision',{...version(pending),...decision})).item;
    const detail = products+'/'+published.id;
    const buyer = check(await api('client','GET',detail)).item;
    assert.doesNotMatch(JSON.stringify(buyer), /requiredExtraMinor|serviceFeeMinor|priceComparison|submitAction/);
    const quote = check(await api('client','POST',detail+'/quote',{...input,...version(buyer)})).quote;
    assert.equal(quote.clientItemSubtotalMinor,step.quote.clientItemSubtotalMinor);
    assert.equal(quote.status,step.quote.status);
    assert.equal(quote.priceMinor,undefined);
    if (ask) {
      assert.equal(step.quote.priceMinor,null);
      assert.equal(step.quote.extrasMinor,255);
      assert.equal(step.quote.clientExtrasMinor,287);
      assert.equal(quote.clientExtrasMinor,step.quote.clientExtrasMinor);
    } else {
      assert.equal(step.quote.priceMinor+step.quote.serviceFeeMinor,quote.clientItemSubtotalMinor);
      if (pricing.mode==='each') {
        assert.equal(step.item.pricing.tiers[0].clientPriceMinor,478);
        assert.equal(step.item.pricing.tiers[0].serviceFeeMinor,53);
        assert.equal(step.quote.priceMinor,1278);
        assert.equal(step.quote.clientItemSubtotalMinor,1424);
      }
    }
  }
  assert.equal(check(await api('supplier','GET',board)).items.length,cases.length);
  check(await api('supplier','POST',board+'/price-preview',{draft,selection:{...selection,optionIds:['unknown']}}),400);
  check(await api('supplier','POST',board+'/preview',{draft:{pricing:draft.pricing}}),400);
});

test('saved action and old/new shop rates follow normalized approval, never the last pending edit', integration, async t => {
  const {api} = await setup(t);
  const item = await approved(api,draft.pricing);
  const path = board+'/'+item.id;
  const {supplierServiceId, ...same} = item.approved;
  const edit = check(await api('supplier','PUT',path,{...version(item),draft:{...same,name:'Trimmed vinyl',
    productionTime:{mode:'same_day',hours:3}}})).item;
  assert.equal(edit.submitAction,'immediate');
  const next = check(await api('supplier','POST',path+'/submit',version(edit))).item;
  assert.equal(next.status,'approved');
  const changed = {...next.approved,pricing:{mode:'pack',packQty:25,priceMinor:3500}};
  const saved = check(await api('supplier','PUT',path,{...version(next),draft:changed,submitAction:'immediate'})).item;
  assert.equal(saved.submitAction,'review');
  assert.equal(saved.priceComparison.approved.rates[1].label,'3+ pieces');
  assert.equal(saved.priceComparison.approved.rates[1].priceMinor,300);
  assert.deepEqual(saved.priceComparison.draft.rates,[{label:'25 per pack',priceMinor:3500}]);
  const pending = check(await api('supplier','POST',path+'/submit',version(saved))).item;
  assert.equal(pending.status,'pending');
  assert.equal(pending.submitAction,null);
  const revised = check(await api('supplier','PUT',path,{...version(pending),draft:{...changed,prep:'New note'}})).item;
  assert.equal(revised.submitAction,'review');
  assert.equal(revised.approvedVersion,next.approvedVersion);
  assert.deepEqual(revised.approved,next.approved);
  assert.deepEqual(revised.priceComparison,saved.priceComparison);
});

test('legacy paper previews cannot be copied, published again or checked out, and stored terms are preserved', integration, async t => {
  const {api, db} = await setup(t);
  const item = await approved(api,draft.pricing);
  const path = board+'/'+item.id, detail = products+'/'+item.id;
  const input = {...selection,expectedVersion:item.approvedVersion};
  const quote = check(await api('client','POST',detail+'/quote',input)).quote;
  const {cart} = check(await api('client','POST',detail+'/cart',{...input,expectedClientItemSubtotalMinor:quote.clientItemSubtotalMinor}),201);
  // Simulate an approval from before the picker was split. Do not change the version.
  const legacy = {...item.approved,subcategoryCode:'document_printing'};
  await db.query('UPDATE preview_products SET approved=$2,draft=$2 WHERE id=$1',[item.id,legacy]);
  check(await api('client','GET',detail),404);
  check(await api('client','POST',detail+'/quote',input),404);
  const saved = check(await api('supplier','GET',path)).item;
  assert.equal(saved.paperDestination,'documents');
  assert.equal(check(await api('supplier','POST',path+'/copy',{...version(saved),name:'Copy'}),409).error,'paper_prices_required');
  assert.equal(check(await api('client','POST','/me/carts/'+cart.id+'/checkout',{}),409).error,'product_stale');
  const paused = check(await api('supplier','POST',path+'/visibility',{...version(saved),paused:true})).item;
  assert.equal(check(await api('supplier','POST',path+'/visibility',{...version(paused),paused:false}),409).error,'paper_prices_required');
  const current = check(await api('supplier','GET',path)).item;
  assert.deepEqual(current.approved,legacy);
  assert.equal(current.approvedVersion,item.approvedVersion);
});

const askBrief = item => ({...selection, expectedVersion:item.approvedVersion,
  use:'Window', placement:'indoor', size:'Small', referenceFileIds:['art']});

test('Ask retry races across API processes create one brief and replay its current client view', integration, async t => {
  const {api,db} = await setup(t);
  const otherApi = await apiForTest(t);
  const item = await approved(api,{mode:'ask'});
  const path = products+'/'+item.id+'/request', brief = askBrief(item);
  const key = 'ask:one.intent-1_2';
  const send = (server, body = brief) => server('client','POST',path,body,{key});
  const reordered = {...Object.fromEntries(Object.entries(brief).reverse()),dropoff:{label:'Gate',lng:125.61,lat:7.07}};
  const pair = await Promise.all([send(api),send(otherApi,reordered)]);
  assert.deepEqual(pair.map(r => r.status).sort(),[200,201]);
  const request = pair.find(r => r.status === 201).body.quoteRequest;
  assert.deepEqual(pair.find(r => r.status === 200).body,{quoteRequest:request});
  const mine = '/me/quote-requests/'+request.id;
  const deskView = check(await api('ops','GET','/ops/quote-requests/'+request.id));
  for (const view of [request,deskView]) {
    assert.doesNotMatch(JSON.stringify(view),/askIntent|keyHash|fingerprint|ask:one/);
  }
  assert.equal(request.supplierId,undefined);
  check(await api('client','POST',mine+'/cancel',{}));
  const current = check(await api('client','GET',mine));
  assert.equal(current.quoteRequest.status,'cancelled');
  assert.deepEqual(check(await send(otherApi)),current);
  const store = await loadStore(db);
  assert.deepEqual(store.quoteRequests.map(row => row.id),[request.id]);
  assert.deepEqual(store.files.find(file => file.fileId === 'art').references,
    [{type:'quote_request',id:request.id,field:'reference'}]);
  assert.equal(store.auditLog.filter(row => row.action === 'quote_request.create').length,1);
  assert.equal(store.notifications.filter(row => row.type === 'ops_quote_requested').length,0);
  assert.ok(!JSON.stringify(store.quoteRequests).includes(key));
});

test('Ask retry binds the full body and product per client, preserving ordinary and unkeyed creation', integration, async t => {
  const {api,db} = await setup(t,store => {
    store.taxonomy.subcategories.push({id:'signage',code:'business_store_signages',categoryCode:draft.categoryCode,name:'Signage',active:true});
    store.files.push({...store.files.find(file => file.fileId === 'art'),fileId:'other-art',
      ownerId:'other',objectKey:'private/other-art',references:[]});
  });
  const item = await approved(api,{mode:'ask'}), another = await approved(api,{mode:'ask'});
  const path = products+'/'+item.id+'/request', brief = askBrief(item), key = 'ask:shared';
  const send = (actor,body = brief,route = path) => api(actor,'POST',route,body,{key});
  for (const bad of ['two words','k'.repeat(121),'']) {
    assert.equal(check(await api('client','POST',path,brief,{headers:{'Idempotency-Key':bad}}),400).error,'invalid_idempotency_key');
  }
  assert.equal(check(await send('client',{...brief,referenceFileIds:[]}),400).error,'reference_files_required');
  const request = check(await send('client'),201).quoteRequest;
  for (const change of [{notes:'Different'},{quantity:2},{referenceFileIds:['other-art']},{expectedVersion:0}]) {
    assert.equal(check(await send('client',{...brief,...change}),409).error,'idempotency_key_conflict');
  }
  assert.equal(check(await send('client',brief,products+'/'+another.id+'/request'),409).error,'idempotency_key_conflict');
  check(await send('other'),404);
  await roster(db,'other','--on');
  assert.equal(check(await send('other'),409).error,'file_not_ready');
  const otherBrief = {...brief,referenceFileIds:['other-art']};
  const other = check(await send('other',otherBrief),201).quoteRequest;
  assert.notEqual(other.id,request.id);
  assert.deepEqual(check(await send('other',otherBrief)).quoteRequest,other);
  assert.deepEqual(check(await send('client')).quoteRequest,request);

  // The HTTP helper normally generates a header. Omit it entirely for older apps.
  const unkeyed = () => api('client','POST',path,brief,{sendRequest:async (origin,authorization) => {
    const result = await fetch(origin+path,{method:'POST',headers:{...authorization,'Content-Type':'application/json'},
      body:JSON.stringify(brief)});
    return {status:result.status,body:await result.json()};
  }});
  const ordinary = () => send('client',{...brief,productType:'business_store_signages'},'/me/quote-requests');
  const ids = new Set([request.id,other.id]);
  for (const create of [unkeyed,unkeyed,ordinary,ordinary]) ids.add(check(await create(),201).quoteRequest.id);
  assert.equal(ids.size,6);
  assert.equal((await loadStore(db)).quoteRequests.length,6);
});

test('Ask retry rechecks access, live service, pause and the current approval before returning a brief', integration, async t => {
  const {api,db} = await setup(t);
  let item = await approved(api,{mode:'ask'});
  const path = products+'/'+item.id+'/request', edit = board+'/'+item.id, brief = askBrief(item);
  const send = (actor = 'client') => api(actor,'POST',path,brief,{key:'ask:access'});
  const request = check(await send(),201).quoteRequest;
  check(await send(null),401);
  check(await send('rider'),403);
  for (const actor of ['client','supplier']) {
    await roster(db,actor,'--off');
    check(await send(),404);
    await roster(db,actor,'--on');
    await mark(db,actor,true);
    check(await send(),404);
    await mark(db,actor,false);
  }
  await db.query("UPDATE supplier_services SET state='suspended' WHERE id='service_supplier'");
  check(await send(),404);
  await db.query("UPDATE supplier_services SET state='live' WHERE id='service_supplier'");
  const visibility = paused => api('supplier','POST',edit+'/visibility',{...version(item),paused});
  item = check(await visibility(true)).item;
  check(await send(),404);
  item = check(await visibility(false)).item;
  assert.deepEqual(check(await send()).quoteRequest,request);
  const saved = check(await api('supplier','PUT',edit,{...version(item),draft:{...item.approved,prep:'Leave a margin'}})).item;
  assert.deepEqual(check(await send()).quoteRequest,request);
  check(await api('supplier','POST',edit+'/submit',version(saved)));
  assert.equal(check(await send(),409).error,'product_stale');
  assert.deepEqual((await loadStore(db)).quoteRequests.map(row => row.id),[request.id]);
});

test('Ask retry recovers from rollback and lost responses and fails closed on read errors or removed history', integration, async t => {
  const {api,db} = await setup(t);
  const item = await approved(api,{mode:'ask'});
  const path = products+'/'+item.id+'/request', brief = askBrief(item), key = 'ask:recover';
  const send = () => api('client','POST',path,brief,{key});
  const route = (store,database) => routePreviewProducts({
    store,database,id,audit,now:() => AT,user:{id:'client',role:'client'},
    req:{method:'POST',headers:{'idempotency-key':key}},url:new URL(path,'http://localhost'),readBody:async () => brief,
  });
  const rollback = new Error('Simulated failure before commit');
  await assert.rejects(db.transaction(async () => {
    const store = await loadStore(db);
    check(await route(store,db),201);
    await saveStore(db,store);
    throw rollback;
  }),rollback);
  assert.equal((await loadStore(db)).quoteRequests.length,0);

  // Discard the successful HTTP response and recover the ID from an exact retry.
  const lost = await api('client','POST',path,brief,{key,stream:true});
  assert.equal(lost.status,201);
  await lost.body.cancel();
  const [original] = (await loadStore(db)).quoteRequests;
  for (const query of ['{askIntent,keyHash}', 'WHERE id=ANY']) {
    const failure = new Error('Simulated read failure');
    await db.transaction(async () => {
      const store = await loadStore(db);
      const database = {query(sql,args) {
        if (sql.includes(query)) throw failure;
        return db.query(sql,args);
      }};
      await assert.rejects(route(store,database),failure);
      assert.deepEqual(store.quoteRequests.map(row => row.id),[original.id]);
    });
  }
  assert.equal(check(await send()).quoteRequest.id,original.id);
  // A removed order is absent from the active graph but still owns its key.
  await db.transaction(async () => {
    await db.query("UPDATE quote_requests SET data=data || jsonb_build_object('orderId','order') WHERE id=$1",[original.id]);
    await db.query("INSERT INTO order_removals(order_id,removed_at,removed_by,reason) VALUES('order',now(),'admin','Fixture removal')");
  });
  assert.equal(check(await send(),404).error,'quote_request_not_found');
  assert.deepEqual((await db.query('SELECT id FROM quote_requests')).rows,[{id:original.id}]);
});

test('fixed-price preview product order preserves confirmed productSelection after reload across all reader roles', integration, async t => {
  const {api,db} = await setup(t);
  const shirtDraft = {
    ...draft,
    name: 'Shirts',
    description: 'Cotton tee',
    pricing: {mode: 'each', tiers: [{minQty: 1, priceMinor: 20000}]},
    groups: [
      {kind: 'spec', name: 'Size', options: [{id: 'size_2xl', name: '2XL', extraMinor: 1500}]},
      {kind: 'spec', name: 'Color', options: [{id: 'color_white', name: 'White', extraMinor: 0}]},
      {kind: 'addon', name: 'Finishing', options: [{id: 'print_back', name: 'Back print', extraMinor: 0}]},
    ],
    productionTime: {mode: 'days', minDays: 2, maxDays: 3},
    rush: {productionTime: {mode: 'same_day', hours: 4}, feeMinor: 5000},
  };
  const created = check(await api('supplier','POST',board,{draft:shirtDraft}),201).item;
  const submitted = check(await api('supplier','POST',board+'/'+created.id+'/submit',version(created))).item;
  const item = check(await api('ops','POST',desk+'/'+created.id+'/decision',{...version(submitted),...decision})).item;
  const path = products+'/'+item.id;
  const input = {
    quantity: 1, optionIds: ['size_2xl','color_white','print_back'], rush: true,
    expectedVersion: item.approvedVersion, ...delivery,
  };
  const quote = check(await api('client','POST',path+'/quote',input)).quote;
  const cart = check(await api('client','POST',path+'/cart',{...input,expectedClientItemSubtotalMinor:quote.clientItemSubtotalMinor}),201).cart;
  const cartPath = '/me/carts/'+cart.id;
  check(await api('client','PATCH',cartPath+'/lines/'+cart.lines[0].id,{artworkAttachments:[{kind:'file',fileId:'art'}]}));
  const placed = check(await api('client','POST',cartPath+'/checkout',{
    payment: {method: 'qr_manual', proofFileId: 'proof', reference: 'SHIRT-001'},
  }),201);
  const orderId = placed.order.id;
  check(await api('ops','POST','/orders/'+orderId+'/payments/initial/confirm',{}));
  check(await api('ops','POST','/orders/'+orderId+'/transition',{
    state: 'supplier_assigned', qaChecklist: {artwork: true, spec: true, quantity: true, address: true},
  }));
  // Immutable snapshot must survive product deletion and tester removal.
  check(await api('supplier','DELETE',board+'/'+item.id,version(item)));
  await roster(db,'client','--off');
  await roster(db,'supplier','--off');
  await db.query("UPDATE orders SET rider_id='rider' WHERE id=$1",[orderId]);
  await db.query("UPDATE order_jobs SET rider_id='rider' WHERE order_id=$1",[orderId]);

  const expectedSelection = placed.invoice.lines[0].productSelection;
  assert.deepEqual(expectedSelection, {
    productId: item.id, version: item.approvedVersion, name: 'Shirts', description: 'Cotton tee',
    mode: 'each', quantity: 1, rush: true,
    choices: [
      {id: 'size_2xl', group: 'Size', name: '2XL'},
      {id: 'color_white', group: 'Color', name: 'White'},
      {id: 'print_back', group: 'Finishing', name: 'Back print'},
    ],
  });
  const expectedOptions = [
    {groupName: 'Size', label: '2XL'},
    {groupName: 'Color', label: 'White'},
    {groupName: 'Finishing', label: 'Back print'},
  ];

  for (const actor of ['client','supplier','ops']) {
    const order = check(await api(actor,'GET','/orders/'+orderId)).order;
    const [line] = order.productionItems;
    assert.equal(line.pricingUnit,'whole_job');
    assert.equal(line.quantity,1);
    assert.deepEqual(line.productSelection,expectedSelection,actor);
    assert.deepEqual(line.options,expectedOptions,actor);
    assert.equal(order.totalMinor,placed.order.totalMinor);
    if (actor === 'client') {
      assert.equal(line.effectiveUnitPriceMinor,undefined);
      assert.equal(line.lineSubtotalMinor,undefined);
      assert.doesNotMatch(JSON.stringify(line), /"supplierServiceId"|"quoteRequestId"|"sourceCatalogItemId"|"priceMinor"|"extraMinor"|"feeMinor"/);
    }
  }
  const riderOrder = check(await api('rider','GET','/orders/'+orderId)).order;
  assert.equal(riderOrder.productionItems[0].productSelection,undefined);
  assert.equal(riderOrder.productionItems[0].confirmedProduct,true);
});

test('Ask preview product after acceptance preserves productSelection and agreedTerms on reload across reader roles', integration, async t => {
  const {api,db} = await setup(t, store => {
    store.shopMemberships.push({shopId:'supplier',userId:'other',role:'staff',status:'active',createdAt:AT,updatedAt:AT});
  });
  const askDraft = {
    ...draft,
    name: 'Custom shirts',
    pricing: {mode: 'ask'},
    groups: [
      {kind: 'spec', name: 'Size', options: [{id: 'size_2xl', name: '2XL', extraMinor: 0}]},
      {kind: 'spec', name: 'Color', options: [{id: 'color_white', name: 'White', extraMinor: 0}]},
      {kind: 'addon', name: 'Finishing', options: [{id: 'print_back', name: 'Back print', extraMinor: 0}]},
    ],
  };
  const created = check(await api('supplier','POST',board,{draft:askDraft}),201).item;
  const submitted = check(await api('supplier','POST',board+'/'+created.id+'/submit',version(created))).item;
  const item = check(await api('ops','POST',desk+'/'+created.id+'/decision',{...version(submitted),...decision})).item;
  const syntheticEmail = ['buyer', 'example.invalid'].join('@');
  const brief = {
    quantity: 5, optionIds: ['size_2xl','color_white','print_back'], expectedVersion: item.approvedVersion,
    use: `Team event 0917 000 0000 or ${syntheticEmail}`, placement: 'outdoor',
    size: '24x36 in 0917 000 0000', notes: 'Wrap individually', referenceFileIds: ['art'], ...delivery,
  };
  const req = check(await api('client','POST',products+'/'+item.id+'/request',brief),201).quoteRequest;
  const staff = '/ops/quote-requests/'+req.id;
  const {reply} = check(await api('ops','POST',staff+'/replies',{
    supplierId: 'supplier', priceMinor: 21500, productionTime,
    recommendedOptions: 'Use tarpaulin 3x5 ft with grommets, ping @shoptest',
  }),201);
  check(await api('ops','POST',staff+'/publish',{replyIds:[reply.id]}));
  const accepted = check(await api('client','POST','/me/quote-requests/'+req.id+'/accept',{option:'A'}),201);
  const placed = check(await api('client','POST','/me/carts/'+accepted.cart.id+'/checkout',{
    payment: {method: 'qr_manual', proofFileId: 'proof', reference: 'ASK-SHIRT-001'},
  }),201);
  const orderId = placed.order.id;
  check(await api('ops','POST','/orders/'+orderId+'/payments/initial/confirm',{}));
  check(await api('ops','POST','/orders/'+orderId+'/transition',{
    state: 'supplier_assigned', qaChecklist: {artwork: true, spec: true, quantity: true, address: true},
  }));
  await db.query("UPDATE orders SET rider_id='rider' WHERE id=$1",[orderId]);
  await db.query("UPDATE order_jobs SET rider_id='rider' WHERE order_id=$1",[orderId]);

  const rawTerms = {
    use: `Team event 0917 000 0000 or ${syntheticEmail}`,
    placement: 'outdoor',
    recommendedOptions: 'Use tarpaulin 3x5 ft with grommets, ping @shoptest',
  };
  const maskedTerms = {
    use: 'Team event [contact hidden] or [contact hidden]',
    placement: 'outdoor',
    recommendedOptions: 'Use tarpaulin 3x5 ft with grommets, ping [contact hidden]',
  };
  const staffHeaders = {headers: {'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier'}};
  for (const [label, actor, opts, masked] of [
    ['client', 'client', undefined, false],
    ['supplier', 'supplier', undefined, true],
    ['staff', 'other', staffHeaders, true],
    ['ops', 'ops', undefined, false],
  ]) {
    const order = check(await api(actor,'GET','/orders/'+orderId,null,opts)).order;
    const [line] = order.productionItems;
    assert.deepEqual(line.productSelection, placed.invoice.lines[0].productSelection, label);
    assert.deepEqual(line.agreedTerms, masked ? maskedTerms : rawTerms, label);
    assert.equal(line.productSelection.mode, 'ask');
    assert.equal(line.productSelection.quantity, 5);
    assert.deepEqual(line.options, [
      {groupName: 'Size', label: '2XL'},
      {groupName: 'Color', label: 'White'},
      {groupName: 'Finishing', label: 'Back print'},
    ]);
    const expectedSize = masked ? '24x36 in [contact hidden]' : '24x36 in 0917 000 0000';
    assert.equal(line.structuredSpec.size, expectedSize, label);
    assert.equal(order.size, expectedSize, label);
    assert.equal(line.specialInstructions, 'Wrap individually');
    assert.doesNotMatch(JSON.stringify(line), /"quoteRequestId"|"quoteOption"/);
    if (masked) {
      const text = JSON.stringify(order);
      assert.equal(text.includes('0917 000 0000'), false, label);
      assert.equal(text.includes(syntheticEmail), false, label);
      assert.equal(text.includes('@shoptest'), false, label);
    }
    if (label === 'staff') assert.equal(order.supplierSubtotalMinor, undefined);
  }
  const riderOrder = check(await api('rider','GET','/orders/'+orderId)).order;
  assert.equal(riderOrder.productionItems[0].productSelection, undefined);
  assert.equal(riderOrder.productionItems[0].confirmedProduct, true);
  assert.equal(riderOrder.productionItems[0].agreedTerms, undefined);
  assert.equal(riderOrder.productionItems[0].structuredSpec.size, '24x36 in [contact hidden]');
  assert.equal(riderOrder.size, '24x36 in [contact hidden]');
  const riderText = JSON.stringify(riderOrder);
  assert.equal(riderText.includes('0917 000 0000'), false);
  assert.equal(riderText.includes(syntheticEmail), false);
  assert.equal(riderText.includes('@shoptest'), false);
  // Stored snapshot remains untouched.
  const storedLine = (await loadStore(db)).orderLineItems.find(l => l.orderId === orderId);
  assert.equal(storedLine.structuredSpecSnapshot.use, rawTerms.use);
  assert.equal(storedLine.structuredSpecSnapshot.recommendedOptions, rawTerms.recommendedOptions);
  assert.equal(storedLine.structuredSpecSnapshot.size, '24x36 in 0917 000 0000');
});

test('Ask preview product preserves vulgar fractions on clean and mixed masked reads', integration, async t => {
  const {api,db} = await setup(t, store => {
    store.shopMemberships.push({shopId:'supplier',userId:'other',role:'staff',status:'active',createdAt:AT,updatedAt:AT});
    for (const proofId of ['proof_frac_clean', 'proof_frac_mixed']) {
      store.files.push({...store.files.find(f => f.fileId === 'proof'), fileId: proofId, objectKey: 'private/' + proofId, references: []});
    }
  });
  const item = await approved(api, {mode: 'ask'});
  const placeAsk = async ({use, size, recommendedOptions, proofId, ref}) => {
    const req = check(await api('client','POST',products+'/'+item.id+'/request',{
      quantity: 2, optionIds: ['blue'], expectedVersion: item.approvedVersion,
      use, placement: 'outdoor', size, referenceFileIds: ['art'], ...delivery,
    }),201).quoteRequest;
    const staff = '/ops/quote-requests/'+req.id;
    const {reply} = check(await api('ops','POST',staff+'/replies',{
      supplierId: 'supplier', priceMinor: 15000, productionTime, recommendedOptions,
    }),201);
    check(await api('ops','POST',staff+'/publish',{replyIds:[reply.id]}));
    const accepted = check(await api('client','POST','/me/quote-requests/'+req.id+'/accept',{option:'A'}),201);
    const placed = check(await api('client','POST','/me/carts/'+accepted.cart.id+'/checkout',{
      payment: {method: 'qr_manual', proofFileId: proofId, reference: ref},
    }),201);
    const orderId = placed.order.id;
    check(await api('ops','POST','/orders/'+orderId+'/payments/initial/confirm',{}));
    check(await api('ops','POST','/orders/'+orderId+'/transition',{
      state: 'supplier_assigned', qaChecklist: {artwork: true, spec: true, quantity: true, address: true},
    }));
    await db.query("UPDATE orders SET rider_id='rider' WHERE id=$1",[orderId]);
    await db.query("UPDATE order_jobs SET rider_id='rider' WHERE order_id=$1",[orderId]);
    return orderId;
  };

  const staffHeaders = {headers: {'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier'}};

  // Clean fractional measurements (no contactAttempt): original text is preserved verbatim.
  const cleanId = await placeAsk({
    use: 'Booth banner 3½ x 2½ ft',
    size: '3½ x 2½ ft',
    recommendedOptions: 'Hem all sides, 3½ x 2½ ft',
    proofId: 'proof_frac_clean',
    ref: 'FRAC-CLEAN-001',
  });
  for (const [label, actor, opts] of [
    ['client', 'client', undefined],
    ['supplier', 'supplier', undefined],
    ['staff', 'other', staffHeaders],
    ['ops', 'ops', undefined],
  ]) {
    const order = check(await api(actor,'GET','/orders/'+cleanId,null,opts)).order;
    assert.equal(order.size, '3½ x 2½ ft', label);
    assert.equal(order.productionItems[0].structuredSpec.size, '3½ x 2½ ft', label);
    assert.equal(order.productionItems[0].agreedTerms.use, 'Booth banner 3½ x 2½ ft', label);
    assert.equal(order.productionItems[0].agreedTerms.recommendedOptions, 'Hem all sides, 3½ x 2½ ft', label);
  }
  const cleanRider = check(await api('rider','GET','/orders/'+cleanId)).order;
  assert.equal(cleanRider.size, '3½ x 2½ ft');
  assert.equal(cleanRider.productionItems[0].structuredSpec.size, '3½ x 2½ ft');
  assert.equal(cleanRider.productionItems[0].agreedTerms, undefined);

  // Mixed text (fractions + contacts + conservative domain-shaped typo): fractions stay legible, contacts masked.
  const syntheticEmail = ['buyer', 'example.invalid'].join('@');
  const mixedId = await placeAsk({
    use: `Stage sign 3½ x 2½ ft, ${syntheticEmail}`,
    size: '3½ ft 0917 000 0000',
    recommendedOptions: 'Use 3½ x 2½ ft tarpaulin, 3x5 ft.with grommets, ping @shoptest',
    proofId: 'proof_frac_mixed',
    ref: 'FRAC-MIXED-001',
  });
  for (const [label, actor, opts, masked] of [
    ['client', 'client', undefined, false],
    ['supplier', 'supplier', undefined, true],
    ['staff', 'other', staffHeaders, true],
    ['ops', 'ops', undefined, false],
  ]) {
    const order = check(await api(actor,'GET','/orders/'+mixedId,null,opts)).order;
    assert.equal(order.size, masked ? '3½ ft [contact hidden]' : '3½ ft 0917 000 0000', label);
    assert.equal(order.productionItems[0].structuredSpec.size, masked ? '3½ ft [contact hidden]' : '3½ ft 0917 000 0000', label);
    assert.equal(
      order.productionItems[0].agreedTerms.use,
      masked ? 'Stage sign 3½ x 2½ ft, [contact hidden]' : `Stage sign 3½ x 2½ ft, ${syntheticEmail}`,
      label,
    );
    assert.equal(
      order.productionItems[0].agreedTerms.recommendedOptions,
      masked
        ? 'Use 3½ x 2½ ft tarpaulin, 3x5 [contact hidden] grommets, ping [contact hidden]'
        : 'Use 3½ x 2½ ft tarpaulin, 3x5 ft.with grommets, ping @shoptest',
      label,
    );
  }
  const mixedRider = check(await api('rider','GET','/orders/'+mixedId)).order;
  assert.equal(mixedRider.size, '3½ ft [contact hidden]');
  assert.equal(mixedRider.productionItems[0].structuredSpec.size, '3½ ft [contact hidden]');
  assert.equal(mixedRider.productionItems[0].agreedTerms, undefined);
});

test('preview table, pack, area and length modes project details without false material alerts, while non-preview delivery carts strip spoofed productSelection', integration, async t => {
  const {api,db} = await setup(t, store => {
    for (const proofId of ['proof_table', 'proof_pack', 'proof_area', 'proof_length', 'proof_regular']) {
      store.files.push({...store.files.find(f => f.fileId === 'proof'), fileId: proofId, objectKey: 'private/' + proofId, references: []});
    }
  });
  const placeMode = async (pricing, extraSelection, proofId, ref, extraDraft = {}) => {
    const customDraft = {...draft, pricing, ...extraDraft};
    const created = check(await api('supplier','POST',board,{draft:customDraft}),201).item;
    const sent = check(await api('supplier','POST',board+'/'+created.id+'/submit',version(created))).item;
    const item = check(await api('ops','POST',desk+'/'+created.id+'/decision',{...version(sent),...decision})).item;
    const input = {quantity: 2, optionIds: ['blue'], expectedVersion: item.approvedVersion, ...delivery, ...extraSelection};
    const {clientItemSubtotalMinor} = check(await api('client','POST',products+'/'+item.id+'/quote',input)).quote;
    const {cart} = check(await api('client','POST',products+'/'+item.id+'/cart',{...input,expectedClientItemSubtotalMinor:clientItemSubtotalMinor}),201);
    check(await api('client','PATCH','/me/carts/'+cart.id+'/lines/'+cart.lines[0].id,{artworkAttachments:[{kind:'file',fileId:'art'}]}));
    const placed = check(await api('client','POST','/me/carts/'+cart.id+'/checkout',{
      payment: {method: 'qr_manual', proofFileId: proofId, reference: ref},
    }),201);
    const orderId = placed.order.id;
    check(await api('ops','POST','/orders/'+orderId+'/payments/initial/confirm',{}));
    check(await api('ops','POST','/orders/'+orderId+'/transition',{
      state: 'supplier_assigned', qaChecklist: {artwork: true, spec: true, quantity: true, address: true},
    }));
    return {orderId, placed, supplier: check(await api('supplier','GET','/orders/'+orderId)).order, client: check(await api('client','GET','/orders/'+orderId)).order};
  };

  const table = await placeMode(
    {mode: 'table', cells: [{id: 'c1', size: 'A5', material: 'Matte', priceMinor: 1000}]},
    {cellId: 'c1'}, 'proof_table', 'TABLE-001',
  );
  assert.equal(table.supplier.productionItems[0].productSelection.cellId, 'c1');
  assert.equal(table.supplier.productionItems[0].productSelection.size, 'A5');
  assert.equal(table.supplier.productionItems[0].productSelection.material, 'Matte');
  assert.equal(table.supplier.productionItems[0].structuredSpec.size, 'A5');
  assert.equal(table.supplier.productionItems[0].structuredSpec.material, 'Matte');
  assert.equal(table.supplier.jobDetails.material, 'Matte');
  assert.equal(table.supplier.productionItems[0].agreedTerms, undefined);

  const pack = await placeMode({mode: 'pack', priceMinor: 5000, packQty: 100}, {}, 'proof_pack', 'PACK-001');
  assert.equal(pack.client.productionItems[0].productSelection.packQty, 100);
  assert.equal(pack.client.productionItems[0].packageQty, 100);

  const area = await placeMode(
    {mode: 'area', priceMinor: 2500, printerMaxWidthFeet: 10, minWidthMilli: 1000, minHeightMilli: 1000},
    {widthMilli: 4000, heightMilli: 6000}, 'proof_area', 'AREA-001',
  );
  assert.equal(area.supplier.productionItems[0].productSelection.widthMilli, 4000);
  assert.equal(area.supplier.productionItems[0].productSelection.heightMilli, 6000);
  assert.equal(area.supplier.productionItems[0].productSelection.unit, 'foot');
  assert.deepEqual(area.supplier.productionItems[0].measurement, {widthMilli: 4000, heightMilli: 6000, unit: 'ft'});

  // Choice-based Material group + length mode: no false missing-material alert to Operations.
  const length = await placeMode(
    {mode: 'length', priceMinor: 1500, unit: 'metre', minLengthMilli: 1000},
    {optionIds: ['vinyl'], lengthMilli: 2500}, 'proof_length', 'LENGTH-001',
    {groups: [{kind: 'spec', name: 'Material', options: [{id: 'vinyl', name: 'Vinyl', extraMinor: 0}]}]},
  );
  assert.equal(length.supplier.productionItems[0].productSelection.lengthMilli, 2500);
  assert.equal(length.supplier.productionItems[0].productSelection.unit, 'metre');
  assert.deepEqual(length.supplier.productionItems[0].measurement, {lengthMilli: 2500, unit: 'm'});
  assert.equal(length.supplier.jobDetails.material, 'Vinyl');
  const savedStore = await loadStore(db);
  for (const idWithMaterial of [table.orderId, length.orderId]) {
    assert.equal(
      savedStore.notifications.some(n => n.orderId === idWithMaterial && n.type === 'order_job_details_missing'),
      false,
      `unexpected missing-material alert for ${idWithMaterial}`,
    );
  }

  // Non-preview regular delivery cart must ignore caller-supplied productSelection and preserve stored costs.
  const regularCart = check(await api('client','POST','/me/carts',{fulfillmentMode: 'delivery', defaultDropoff: delivery.dropoff}),201).cart;
  const added = check(await api('client','POST','/me/carts/'+regularCart.id+'/lines',{
    catalogItemId: 'item_supplier', optionIds: [], quantity: 2,
    artworkAttachments: [{kind: 'file', fileId: 'art'}],
    structuredSpec: {
      size: 'A4',
      quoteRequestId: 'qreq_spoofed',
      productSelection: {productId: 'prod_spoofed', version: 1, name: 'Spoofed', mode: 'each', quantity: 2, choices: [{group: 'Size', name: 'Fake'}]},
    },
  }),201);
  assert.equal(added.cart.lines[0].structuredSpec.productSelection, undefined);
  assert.equal(added.cart.lines[0].structuredSpec.size, 'A4');
  const regularPlaced = check(await api('client','POST','/me/carts/'+regularCart.id+'/checkout',{
    payment: {method: 'qr_manual', proofFileId: 'proof_regular', reference: 'REG-001'},
  }),201);
  const regularOrder = check(await api('client','GET','/orders/'+regularPlaced.order.id)).order;
  assert.equal(regularOrder.productionItems[0].productSelection, undefined);
  assert.equal(regularOrder.productionItems[0].agreedTerms, undefined);
  assert.equal(regularOrder.productionItems[0].structuredSpec.size, 'A4');
  assert.deepEqual(regularOrder.productionItems[0].options, []);
  const storedRegular = (await loadStore(db)).orders.find(o => o.id === regularPlaced.order.id);
  assert.equal(storedRegular.supplierSubtotalMinor, 2000);
  assert.equal(regularOrder.totalMinor, storedRegular.totalMinor);
});

test('preview product counter pickup compares against confirmed productSelection quantity (25 shirts and pack 3x100) and fails closed on malformed counts', integration, async t => {
  const {api,db} = await setup(t, store => {
    store.files.push({...store.files.find(f => f.fileId === 'proof'), fileId: 'proof_pack_count', objectKey: 'private/proof_pack_count', references: []});
  });
  const toReady = async orderId => {
    check(await api('ops','POST','/orders/'+orderId+'/payments/initial/confirm',{}));
    check(await api('ops','POST','/orders/'+orderId+'/transition',{
      state: 'supplier_assigned', qaChecklist: {artwork: true, spec: true, quantity: true, address: true},
    }));
    await db.query("UPDATE orders SET state='ready_for_dispatch', rider_id=NULL WHERE id=$1",[orderId]);
    await db.query("UPDATE order_jobs SET rider_id=NULL WHERE order_id=$1",[orderId]);
  };
  const assignRider = async orderId => {
    await db.query("UPDATE orders SET state='rider_assigned', rider_id='rider' WHERE id=$1",[orderId]);
    await db.query("UPDATE order_jobs SET rider_id='rider' WHERE order_id=$1",[orderId]);
  };
  const finishOrder = async orderId => {
    await db.query("UPDATE orders SET state='completed' WHERE id=$1",[orderId]);
  };
  const checks = PICKUP_CHECK_CODES.map(code => ({code, passed: true}));

  // 1) Multi-piece (25 shirts): unassigned ready_for_dispatch offer has productionItems:[] yet accurate cargoSummary & pickupCountItems.
  const shirtDraft = {
    ...draft,
    name: 'Shirts',
    pricing: {mode: 'each', tiers: [{minQty: 1, priceMinor: 20000}]},
    groups: [
      {kind: 'spec', name: 'Size', options: [{id: 'size_2xl', name: '2XL', extraMinor: 1500}]},
      {kind: 'spec', name: 'Color', options: [{id: 'color_white', name: 'White', extraMinor: 0}]},
      {kind: 'addon', name: 'Finishing', options: [{id: 'print_back', name: 'Back print', extraMinor: 0}]},
    ],
  };
  const created = check(await api('supplier','POST',board,{draft:shirtDraft}),201).item;
  const submitted = check(await api('supplier','POST',board+'/'+created.id+'/submit',version(created))).item;
  const item = check(await api('ops','POST',desk+'/'+created.id+'/decision',{...version(submitted),...decision})).item;
  const input = {quantity: 25, optionIds: ['size_2xl','color_white','print_back'], expectedVersion: item.approvedVersion, ...delivery};
  const {clientItemSubtotalMinor} = check(await api('client','POST',products+'/'+item.id+'/quote',input)).quote;
  const {cart} = check(await api('client','POST',products+'/'+item.id+'/cart',{...input,expectedClientItemSubtotalMinor:clientItemSubtotalMinor}),201);
  check(await api('client','PATCH','/me/carts/'+cart.id+'/lines/'+cart.lines[0].id,{artworkAttachments:[{kind:'file',fileId:'art'}]}));
  const placed = check(await api('client','POST','/me/carts/'+cart.id+'/checkout',{
    payment: {method: 'qr_manual', proofFileId: 'proof', reference: 'SHIRT-25-001'},
  }),201);
  const orderId = placed.order.id;
  await toReady(orderId);

  const shirtOffer = check(await api('rider','GET','/dispatch/offers')).offers.find(o => o.id === orderId);
  assert.equal(shirtOffer.state, 'ready_for_dispatch');
  assert.deepEqual(shirtOffer.productionItems, []);
  const lineItemId = shirtOffer.pickupCountItems[0].lineItemId;
  assert.deepEqual(shirtOffer.cargoSummary, {
    lines: [{lineItemId, description: 'Shirts', quantity: 25}],
    totalQuantity: 25,
  });
  assert.deepEqual(shirtOffer.pickupCountItems, [{lineItemId, itemName: 'Shirts', expectedQuantity: 25}]);

  await assignRider(orderId);
  const riderOrder = check(await api('rider','GET','/orders/'+orderId)).order;
  const supplierOrder = check(await api('supplier','GET','/orders/'+orderId)).order;
  const opsOrder = check(await api('ops','GET','/orders/'+orderId)).order;
  const clientOrder = check(await api('client','GET','/orders/'+orderId)).order;
  for (const order of [riderOrder, supplierOrder, opsOrder]) {
    assert.deepEqual(order.pickupCountItems, [{lineItemId, itemName: 'Shirts', expectedQuantity: 25}]);
  }
  assert.equal(clientOrder.pickupCountItems, undefined);

  const wrong = check(await api('rider','POST','/dispatch/'+orderId+'/pickup-checklist',{
    checks, counts: [{lineItemId, countedQuantity: 1}],
  }),400);
  assert.equal(wrong.error, 'checklist_evidence_required');
  assert.deepEqual(wrong.failedCheckCodes, ['quantity_match']);

  const passed = check(await api('rider','POST','/dispatch/'+orderId+'/pickup-checklist',{
    checks, counts: [{lineItemId, countedQuantity: 25}],
  }),200);
  assert.equal(passed.order.pickupChecklist.status, 'inspected');
  assert.deepEqual(passed.order.pickupChecklist.counts, [{lineItemId, expectedQuantity: 25, countedQuantity: 25}]);
  await finishOrder(orderId);

  // 2) Pack mode (3 packs x 100 = 300 pieces): unassigned offer carries structured packageQty: 100 with productionItems:[].
  const packItem = await approved(api, {mode: 'pack', priceMinor: 5000, packQty: 100});
  const packInput = {quantity: 3, optionIds: ['blue'], expectedVersion: packItem.approvedVersion, ...delivery};
  const packQuote = check(await api('client','POST',products+'/'+packItem.id+'/quote',packInput)).quote;
  const packCart = check(await api('client','POST',products+'/'+packItem.id+'/cart',{...packInput,expectedClientItemSubtotalMinor:packQuote.clientItemSubtotalMinor}),201).cart;
  check(await api('client','PATCH','/me/carts/'+packCart.id+'/lines/'+packCart.lines[0].id,{artworkAttachments:[{kind:'file',fileId:'art'}]}));
  const packOrderId = check(await api('client','POST','/me/carts/'+packCart.id+'/checkout',{
    payment: {method: 'qr_manual', proofFileId: 'proof_pack_count', reference: 'PACK-300-001'},
  }),201).order.id;
  await toReady(packOrderId);
  const packOffer = check(await api('rider','GET','/dispatch/offers')).offers.find(o => o.id === packOrderId);
  assert.equal(packOffer.state, 'ready_for_dispatch');
  assert.deepEqual(packOffer.productionItems, []);
  const packLineId = packOffer.pickupCountItems[0].lineItemId;
  assert.deepEqual(packOffer.cargoSummary, {
    lines: [{lineItemId: packLineId, description: `${draft.name} (packs of 100)`, quantity: 3, packageQty: 100}],
    totalQuantity: 3,
  });
  assert.deepEqual(packOffer.pickupCountItems, [{lineItemId: packLineId, itemName: draft.name, expectedQuantity: 300}]);
  await assignRider(packOrderId);
  assert.deepEqual(check(await api('rider','POST','/dispatch/'+packOrderId+'/pickup-checklist',{
    checks, counts: [{lineItemId: packLineId, countedQuantity: 3}],
  }),400).failedCheckCodes, ['quantity_match']);
  assert.deepEqual(check(await api('rider','POST','/dispatch/'+packOrderId+'/pickup-checklist',{
    checks, counts: [{lineItemId: packLineId, countedQuantity: 300}],
  }),200).order.pickupChecklist.counts, [{lineItemId: packLineId, expectedQuantity: 300, countedQuantity: 300}]);
  await finishOrder(packOrderId);

  // 3) Malformed saved preview line (unassigned ready_for_dispatch offer): no fallback to whole_job 1, fails closed.
  await db.transaction(async () => {
    const store = await loadStore(db);
    const baseOrder = store.orders.find(o => o.id === orderId);
    const baseJob = store.orderJobs.find(j => j.orderId === orderId);
    const baseLine = store.orderLineItems.find(l => l.orderId === orderId);
    const badSpec = structuredClone(baseLine.structuredSpecSnapshot);
    badSpec.productSelection.quantity = 0;
    store.orders.push({
      ...structuredClone(baseOrder),
      id: 'ord_bad_count', state: 'ready_for_dispatch', riderId: null,
      dispatchOffer: undefined, dispatchOfferAttempts: undefined, riderAssignedAt: undefined, riderProgress: undefined,
      pickupChecklist: undefined, shopHandover: undefined, invoiceNumber: 'INV-BAD-001',
    });
    store.orderJobs.push({ ...structuredClone(baseJob), id: 'job_bad_count', orderId: 'ord_bad_count', state: 'ready_for_dispatch', riderId: null });
    store.orderLineItems.push({
      ...structuredClone(baseLine),
      id: 'oli_bad_count', orderId: 'ord_bad_count', jobId: 'job_bad_count',
      quantity: 1, structuredSpecSnapshot: badSpec, snapshotFinalized: true,
    });
    await saveStore(db, store);
  });
  const badOffer = check(await api('rider','GET','/dispatch/offers')).offers.find(o => o.id === 'ord_bad_count');
  assert.equal(badOffer.state, 'ready_for_dispatch');
  assert.deepEqual(badOffer.productionItems, []);
  assert.deepEqual(badOffer.cargoSummary, {
    lines: [{lineItemId: 'oli_bad_count', description: 'Shirts', quantity: null}],
    totalQuantity: null,
  });
  assert.equal(badOffer.pickupCountItems, null);
  await assignRider('ord_bad_count');
  assert.equal(check(await api('rider','GET','/orders/ord_bad_count')).order.pickupCountItems, null);
  const unavailable = check(await api('rider','POST','/dispatch/ord_bad_count/pickup-checklist',{
    checks, counts: [{lineItemId: 'oli_bad_count', countedQuantity: 25}],
  }),409);
  assert.equal(unavailable.error, 'pickup_count_unavailable');
  await finishOrder('ord_bad_count');

  // 4) Ordinary non-preview order (unassigned ready_for_dispatch) retains standard cargoSummary and pickupCountItems,
  // and regular per_package carries structured packageQty on cargoSummary.lines[].
  await db.query("UPDATE orders SET state='ready_for_dispatch', rider_id=NULL WHERE id='order'");
  await db.query("UPDATE order_jobs SET rider_id=NULL WHERE order_id='order'");
  const ordinaryOffer = check(await api('rider','GET','/dispatch/offers')).offers.find(o => o.id === 'order');
  assert.equal(ordinaryOffer.state, 'ready_for_dispatch');
  assert.deepEqual(ordinaryOffer.productionItems, []);
  assert.deepEqual(ordinaryOffer.cargoSummary, {
    lines: [{lineItemId: 'line', description: 'Standard flyer', quantity: 10}],
    totalQuantity: 10,
  });
  assert.deepEqual(ordinaryOffer.pickupCountItems, [{lineItemId: 'line', itemName: 'Standard flyer', expectedQuantity: 10}]);
  await finishOrder('order');

  await db.transaction(async () => {
    const store = await loadStore(db);
    const baseOrder = store.orders.find(o => o.id === 'order');
    const baseJob = store.orderJobs.find(j => j.orderId === 'order');
    const baseLine = store.orderLineItems.find(l => l.orderId === 'order');
    store.orders.push({
      ...structuredClone(baseOrder),
      id: 'ord_reg_pack', state: 'ready_for_dispatch', riderId: null,
      dispatchOffer: undefined, dispatchOfferAttempts: undefined, riderAssignedAt: undefined, riderProgress: undefined,
      pickupChecklist: undefined, shopHandover: undefined, invoiceNumber: 'INV-REG-PACK-001',
    });
    store.orderJobs.push({ ...structuredClone(baseJob), id: 'job_reg_pack', orderId: 'ord_reg_pack', state: 'ready_for_dispatch', riderId: null });
    store.orderLineItems.push({
      ...structuredClone(baseLine),
      id: 'oli_reg_pack', orderId: 'ord_reg_pack', jobId: 'job_reg_pack',
      pricingUnitSnapshot: 'per_package', packageQtySnapshot: 100, quantity: 10, snapshotFinalized: true,
    });
    await saveStore(db, store);
  });
  const regPackOffer = check(await api('rider','GET','/dispatch/offers')).offers.find(o => o.id === 'ord_reg_pack');
  assert.equal(regPackOffer.state, 'ready_for_dispatch');
  assert.deepEqual(regPackOffer.productionItems, []);
  assert.deepEqual(regPackOffer.cargoSummary, {
    lines: [{lineItemId: 'oli_reg_pack', description: 'Standard flyer', quantity: 10, packageQty: 100}],
    totalQuantity: 10,
  });
  assert.deepEqual(regPackOffer.pickupCountItems, [{lineItemId: 'oli_reg_pack', itemName: 'Standard flyer', expectedQuantity: 1000}]);
});

test('partial saves after needs_revision keep reviewer reason until resubmission without leaking or requeuing', integration, async t => {
  const {api} = await setup(t);
  // 1) Unpublished product sent back for revision.
  let item = check(await api('supplier','POST',board,{draft}),201).item;
  const path = board + '/' + item.id;
  const review = desk + '/' + item.id + '/decision';
  item = check(await api('supplier','POST',path+'/submit',version(item))).item;
  const firstReason = 'Replace the cover photo';
  item = check(await api('ops','POST',review,{...version(item),status:'needs_revision',reason:firstReason})).item;
  assert.equal(item.status,'needs_revision');
  assert.equal(item.reason,firstReason);

  // Partial/incomplete save keeps status needs_revision and reason across reopen, without requeuing or leaking.
  item = check(await api('supplier','PUT',path,{...version(item),draft:{...draft,description:''}})).item;
  assert.equal(item.status,'needs_revision');
  assert.equal(item.reason,firstReason);
  assert.equal(item.submitAction,'incomplete');
  assert.equal(check(await api('supplier','GET',path)).item.reason,firstReason);
  assert.equal(check(await api('supplier','GET',board)).items.find(r => r.id === item.id).reason,firstReason);
  assert.deepEqual(check(await api('ops','GET',desk)).items,[]);
  check(await api('ops','POST',review,{...version(item),...decision}),409);
  check(await api('client','GET',products+'/'+item.id),404);
  const unpubCopy = check(await api('supplier','POST',path+'/copy',{...version(item),name:'Unpub copy'}),201).item;
  assert.equal(unpubCopy.status,'draft');
  assert.equal(unpubCopy.reason,null);

  // Complete save still retains reason until actual resubmission; resubmission clears reason and blocks duplicate submit.
  item = check(await api('supplier','PUT',path,{...version(item),draft:{...draft,photoFileIds:['photo_supplier','sample']}})).item;
  assert.equal(item.status,'needs_revision');
  assert.equal(item.reason,firstReason);
  assert.equal(item.submitAction,'review');
  const submittedVersion = item.version;
  item = check(await api('supplier','POST',path+'/submit',version(item))).item;
  assert.equal(item.status,'pending');
  assert.equal(item.reason,null);
  check(await api('supplier','POST',path+'/submit',{expectedVersion:submittedVersion}),409);
  check(await api('supplier','POST',path+'/submit',version(item)),409);
  item = check(await api('ops','POST',review,{...version(item),...decision})).item;
  assert.equal(item.status,'approved');
  assert.equal(item.reason,null);
  const publishedVersion = item.approvedVersion;

  // 2) Previously approved product whose later edit gets needs_revision.
  item = check(await api('supplier','PUT',path,{...version(item),draft:{...item.approved,description:'Revised description'}})).item;
  assert.equal(item.status,'draft');
  assert.equal(item.reason,null);
  item = check(await api('supplier','POST',path+'/submit',version(item))).item;
  assert.equal(item.status,'pending');
  const secondReason = 'Clarify finish details';
  item = check(await api('ops','POST',review,{...version(item),status:'needs_revision',reason:secondReason})).item;
  assert.equal(item.status,'needs_revision');
  assert.equal(item.reason,secondReason);

  // Partial correction preserves reason, does not requeue, does not leak into published client view or copy.
  item = check(await api('supplier','PUT',path,{...version(item),draft:{...item.draft,prep:'Leave bleed'}})).item;
  assert.equal(item.status,'needs_revision');
  assert.equal(item.reason,secondReason);
  assert.equal(item.approvedVersion,publishedVersion);
  assert.equal(check(await api('supplier','GET',path)).item.reason,secondReason);
  assert.deepEqual(check(await api('ops','GET',desk)).items,[]);
  const publishedView = check(await api('client','GET',products+'/'+item.id)).item;
  assert.equal(publishedView.version,publishedVersion);
  assert.equal(publishedView.description,draft.description);
  assert.equal(publishedView.reason,undefined);
  assert.doesNotMatch(JSON.stringify(check(await api('client','GET',products+'?supplierId=supplier'))), /Clarify finish details/);
  const pubCopy = check(await api('supplier','POST',path+'/copy',{...version(item),name:'Approved copy'}),201).item;
  assert.equal(pubCopy.status,'draft');
  assert.equal(pubCopy.reason,null);
  assert.equal(pubCopy.approved,null);

  // Reverting to unchanged approved fields keeps reason until submit, then clears reason immediately while preserving approvedVersion.
  item = check(await api('supplier','PUT',path,{...version(item),draft:item.approved})).item;
  assert.equal(item.status,'needs_revision');
  assert.equal(item.reason,secondReason);
  assert.equal(item.submitAction,'immediate');
  const beforeImmediate = item.version;
  item = check(await api('supplier','POST',path+'/submit',version(item))).item;
  assert.equal(item.status,'approved');
  assert.equal(item.reason,null);
  assert.equal(item.approvedVersion,publishedVersion);
  check(await api('supplier','POST',path+'/submit',{expectedVersion:beforeImmediate}),409);
  check(await api('supplier','POST',path+'/submit',version(item)),409);
});

test('a big order of a shop product keeps its packs and choices from request to order after reload', integration, async t => {
  const {api, db} = await setup(t, store => { store.settings.hubPickupEnabled = true; });
  const item = await approved(api, {mode: 'pack', packQty: 50, priceMinor: 16000});
  const requests = '/me/order-flow/requests';
  const product = {productId: item.id, expectedVersion: item.approvedVersion, quantity: 20, optionIds: ['blue']};
  // This server runs on the real clock.
  const readyAt = new Date(Date.now() + 14 * 86400000).toISOString();
  const body = {target: 'admin', product, fileIds: ['art'], need: 'Event stickers', date: readyAt.slice(0, 10)};
  const post = (actor, path, input, key) => api(actor, 'POST', path, input, {key});
  check(await post('client', requests, {...body, product: {...product, quantity: 19}}), 409);
  check(await post('client', requests, {...body, product: {...product, priceMinor: 1}}), 400);
  check(await post('other', requests, body), 404);
  assert.deepEqual((await loadStore(db)).orderFlowRequests, []);

  const sent = await Promise.all(['one', 'two'].map(key => post('client', requests, body, key)));
  const [{deal}] = sent.map(response => check(response, 201));
  assert.equal(sent[1].body.deal.id, deal.id);
  let saved = await loadStore(db);
  assert.equal(saved.orderFlowRequests.length, 1);
  assert.equal(saved.orderFlowRequests[0].supplierId, null);
  assert.ok(saved.files.find(f => f.fileId === 'art').references.some(r => r.type === 'order_flow_request' && r.id === deal.id));
  const queue = '/ops/big-orders/' + deal.id;
  const {request} = check(await api('ops', 'GET', queue)).bigOrder;
  assert.deepEqual([request.quantity, request.productSelection.quantity, request.productSelection.packQty], [1000, 20, 50]);
  check(await api('admin', 'GET', queue), 404);
  check(await api('supplier', 'GET', '/supplier/order-flow/requests/' + deal.id), 404);

  check(await post('ops', queue + '/assign', {expectedVersion: 1}));
  const offer = check(await post('ops', '/ops/order-flow/requests/' + deal.id + '/reply', {expectedVersion: 1, action: 'offer',
    readyAt, supplierId: 'supplier', addressId: null, fileChecked: true, shopConfirmed: true}));
  assert.equal((await loadStore(db)).catalogItems.some(row => row.quoteRequestId), false);
  const path = requests + '/' + deal.id;
  const agree = {expectedVersion: 2, action: 'accept', offerId: offer.deal.events[0].id};
  const visibility = async paused => {
    const current = check(await api('supplier', 'GET', board + '/' + item.id)).item;
    check(await api('supplier', 'POST', board + '/' + item.id + '/visibility', {...version(current), paused}));
  };
  await visibility(true);
  assert.equal(check(await post('client', path + '/reply', agree), 409).error, 'product_stale');
  await visibility(false);
  check(await post('client', path + '/reply', agree));
  const pay = method => post('client', path + '/checkout', {expectedVersion: 3, payment: {method}}, 'pay-' + method);
  assert.equal(check(await pay('cash'), 409).error, 'payment_method_not_allowed');
  const {orderId} = check(await pay('qr'));
  assert.equal(check(await pay('qr')).orderId, orderId);

  saved = await loadStore(db);
  assert.equal(saved.orders.length, 2); // One is the fixture's own order.
  const order = saved.orders.find(row => row.id === orderId);
  assert.equal(order.supplierSubtotalMinor, 20 * (16000 + 25));
  assert.equal(order.bigOrder.requestId, deal.id);
  const line = saved.orderLineItems.find(row => row.orderId === orderId);
  assert.deepEqual(line.structuredSpecSnapshot.productSelection, request.productSelection);
  const listing = saved.catalogItems.find(row => row.id === line.sourceCatalogItemId);
  assert.equal(listing.quoteClientId, 'client');
  const shown = check(await api('client', 'GET', '/orders/' + orderId)).order.productionItems[0].productSelection;
  assert.deepEqual([shown.quantity, shown.packQty, shown.choices.map(c => c.name)], [20, 50, ['Blue']]);
  assert.deepEqual(check(await api('client', 'GET', '/me/quote-requests')).quoteRequests, []);
});
