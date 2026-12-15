import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,id,actors} from './fixtures/reschedule.js';
import {syncShopMoney,shopMoneyBalances,runShopSettlement,sweepShopMoney,routeShopMoney,clientPaymentSnapshot,shopMoneyPaused,recordCounterCash} from '../src/shop-money.js';
import {shopMoneySettings,validateShopMoneySettings,nextShopPayout} from '../src/shop-money-settings.js';
import {recordShopRecovery,verificationSummary,prepareVerificationPayout,completeVerificationPayout} from '../src/supplier-verification.js';
import {supplierMatchBlockersFor} from '../src/supplier-eligibility.js';
import {defaultOperationalSettings,deliverySplit,createPayoutMilestones,publicOrderFor} from '../src/operational-model.js';
const AT='2026-11-23T08:00:00.000Z',ctx={at:AT,id,actor:actors.ops};
function setup({amount=30000,bonus=false}={}) {
 const s=fixture(),o=s.orders[0];o.createdAt='2026-11-23T00:00:00.000Z';o.commercialCommittedAt=o.createdAt;
 o.supplierPlatformPayoutMinor=amount;o.supplierSubtotalMinor=amount;o.orderType='express';o.state='delivered';o.payoutPlanVersion=4;
 o.payoutMilestones=createPayoutMilestones(o,{version:4});o.payments.initial.amountMinor=amount;o.paymentAllocations=[{paymentCode:'initial',component:'supplier_principal',amountMinor:amount}];
 s.settings.shopMoney={...shopMoneySettings(),launchedAt:bonus?'2026-11-23T00:00:00.000Z':'2027-01-01T00:00:00.000Z'};
 s.files.push({fileId:'qr',ownerId:'supplier',purpose:'supplier_payout_qr',state:'ready',objectKey:'private/qr',references:[]});
 s.supplierPayoutAccounts=[{supplierId:'supplier',provider:'other',accountName:'Shop',qrFileId:'qr',version:1,updatedAt:AT}];
 return s;
}
const call=(store,path,body={},actor=actors.ops,at=AT,method='POST')=>routeShopMoney({req:{method,headers:{}},url:new URL(path,'http://api.test'),store,user:actor,readBody:async()=>body,now:()=>at,id});
function receipt(s){s.files.push({fileId:'receipt',ownerId:'ops',purpose:'payout_receipt',state:'ready',objectKey:'private/receipt',references:[]});}
const rowFor=run=>run.data.shops.find(s=>s.supplierId==='supplier');

test('a scheduled run keeps its amount when a later counter handover records fees',async()=>{
 const s=setup(),run=runShopSettlement(s,ctx),scheduled=structuredClone(run);
 const cash=structuredClone(s.orders[0]);Object.assign(cash,{id:'cash-after-run',paymentMethod:'counter_cash',clientPayment:{methods:['counter_cash']},supplierPlatformPayoutMinor:0,serviceFeeMinor:5000,totalMinor:35000});s.orders.push(cash);
 recordCounterCash(s,cash,{amountMinor:35000,reason:'Counter handover'},{...ctx,at:'2026-11-23T08:01:00.000Z'});
 const path=`/ops/shop-money/runs/${run.id}/shops/supplier/prepare`;
 const first=await call(s,path);assert.equal(first.body.transfer.data.netAmountMinor,30000);
 assert.equal((await call(s,path)).body.transfer.data.netAmountMinor,30000);
 assert.deepEqual(run,scheduled);assert.equal(shopMoneyBalances(s,'supplier',AT).owingMinor,5000);
});

test('ledger accrual, actual payouts, both balances and recovery offsets are idempotent',()=>{
 const s=setup();syncShopMoney(s,ctx);assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,30000);
 recordShopRecovery(s,'supplier','fault',5000,ctx,{debt:true});syncShopMoney(s,ctx);
 assert.equal(shopMoneyBalances(s,'supplier',AT).owingMinor,5000);
 const o=s.orders[0],p=prepareVerificationPayout(s,o,{...ctx,key:'stage:order:delivered',amountMinor:30000});assert.equal(p.netAmountMinor,25000);
 completeVerificationPayout(s,o,p,ctx);o.payoutMilestones[0].status='released';syncShopMoney(s,ctx);
 const before=s.shopMoneyLedger.length;syncShopMoney(s,ctx);assert.equal(s.shopMoneyLedger.length,before);
 assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,0);assert.equal(shopMoneyBalances(s,'supplier',AT).owingMinor,0);
 assert.equal(s.auditLog.filter(e=>e.action.startsWith('shop_money.')).length,s.shopMoneyLedger.length+s.shopMoneyEvents.length);
});
test('4 PM Manila business day, holiday, and configurable calendar',()=>{
 const s=setup();assert.equal(runShopSettlement(s,{...ctx,at:'2026-11-23T07:59:59Z'}),null);
 assert.equal(runShopSettlement(s,{...ctx,at:'2026-11-22T08:00:00Z'}),null);
 s.settings.shopMoney.holidays=['2026-11-23'];assert.equal(runShopSettlement(s,ctx),null);
 s.settings.shopMoney.extraBusinessDates=['2026-11-23'];assert.ok(runShopSettlement(s,ctx));
 assert.equal(nextShopPayout(s.settings,AT),'2026-11-24T08:00:00.000Z');
});
test('minimum and roll-over count the combined shop amount; retry never duplicates a run or notice',()=>{
 const s=setup({amount:9000});syncShopMoney(s,ctx);const run=runShopSettlement(s,ctx);
 assert.equal(rowFor(run).amountMinor,0);assert.equal(rowFor(run).rolloverMinor,9000);
 const notices=s.notifications.length;assert.equal(runShopSettlement(s,ctx),run);assert.equal(s.notifications.length,notices);
 const next=structuredClone(s.orders[0]);next.id='second';next.supplierPlatformPayoutMinor=5000;next.payoutMilestones[0].amountMinor=5000;next.paymentAllocations[0].amountMinor=5000;s.orders.push(next);
 syncShopMoney(s,ctx);const tomorrow=runShopSettlement(s,{...ctx,at:'2026-11-24T08:00:00Z'});
 assert.equal(rowFor(tomorrow).amountMinor,14000);assert.equal(rowFor(tomorrow).items.length,2);
});
test('launch bonus: 20%, seven days, cap per shop, per-job snapshot and legacy exclusion',()=>{
 const s=setup({amount:200000,bonus:true});syncShopMoney(s,ctx);assert.equal(s.orders[0].shopLaunchBonus.amountMinor,40000);
 for(const [name,date,amount] of [['two','2026-11-24',100000],['three','2026-11-25',100000],['late','2026-11-30',100000]]) {
  const o=structuredClone(s.orders[0]);o.id=name;o.createdAt=`${date}T00:00:00.000Z`;o.supplierPlatformPayoutMinor=amount;o.payoutMilestones[0].amountMinor=amount;s.orders.push(o);
 }
 syncShopMoney(s,ctx);assert.deepEqual(s.orders.map(o=>o.shopLaunchBonus.amountMinor),[40000,10000,0,0]);
 s.settings.shopMoney.bonusRateBps=5000;syncShopMoney(s,ctx);assert.equal(s.orders[0].shopLaunchBonus.amountMinor,40000);
 const old=setup();syncShopMoney(old,ctx);assert.equal(old.orders[0].shopLaunchBonus,undefined);
});
test('regular stages keep their gross split, proof and claim holds; verification cap is respected',()=>{
 const s=setup(),o=s.orders[0];o.orderType='regular';o.payoutPlanVersion=2;o.state='production';o.payoutMilestones=createPayoutMilestones(o,{version:2});
 const amounts=o.payoutMilestones.map(m=>m.amountMinor);syncShopMoney(s,ctx);
 assert.equal(rowFor(runShopSettlement(s,ctx)).amountMinor,0);
 assert.deepEqual(o.payoutMilestones.map(m=>m.amountMinor),amounts);
 const cap=setup();cap.approvalCases.find(c=>c.userId==='supplier').status='pending';cap.settings.supplierVerification={payoutCapMinor:20000,windowDays:30};
 syncShopMoney(cap,ctx);const row=rowFor(runShopSettlement(cap,ctx));assert.equal(row.amountMinor,0);assert.equal(row.held[0].reason,'verification_payout_cap');
 const hold=setup();hold.orders[0].payoutHold=true;assert.equal(rowFor(runShopSettlement(hold,ctx)).amountMinor,0);
});
test('daily transfer reservation, payment evidence, unknown status, idempotent paid retry',async()=>{
 const s=setup({bonus:true});syncShopMoney(s,ctx);const run=runShopSettlement(s,ctx);receipt(s);
 const path=`/ops/shop-money/runs/${run.id}/shops/supplier/prepare`;
 const prepared=await call(s,path);const transfer=prepared.body.transfer;assert.equal(transfer.data.netAmountMinor,36000);
 assert.equal((await call(s,path)).body.transfer.id,transfer.id);
 await assert.rejects(call(s,path,{},actors.admin),e=>e.code==='verification_payer_required');
 await call(s,`/ops/shop-money/transfers/${transfer.id}/unknown`,{reason:'Checking bank'});
 const pay={amountMinor:36000,reference:'REF-001',receiptFileId:'receipt',fundsSentConfirmed:true,paidAt:AT,reason:'Bank verified'};
 await call(s,`/ops/shop-money/transfers/${transfer.id}/confirm`,pay);
 assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,0);
 assert.equal((await call(s,`/ops/shop-money/transfers/${transfer.id}/confirm`,pay)).body.replayed,true);
 await assert.rejects(call(s,`/ops/shop-money/transfers/${transfer.id}/confirm`,{...pay,reference:'OTHER'}),e=>e.code==='transfer_reconciliation_required');
});
test('unverified bonus and stages share the cumulative cap',()=>{
 const s=setup({amount:30000,bonus:true});s.approvalCases.find(c=>c.userId==='supplier').status='pending';s.settings.supplierVerification.payoutCapMinor=32000;
 const row=rowFor(runShopSettlement(s,ctx));assert.equal(row.amountMinor,30000);assert.ok(row.held.some(i=>i.key==='bonus:order:supplier'&&i.reason==='verification_payout_cap'));
});
test('new deliveries default to 80%; existing snapshots stay at accepted rates',()=>{
 const s=setup();const old=structuredClone(s.orders[0]);assert.equal(defaultOperationalSettings().riderCommissionBps,8000);
 assert.deepEqual(deliverySplit(8900,defaultOperationalSettings().riderCommissionBps),{riderCommissionBps:8000,riderPayoutMinor:7120,platformDeliveryShareMinor:1780});
 s.settings.riderCommissionBps=8000;syncShopMoney(s,ctx);assert.equal(s.orders[0].riderCommissionBps,old.riderCommissionBps);
});
test('payment classification retains voucher + QR and cash facts',()=>{
 assert.deepEqual(clientPaymentSnapshot({voucherDiscountMinor:500}).methods,['in_app_qr','voucher']);
 assert.deepEqual(clientPaymentSnapshot({coversOrderTotal:true}).methods,['voucher']);
 assert.deepEqual(clientPaymentSnapshot({cash:{}}).methods,['cash_to_rider']);
 assert.deepEqual(clientPaymentSnapshot({paymentMethod:'counter_cash'}).methods,['counter_cash']);
});
test('Pay GRIDGO manual confirmation pauses new work at deadline, preserves jobs and immediately reopens',async()=>{
 const s=setup();s.orders=[];s.settings.paymentQrFileId='platform';
 await call(s,'/ops/shop-money/shops/supplier/policy',{expectedVersion:0,counterCashEnabled:true,reason:'Controlled rollout'},actors.admin,AT,'PATCH');
 recordShopRecovery(s,'supplier','counter',15000,ctx,{debt:true});syncShopMoney(s,ctx);const run=runShopSettlement(s,ctx);
 const request=s.shopMoneyEvents.find(e=>e.kind==='pay_request');assert.ok(request);assert.equal(rowFor(run).netMinor,-15000);
 assert.equal(shopMoneyPaused(s,'supplier','2026-11-23T09:59:59.000Z'),false);
 assert.equal(shopMoneyPaused(s,'supplier','2026-11-23T10:00:00.000Z'),true);
 const profile=s.supplierProfiles.find(p=>p.userId==='supplier');assert.ok(supplierMatchBlockersFor(s,'2026-11-23T10:00:00.000Z')('supplier',profile).includes('shop_payment_overdue'));
 sweepShopMoney(s,{...ctx,at:'2026-11-23T09:00:00.000Z'});const notices=s.notifications.length;sweepShopMoney(s,{...ctx,at:'2026-11-23T09:00:00.000Z'});assert.equal(s.notifications.length,notices);
 const body={amountMinor:15000,reference:'BANK001',reason:'Bank verified'};await call(s,`/ops/shop-money/payments/${request.id}/confirm`,body,actors.ops,'2026-11-23T10:01:00Z');
 assert.equal(shopMoneyPaused(s,'supplier','2026-11-23T10:01:00Z'),false);assert.equal(shopMoneyBalances(s,'supplier',AT).owingMinor,0);
 assert.equal((await call(s,`/ops/shop-money/payments/${request.id}/confirm`,body)).body.replayed,true);
});
test('owner and administrator money reads agree; staff denied; no client/rider bonus leak',async()=>{
 const s=setup({bonus:true});syncShopMoney(s,ctx);
 const mine=await call(s,'/me/shop-money',{},actors.supplier,AT,'GET'),admin=await call(s,'/ops/shop-money/shops/supplier',{},actors.ops,AT,'GET');
 assert.deepEqual(mine.body.balances,admin.body.balances);
 await assert.rejects(call(s,'/me/shop-money',{}, {...actors.supplier,shopRole:'staff'},AT,'GET'),e=>e.status===403);
 assert.equal(publicOrderFor(s.orders[0],actors.client,s).shopLaunchBonus,undefined);assert.equal(publicOrderFor(s.orders[0],actors.rider,s).shopLaunchBonus,undefined);
});
test('settings reject fractional money, invalid calendar/time, and unknown fields',()=>{
 for(const change of [{minimumMinor:1.5},{bonusRateBps:10001},{payDeadline:'15:00'},{holidays:['2026-02-30']},{businessWeekdays:[]},{unexpected:true}])assert.throws(()=>validateShopMoneySettings({shopMoney:change}));
});

test('full recovery offsets settle a stage without a transfer or invented receipt',async()=>{
 const s=setup();recordShopRecovery(s,'supplier','fault',30000,ctx,{debt:true});syncShopMoney(s,ctx);const run=runShopSettlement(s,ctx);
 const transfer=(await call(s,`/ops/shop-money/runs/${run.id}/shops/supplier/prepare`)).body.transfer;
 assert.equal(transfer.data.netAmountMinor,0);
 await call(s,`/ops/shop-money/transfers/${transfer.id}/confirm`,{amountMinor:0,offsetConfirmed:true,paidAt:AT,reason:'Full recovery offset'});
 assert.equal(s.orders[0].payoutMilestones[0].status,'released');assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,0);assert.equal(shopMoneyBalances(s,'supplier',AT).owingMinor,0);assert.equal(shopMoneyBalances(s,'supplier',AT).paidMinor,0);
});
test('counter cash stays off, collection is audited once, and launch-week platform share is waived',async()=>{
 const s=setup({bonus:true}),o=s.orders[0];o.paymentMethod='counter_cash';o.clientPayment=clientPaymentSnapshot(o);s.settings.paymentQrFileId='platform';
 const path='/ops/shop-money/shops/supplier/counter-cash',body={orderId:o.id,amountMinor:o.totalMinor,cashReceivedConfirmed:true,reason:'Counter collection'};
 await assert.rejects(call(s,path,body),e=>e.code==='counter_cash_disabled');
 s.approvalCases.find(c=>c.userId==='supplier').status='pending';
 await assert.rejects(call(s,'/ops/shop-money/shops/supplier/policy',{expectedVersion:0,counterCashEnabled:true,reason:'Controlled rollout'},actors.admin,AT,'PATCH'),e=>e.code==='cash_supplier_verification_required');
 s.approvalCases.find(c=>c.userId==='supplier').status='approved';
 await call(s,'/ops/shop-money/shops/supplier/policy',{expectedVersion:0,counterCashEnabled:true,reason:'Controlled rollout'},actors.admin,AT,'PATCH');
 const collected=await call(s,path,body);assert.equal(collected.body.collection.data.shareMinor,0);assert.equal((await call(s,path,body)).body.replayed,true);
 assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,6000);assert.equal(shopMoneyBalances(s,'supplier',AT).owingMinor,0);
});
test('daily preview cannot spend more principal than confirmed collection across multiple stages',()=>{
 const s=setup(),o=s.orders[0];o.orderType='regular';o.payoutPlanVersion=2;o.state='completed';o.payoutMilestones=createPayoutMilestones(o,{version:2});
 o.payoutMilestones.forEach(m=>m.pofFileIds=['proof']);o.paymentAllocations[0].amountMinor=22500;
 const run=runShopSettlement(s,ctx),row=rowFor(run);assert.equal(row.availableMinor,22500);assert.ok(row.held.some(i=>i.reason==='supplier_principal_not_collected'));
});
test('unpaid reviewed rematch reverses the old shop and starts the new beneficiary without resetting the first-order clock',()=>{
 const s=setup({bonus:true});syncShopMoney(s,ctx);assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,36000);
 const originalClock=s.shopMoneyEvents.find(e=>e.kind==='first_order'&&e.supplierId==='supplier').data.startedAt;
 s.orders[0].supplierId='replacement';syncShopMoney(s,ctx);
 assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,0);assert.equal(shopMoneyBalances(s,'replacement',AT).owedMinor,36000);
 syncShopMoney(s,ctx);assert.equal(shopMoneyBalances(s,'replacement',AT).owedMinor,36000);
 assert.equal(s.shopMoneyEvents.find(e=>e.kind==='first_order'&&e.supplierId==='supplier').data.startedAt,originalClock);
});
test('delivery and cheaper-shop adjustment refunds preserve unpaid principal in both balances',()=>{
 for(const disposition of ['delivery_adjustment','price_adjustment']) {
  const s=setup({amount:10000,bonus:true});syncShopMoney(s,ctx);
  s.refundSettlements.push({id:'adjustment',orderId:'order',sequence:1,disposition});syncShopMoney(s,ctx);
  assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,12000,disposition);
  assert.equal(shopMoneyBalances(s,'supplier',AT).owingMinor,0,disposition);
 }
});
test('fulfilled refund pays the retained launch bonus after the agreed shop remainder',async()=>{
 const s=setup({amount:90000,bonus:true});syncShopMoney(s,ctx);reprice(s,100000);const o=s.orders[0];
 o.state='completed';o.payoutMilestones.forEach(m=>m.status='superseded');
 s.refundSettlements.push({id:'terminal',orderId:'order',sequence:1,disposition:'fulfilled_with_refund',shopEntitlementMinor:50000});
 s.refundSupplierPayouts.push({id:'remainder',orderId:'order',settlementId:'terminal',supplierId:'supplier',status:'released',amountMinor:50000,releasedAt:AT,reference:'REMAINDER'});
 syncShopMoney(s,ctx);assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,20000);
 const held=structuredClone(s);held.orders[0].payoutHold=true;
 const heldRow=rowFor(runShopSettlement(held,ctx));assert.equal(heldRow.availableMinor,0);assert.ok(heldRow.held.some(i=>i.key==='bonus:order:supplier'&&i.reason==='payout_held'));
 const run=runShopSettlement(s,ctx);assert.equal(rowFor(run).availableMinor,20000);assert.equal(rowFor(run).items[0].key,'bonus:order:supplier');
 receipt(s);const transfer=(await call(s,`/ops/shop-money/runs/${run.id}/shops/supplier/prepare`)).body.transfer;
 await call(s,`/ops/shop-money/transfers/${transfer.id}/confirm`,{amountMinor:20000,reference:'BONUS-AFTER-REFUND',receiptFileId:'receipt',fundsSentConfirmed:true,paidAt:AT,reason:'Retained bonus'});
 assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,0);
 assert.equal(o.payoutMilestones[0].status,'superseded');
});
test('disabling future counter cash retains an issued overdue hold until payment',async()=>{
 const s=setup();s.orders=[];s.settings.paymentQrFileId='platform';
 await call(s,'/ops/shop-money/shops/supplier/policy',{expectedVersion:0,counterCashEnabled:true,reason:'Controlled rollout'},actors.admin,AT,'PATCH');
 recordShopRecovery(s,'supplier','counter-debt',15000,ctx,{debt:true});runShopSettlement(s,ctx);
 await call(s,'/ops/shop-money/shops/supplier/policy',{expectedVersion:1,counterCashEnabled:false,reason:'Stop future counter collections'},actors.admin,AT,'PATCH');
 assert.equal(shopMoneyPaused(s,'supplier','2026-11-23T10:01:00Z'),true);
 await call(s,'/ops/shop-money/shops/supplier/policy',{expectedVersion:2,counterCashEnabled:true,reason:'Re-enable future counter collections'},actors.admin,AT,'PATCH');
 assert.equal(shopMoneyPaused(s,'supplier','2026-11-23T10:01:00Z'),true,'re-enabling must retain the original issued deadline');
 const request=s.shopMoneyEvents.find(e=>e.kind==='pay_request');
 await call(s,`/ops/shop-money/payments/${request.id}/confirm`,{amountMinor:15000,reference:'CASH-DISABLED-RECEIPT',reason:'Bank verified'},actors.ops,'2026-11-23T10:01:00Z');
 assert.equal(shopMoneyPaused(s,'supplier','2026-11-23T10:01:00Z'),false);
});

function heldSettlementFixture(kind) {
 const s=setup({amount:100000,bonus:true});syncShopMoney(s,ctx);const o=s.orders[0];
 o.state='completed';o.payoutMilestones.forEach(m=>m.status='superseded');
 s.refundSettlements.push({id:'terminal',orderId:'order',sequence:1,disposition:'fulfilled_with_refund',shopEntitlementMinor:50000});
 s.refundSupplierPayouts.push({id:'remainder',orderId:'order',settlementId:'terminal',supplierId:'supplier',status:kind==='bonus'?'released':'pending',amountMinor:50000,releasedAt:kind==='bonus'?AT:undefined});
 return s;
}
const signupHolds=[
 ['shop_owner_claim_required',s=>{s.supplierSignups=[{supplierId:'supplier',steps:{eligibility:{registrantRole:'manager'}}}];s.shopMemberships=[];}],
 ['supplier_payout_paused',s=>{s.supplierPayoutPolicies=[{supplierId:'supplier',pausedUntil:'2026-11-24T08:00:00.000Z'}];}],
 ['supplier_payout_account_required',s=>{s.supplierSignups=[{supplierId:'supplier',steps:{eligibility:{registrantRole:'owner'}}}];}]
];
test('daily settlement previews preserve signup holds on remainders and retained bonuses',()=>{
 for(const kind of ['remainder','bonus'])for(const [reason,hold] of signupHolds) {
  const s=heldSettlementFixture(kind);hold(s);
  const row=rowFor(runShopSettlement(s,ctx));
  assert.equal(row.availableMinor,0,`${kind}: ${reason}`);
  assert.ok(row.held.some(item=>item.reason===reason),`${kind}: ${reason}`);
 }
});
test('daily transfer preparation rechecks signup holds after the settlement run was created',async()=>{
 for(const [reason,hold] of signupHolds) {
  const s=heldSettlementFixture('remainder'),run=runShopSettlement(s,ctx);
  assert.ok(rowFor(run).availableMinor>0);hold(s);
  await assert.rejects(call(s,`/ops/shop-money/runs/${run.id}/shops/supplier/prepare`),e=>e.code===reason);
  assert.equal(s.shopMoneyEvents.some(e=>e.kind==='transfer_reserved'),false);
 }
});

test('a timely report stops the 4 PM stage, bonus, reservation replay and late transfer', async () => {
  const s = setup({ bonus: true }), order = s.orders[0];
  order.heldPaymentVersion = 1;
  order.state = 'issue_window_open';
  const report = { orderId: order.id, status: 'open', createdAt: AT };
  s.issues.push(report);
  const held = rowFor(runShopSettlement(structuredClone(s), ctx));
  assert.equal(held.amountMinor, 0);
  assert.deepEqual(held.items, []);
  s.issues.pop();
  const run = runShopSettlement(s, ctx);
  assert.equal(rowFor(run).amountMinor, 36000);
  const path = `/ops/shop-money/runs/${run.id}/shops/supplier/prepare`;
  s.issues.push(report);
  await assert.rejects(call(s, path), { code: 'settlement_minimum_not_met' });
  s.issues.pop();
  const { transfer } = (await call(s, path)).body;
  receipt(s);
  s.issues.push(report);
  await assert.rejects(call(s, path), { code: 'payout_held' });
  const pay = { amountMinor: 36000, reference: 'TRANSFER', receiptFileId: 'receipt',
    fundsSentConfirmed: true, paidAt: AT, reason: 'Bank verified' };
  const confirm = `/ops/shop-money/transfers/${transfer.id}/confirm`;
  await assert.rejects(call(s, confirm, pay), { code: 'payout_held' });
  assert.equal(shopMoneyBalances(s, 'supplier', AT).paidMinor, 0);
  report.status = 'dismissed';
  assert.equal((await call(s, confirm, pay)).status, 200);
});

test('a report prevents a reserved debt offset and permits evidence of an earlier bank transfer', async () => {
  for (const offset of [true, false]) {
    const s = setup(), order = s.orders[0];
    order.heldPaymentVersion = 1;
    if (offset) recordShopRecovery(s, 'supplier', 'fault', 30000, ctx, { debt: true });
    syncShopMoney(s, ctx);
    const run = runShopSettlement(s, ctx);
    const { transfer } = (await call(s, `/ops/shop-money/runs/${run.id}/shops/supplier/prepare`)).body;
    receipt(s);
    s.issues.push({ orderId: order.id, status: 'open', createdAt: '2026-11-23T08:01:00.000Z' });
    const pay = offset ? { amountMinor: 0, offsetConfirmed: true } :
      { amountMinor: 30000, reference: 'EARLIER', receiptFileId: 'receipt', fundsSentConfirmed: true };
    const confirm = call(s, `/ops/shop-money/transfers/${transfer.id}/confirm`,
      { ...pay, paidAt: AT, reason: 'Check transfer' }, actors.ops, '2026-11-23T08:02:00.000Z');
    if (offset) {
      await assert.rejects(confirm, { code: 'payout_held' });
      assert.notEqual(order.payoutMilestones[0].status, 'released');
    } else {
      assert.equal((await confirm).status, 200);
      assert.equal(order.payoutMilestones[0].releasedAt, AT);
    }
  }
});

function reprice(store, amount) {
 const order=store.orders[0];
 order.supplierSubtotalMinor=order.supplierPlatformPayoutMinor=amount;
 order.payments.initial.amountMinor=order.paymentAllocations[0].amountMinor=amount;
 order.payoutMilestones[0].amountMinor=amount;
 syncShopMoney(store,ctx);
}

test('accepted shop pay before or after the award gives the same bonus, including counter cash',async()=>{
 for(const early of [false,true]) {
  const s=setup({amount:900,bonus:true}),o=s.orders[0];
  if(early)syncShopMoney(s,ctx);
  const original=structuredClone(s.shopMoneyLedger?.[0]);
  reprice(s,2000);
  o.clientPayment={methods:['counter_cash']};
  o.supplierPlatformPayoutMinor=0;
  recordCounterCash(s,o,{amountMinor:2500,reason:'Collected'},ctx);
  assert.equal(o.shopLaunchBonus.amountMinor,400);
  assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,400);
  assert.equal(syncShopMoney(s,ctx),false);
  if(early)assert.deepEqual(s.shopMoneyLedger[0],original);
  const {body}=await call(s,'/me/shop-money',{},actors.supplier,AT,'GET');
  assert.equal(body.jobs[0].bonus.amountMinor,400);
  assert.deepEqual(Object.values(body.earningsByDay),[400]);
  assert.deepEqual(s.shopMoneyLedger.filter(e=>e.kind==='bonus_adjustment').map(e=>e.owedDeltaMinor),early?[220]:[]);
  assert.deepEqual(body.history.filter(e=>e.kind==='bonus_award').map(e=>e.owedDeltaMinor),early?[180,220]:[400]);
  assert.equal(rowFor(runShopSettlement(s,ctx)).availableMinor,400);
 }
});

test('price decreases use the original rate and cap, and cancellation or rematch voids the net award once',()=>{
 for(const cancel of [true,false]) {
  const s=setup({amount:2000,bonus:true}),o=s.orders[0];
  syncShopMoney(s,ctx);
  Object.assign(s.settings.shopMoney,{bonusRateBps:5000,bonusDays:0,bonusCapMinor:10});
  reprice(s,903);
  assert.equal(o.shopLaunchBonus.amountMinor,181);
  assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,1084);
  if(cancel)o.state='cancelled';else o.supplierId='replacement';
  syncShopMoney(s,ctx);
  assert.equal(syncShopMoney(s,ctx),false);
  assert.equal(s.shopMoneyLedger.find(e=>e.kind==='bonus_void').owedDeltaMinor,-181);
  if(cancel)assert.equal(o.shopLaunchBonus.amountMinor,0);
  assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,0);
 }
});

test('adjustments share the lifetime cap without repricing siblings, legacy awards or late orders',()=>{
 const s=setup({amount:100000,bonus:true});
 const second=structuredClone(s.orders[0]);second.id='second';s.orders.push(second);
 syncShopMoney(s,ctx);
 reprice(s,200000);
 assert.deepEqual(s.orders.map(o=>o.shopLaunchBonus.amountMinor),[30000,20000]);
 const third=structuredClone(second);third.id='third';s.orders.push(third);
 syncShopMoney(s,ctx);assert.equal(third.shopLaunchBonus.amountMinor,0);
 const legacy=setup({amount:900,bonus:true});syncShopMoney(legacy,ctx);
 delete legacy.shopMoneyLedger.find(e=>e.kind==='bonus_award').data.shopPayMinor;
 reprice(legacy,2000);assert.equal(legacy.orders[0].shopLaunchBonus.amountMinor,180);
 const late=setup({bonus:true});late.shopMoneyEvents=[{supplierId:'supplier',kind:'first_order',data:{startedAt:'2026-11-16T00:00:00.000Z'}}];
 syncShopMoney(late,ctx);reprice(late,40000);
 assert.equal(late.orders[0].shopLaunchBonus.amountMinor,0);
});

test('an adjusted bonus is reserved, confirmed and frozen at the same centavo amount',async()=>{
 const s=setup({amount:20000,bonus:true}),o=s.orders[0];
 syncShopMoney(s,ctx);reprice(s,30003);receipt(s);
 const run=runShopSettlement(s,ctx);
 o.supplierPlatformPayoutMinor=25000;syncShopMoney(s,ctx);
 assert.equal(o.shopLaunchBonus.amountMinor,6001);
 const transfer=(await call(s,`/ops/shop-money/runs/${run.id}/shops/supplier/prepare`)).body.transfer;
 assert.equal(transfer.data.netAmountMinor,36004);
 o.supplierPlatformPayoutMinor=40000;syncShopMoney(s,ctx);
 assert.equal(o.shopLaunchBonus.amountMinor,6001);
 await call(s,`/ops/shop-money/transfers/${transfer.id}/confirm`,{amountMinor:36004,reference:'BONUS-ADJUSTED',
  receiptFileId:'receipt',fundsSentConfirmed:true,paidAt:AT,reason:'Bank verified'});
 o.supplierPlatformPayoutMinor=10000;syncShopMoney(s,ctx);
 assert.equal(o.shopLaunchBonus.amountMinor,6001);
 assert.equal(shopMoneyBalances(s,'supplier',AT).owedMinor,0);
 assert.equal(shopMoneyBalances(s,'supplier',AT).paidMinor,36004);
});
