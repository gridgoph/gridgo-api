import test from 'node:test';
import assert from 'node:assert/strict';
import {createDatabase} from '../src/database.js';
import {loadStore,saveStore,loadHotReadStore} from '../src/postgres-store.js';
import {setupVerification} from './fixtures/supplier-verification.js';
import {apiForTest} from './fixtures/reschedule-http.js';
import {id} from './fixtures/reschedule.js';
import {createPayoutMilestones} from '../src/operational-model.js';
import {shopMoneySettings} from '../src/shop-money-settings.js';
import {recordCounterCash,runShopSettlement,shopMoneyPaused} from '../src/shop-money.js';
const AT='2026-11-23T08:00:00.000Z';
test('missed-job release switch defaults off, is supplier-readable, and requires audited versioned Super Admin edits',{skip:!process.env.DATABASE_URL},async t=>{
 const db=createDatabase(process.env);t.after(()=>db.close());
 await setupVerification(db,s=>{s.settings.shopMoney={weeklyNettingEnabled:false,overduePauseEnabled:false};});
 const api=await apiForTest(t,{NODE_ENV:'production',CORS_ALLOWED_ORIGINS:'https://app.example.invalid',MINIO_PUBLIC_URL:'https://storage.example.invalid'});
 const read=await api('supplier','GET','/settings');assert.equal(read.status,200);
 assert.equal(read.body.settings.shopMoney.missedJobPauseEnabled,false);
 const version=read.body.version,reason='Reviewed missed-offer rollout';
 const body={expectedVersion:version,reason,shopMoney:{missedJobPauseEnabled:true}};
 for(const actor of ['ops','supplier','client'])assert.equal((await api(actor,'PATCH','/settings',body)).status,403);
 assert.equal((await api('admin','PATCH','/settings',{...body,expectedVersion:version-1})).body.error,'settings_version_conflict');
 assert.equal((await api('admin','PATCH','/settings',{...body,reason:''})).body.error,'settings_reason_required');
 assert.equal((await api('admin','PATCH','/settings',{...body,shopMoney:{missedJobPauseEnabled:'true'}})).body.error,'invalid_shop_money_settings');
 const enabled=await api('admin','PATCH','/settings',body);assert.equal(enabled.status,200,JSON.stringify(enabled.body));
 assert.equal(enabled.body.version,version+1);
 assert.equal(enabled.body.settings.shopMoney.missedJobPauseEnabled,true);
 assert.equal((await api('supplier','GET','/settings')).body.settings.shopMoney.missedJobPauseEnabled,true);
 assert.equal((await api('admin','PATCH','/settings',body)).body.error,'settings_version_conflict');
 const disabled=await api('admin','PATCH','/settings',{expectedVersion:enabled.body.version,reason:'Hold missed-offer rollout',shopMoney:{missedJobPauseEnabled:false}});
 assert.equal(disabled.status,200,JSON.stringify(disabled.body));
 assert.equal((await api('supplier','GET','/settings')).body.settings.shopMoney.missedJobPauseEnabled,false);
 const loaded=await loadStore(db),policy=loaded.settings.shopMoney;
 assert.equal(policy.missedJobPauseEnabled,false);
 assert.equal(policy.weeklyNettingEnabled,false);assert.equal(policy.overduePauseEnabled,false);
 const audits=loaded.auditLog.filter(e=>e.action==='settings.operational_update');assert.equal(audits.length,2);
 assert.equal(audits[0].actorId,'admin');assert.equal(audits[0].reason,reason);
 assert.equal(audits[0].detail.current.shopMoney.missedJobPauseEnabled,true);
 assert.equal(audits[1].detail.previous.shopMoney.missedJobPauseEnabled,true);
 assert.equal(audits[1].detail.current.shopMoney.missedJobPauseEnabled,false);
});
async function setup(db) {
 await setupVerification(db,s=>{
  s.approvalCases.find(c=>c.userId==='supplier').status='approved';
  const o=s.orders[0];Object.assign(o,{orderType:'express',state:'delivered',payoutPlanVersion:4,createdAt:'2026-11-22T00:00:00.000Z',commercialCommittedAt:'2026-11-22T00:00:00.000Z'});
  o.expressOrder={version:1,originalSupplierId:'supplier',pickupCode:'123456',printSettings:[],events:[]};
  o.payoutMilestones=createPayoutMilestones(o,{version:4});
  s.settings.shopMoney={...shopMoneySettings(),weeklyNettingEnabled:true,overduePauseEnabled:true,launchedAt:null};
  s.files.push({fileId:'fee-proof',ownerId:'supplier',purpose:'shop_payment_receipt',state:'ready',objectKey:'private/fee-proof',originalFilename:'receipt.png',size:100,declaredContentType:'image/png',detectedContentType:'image/png',createdAt:AT,references:[]});
  recordCounterCash(s,{id:'cash-example',supplierId:'supplier',clientServiceFeeMinor:15000},{amountMinor:25000,reason:'Counter handover'},{at:'2026-11-22T01:00:00.000Z',id});
  runShopSettlement(s,{at:AT,id});
 });
}
test('weekly net, private receipt, owner control and confirmation persist atomically with bounded overdue reads',{skip:!process.env.DATABASE_URL},async t=>{
 const db=createDatabase(process.env);t.after(()=>db.close());await setup(db);
 const api=await apiForTest(t),read=await api('supplier','GET','/me/shop-money');assert.equal(read.status,200,JSON.stringify(read.body));
 assert.equal(read.body.payGridgo.amountMinor,5000);assert.equal(read.body.balances.paused,true);
 assert.equal(shopMoneyPaused(await loadHotReadStore(db,'clerk_supplier','/auth/me/supplier'),'supplier'),true);
 const request=read.body.payGridgo.requestId,path=`/me/shop-money/payments/${request}/receipt`,body={amountMinor:5000,receiptFileId:'fee-proof',reference:'QR-EXAMPLE'};
 assert.equal((await api('other','POST',path,body, {headers:{'x-gridgo-role':'supplier','x-gridgo-shop-id':'supplier'}})).status,403);
 assert.equal((await api('client','GET','/files/fee-proof')).status,403);
 const submitted=await api('supplier','POST',path,body);assert.equal(submitted.status,200,JSON.stringify(submitted.body));
 assert.equal((await api('supplier','POST',path,body)).body.replayed,true);
 assert.equal((await api('ops','GET','/files/fee-proof')).status,200);
 assert.equal((await api('other','GET','/files/fee-proof',null,{headers:{'x-gridgo-role':'supplier','x-gridgo-shop-id':'supplier'}})).status,403);
 assert.equal((await api('ops','POST',`/ops/shop-money/payments/${request}/confirm`,{amountMinor:5000,reference:'QR-EXAMPLE',reason:'Receipt checked'})).status,200);
 assert.equal(shopMoneyPaused(await loadHotReadStore(db,'clerk_supplier','/auth/me/supplier'),'supplier'),false);
 const loaded=await loadStore(db);assert.ok(loaded.shopMoneyEvents.some(e=>e.kind==='payment_receipt'));
 assert.ok(loaded.notifications.some(n=>n.userId==='admin'&&n.type==='shop_money_receipt'));
 assert.equal(loaded.orders[0].payoutMilestones[0].amountMinor,10000);
 const before=(await db.query('SELECT count(*)::int AS n FROM shop_money_events')).rows[0].n;
 await assert.rejects(db.transaction(async()=>{const s=await loadStore(db);runShopSettlement(s,{at:'2026-11-30T08:00:00.000Z',id});await saveStore(db,s);throw new Error('abort');}),/abort/);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM shop_money_events')).rows[0].n,before);
});

test('overdue and missed-job gates cover ordinary acceptance and pre-matched handoff',{skip:!process.env.DATABASE_URL},async t=>{
 const db=createDatabase(process.env);t.after(()=>db.close());
 await setupVerification(db,s=>{
  s.approvalCases.find(c=>c.userId==='supplier').status='approved';
  const o=s.orders[0];o.state='supplier_assigned';
  o.shopAcceptance={supplierId:'supplier',assignedAt:new Date().toISOString(),deadlineAt:new Date(Date.now()+3600000).toISOString(),status:'pending'};
  s.supplierProfiles.find(p=>p.userId==='supplier').availability={missedJobPause:{active:true}};
 });
 const api=await apiForTest(t);
 const accepted=await api('supplier','POST','/orders/order/transition',{state:'supplier_accepted',supplierSubtotalMinor:10000});
 assert.equal(accepted.body.error,'shop_new_jobs_paused',JSON.stringify(accepted.body));
 await db.transaction(async()=>{const s=await loadStore(db);s.orders[0].state='approved_for_matching';await saveStore(db,s);});
 const assigned=await api('ops','POST','/orders/order/transition',{state:'supplier_assigned'});
 assert.equal(assigned.body.error,'shop_new_jobs_paused',JSON.stringify(assigned.body));
});
