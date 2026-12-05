import test from 'node:test';
import assert from 'node:assert/strict';
import {createDatabase} from '../src/database.js';
import {loadStore,saveStore,loadHotReadStore,readFileRecord,saveArtworkPreviewPage} from '../src/postgres-store.js';
import {resetDatabase} from './fixtures/reset-database.js';
import {fixture,actors,AT} from './fixtures/reschedule.js';
import {apiForTest} from './fixtures/reschedule-http.js';
import {ensureExpressPreview} from '../src/express-print.js';
import {publicOrderFor} from '../src/operational-model.js';
import {createArtworkPreviews,previewObjectKey} from '../src/artwork-preview.js';
import {authorizeFileRead} from '../src/attachments.js';
import {createFileRetention} from '../src/file-retention.js';

const skip=!process.env.DATABASE_URL;
async function setup(db) {
 await resetDatabase(db,'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
 const store=fixture(),order=store.orders[0];
 order.orderType='express';order.fileCheck={status:'passed'};
 order.expressOrder={version:1,originalSupplierId:'supplier',pickupCode:'123456',events:[],printSettings:[]};
 const input={fileId:'source',paper:'a4',colourMode:'choose',colourPages:'4',pageRange:'2,4',orientation:'landscape',sides:'one',layout:'fit_to_paper'};
 const source={fileId:'source',ownerId:'client',purpose:'artwork',state:'ready',objectKey:'private/source.pdf',originalFilename:'source.pdf',
  size:100,declaredContentType:'application/pdf',detectedContentType:'application/pdf',detected:{pageCount:4},references:[],createdAt:AT};
 store.files.push(source);
 const job=ensureExpressPreview(store,source,input,'documents',AT);
 Object.assign(job.analysis,{status:'ready',outputFileId:'prepared',completedAt:AT,pages:[
  {page:2,outputPage:1,printColour:'bw',strongColourBps:5000},
  {page:4,outputPage:2,printColour:'colour',strongColourBps:5000},
 ]});
 const prepared={...source,fileId:'prepared',objectKey:'private/prepared.pdf',detected:{pageCount:2},
  expressRendering:{key:job.key,sourceFileId:'source',request:job.request},
  preview:{status:'ready',size:100,version:1},previewPages:{2:{status:'ready',size:100,version:1}},
  references:[{type:'order',id:order.id,field:'line:line:artwork'}]};
 store.files.push(prepared);
 order.artworkFileIds=['prepared'];store.orderLineItems[0].artworkFileId='prepared';
 store.supplierShopMedia=[{supplierId:'supplier',slot:'logo',fileId:'logo',updatedAt:AT}];
 store.files.push({...source,fileId:'logo',objectKey:'private/logo.png',ownerId:'supplier',purpose:'supplier_shop_image',
  declaredContentType:'image/png',detectedContentType:'image/png',detected:{},references:[{type:'supplier_shop_media',id:'supplier',field:'logo'}]});
 await db.transaction(()=>saveStore(db,store));
 return {store,input,prepared};
}

test('Express preview page paths, scoped order shop identity, and private signed reads survive PostgreSQL', {skip},async t=>{
 const db=createDatabase(process.env);t.after(()=>db.close());
 const {input}=await setup(db);
 const full=await loadStore(db);
 for(const path of ['/orders','/orders/order']) {
  const scoped=await loadHotReadStore(db,'clerk_client',path);
  const actual=publicOrderFor(scoped.orders.find(o=>o.id==='order'),actors.client,scoped);
  assert.deepEqual(actual,publicOrderFor(full.orders[0],actors.client,full));
  assert.equal(actual.shopName,full.supplierProfiles[0].shopName);
  assert.deepEqual(actual.logo,{fileId:'logo',url:'/catalog/media/logo'});
  assert.equal(actual.artworkPreviews[0].pages[1].downloadUrlPath,'/files/prepared/preview-url?page=2');
 }
 const api=await apiForTest(t);
 const preview=await api('client','POST','/express/preview',{files:[input]});
 assert.equal(preview.status,200,JSON.stringify(preview.body));
 assert.deepEqual(preview.body.files[0].pages.map(p=>[p.page,p.outputPage,p.preview.downloadUrlPath]),[
  [2,1,'/files/prepared/preview-url?page=1'],[4,2,'/files/prepared/preview-url?page=2'],
 ]);
 const detail=await api('client','GET','/orders/order');
 assert.equal(detail.status,200);assert.equal(detail.body.order.logo.fileId,'logo');
 assert.match(detail.body.order.logo.downloadUrl,/X-Amz-Signature=/);
 const list=await api('client','GET','/orders');
 assert.equal(list.body.orders[0].shopName,detail.body.order.shopName);
 assert.match(list.body.orders[0].logo.downloadUrl,/X-Amz-Signature=/);
 for(const actor of ['client','supplier','ops','admin']) {
  const result=await api(actor,'GET','/files/prepared/preview-url?page=2',undefined,{waitForStorage:true});
  assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.page,2);
  assert.match(result.body.url,/preview-v1.page-2.png/);
  assert.match(result.headers.get('cache-control'),/private, no-store/);
 }
 for(const actor of [null,'other','replacement'])assert.ok([401,403].includes((await api(actor,'GET','/files/prepared/preview-url?page=2')).status));
 for(const page of ['0','3','201','-1','1.5','2e0','abc','']) {
  const result=await api('client','GET',`/files/prepared/preview-url?page=${page}`);
  assert.equal(result.status,400,JSON.stringify(result.body));assert.equal(result.body.error,'invalid_preview_page');
 }
 const legacy=await api('client','GET','/files/prepared/preview-url');
 assert.equal(legacy.status,200);assert.equal(legacy.body.page,1);
 assert.match(legacy.body.url,/preview-v1.png/);
 await db.query("UPDATE orders SET rider_id='rider' WHERE id='order'");
 await db.query("UPDATE order_jobs SET rider_id='rider' WHERE order_id='order'");
 assert.equal((await api('rider','GET','/files/prepared/preview-url?page=2')).status,403);
});

test('deletion during later-page conversion never recreates cached bytes, and holds protect every page', {skip},async t=>{
 const db=createDatabase(process.env);t.after(()=>db.close());
 await setup(db);
 await db.query("UPDATE files SET data=data-'previewPages' WHERE file_id='prepared'");
 const objects=new Set(['private/prepared.pdf',previewObjectKey('private/prepared.pdf'),previewObjectKey('private/prepared.pdf',2)]);
 let started,release;
 const rendering=new Promise(r=>{started=r;}),rendered=new Promise(r=>{release=r;});
 const load=()=>loadStore(db),save=store=>saveStore(db,store);
 const storage={deleteObject:async key=>objects.delete(key),putObject:async({key})=>objects.add(key)};
 const retention=createFileRetention({database:db,load,save,storage,id:()=>`audit-${objects.size}`});
 await db.query("INSERT INTO claims(id,order_id,status,created_at,updated_at,position,data) VALUES ('hold','order','open',$1,$1,1,'{}')",[AT]);
 await assert.rejects(retention.deleteEarly('prepared',actors.admin,'Test deletion'),{code:'file_retention_hold'});
 assert.equal(objects.size,3);
 await db.query("DELETE FROM claims WHERE id='hold'");
 const previews=createArtworkPreviews({database:db,readFile:(id,opts)=>readFileRecord(db,id,opts),savePage:(...args)=>saveArtworkPreviewPage(db,...args),storage,render:async()=>{started();await rendered;return Buffer.from('png');}});
 const resolving=previews.resolve('prepared',{page:2,loadRead:()=>loadHotReadStore(db,'clerk_client','/files/prepared/preview-url'),
  sourcePath:'/unused-test-render-input',authorize:(store,file)=>authorizeFileRead(actors.client,store,file)});
 const refused=assert.rejects(resolving,{code:'file_not_found'});
 await rendering;
 await retention.deleteEarly('prepared',actors.admin,'Test deletion');release();await refused;
 assert.equal(objects.size,0);
 assert.equal((await load()).files.find(f=>f.fileId==='prepared').state,'deleted');
});
