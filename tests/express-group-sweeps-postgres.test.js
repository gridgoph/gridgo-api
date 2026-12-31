import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { sweepGroups } from '../src/express-groups.js';
import { expressGroupSweepNeeded, sweepExpressGroups } from '../src/express-group-sweeps.js';
import { fixture, AT, id } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';

const skip = !process.env.DATABASE_URL;
const later = ms => new Date(Date.parse(AT) + ms).toISOString();
function addGroup(store, patch = {}) {
  const group = { id: 'group', hostId: 'client', state: 'open', tokenHash: 'fixture', closesAt: later(900000),
    createdAt: AT, updatedAt: AT, fulfillmentMode: 'pickup', version: 1, ...patch };
  store.expressGroups.push(group);
  store.expressGroupMembers.push({ groupId: group.id, userId: 'client', active: true, files: [], joinedAt: AT, pushPending: [] });
  return group;
}
async function setup(t) {
  const database = createDatabase(process.env);
  t.after(() => database.close());
  await resetDatabase(database, 'TRUNCATE users, platform_settings RESTART IDENTITY CASCADE');
  const store = fixture(); addGroup(store);
  await database.transaction(() => saveStore(database, store));
  return database;
}
function guarded(database) {
  const queries = [];
  return { ...database, queries, query: async (sql, values) => {
    queries.push(sql);
    assert.doesNotMatch(sql, /\b(notifications|audit_log|location_pings|notification_push_outbox)\b/i);
    if (/\bSELECT\b/i.test(sql)) assert.match(sql, /\bWHERE\b/i);
    return database.query(sql, values);
  } };
}
async function legacyNeeded(database, at) {
  const trigger = await database.query(`SELECT 1 FROM express_groups WHERE state IN ('open','checkout_open','ordered')
    AND NOT EXISTS (SELECT 1 FROM order_removals r WHERE r.order_id=data->>'orderId')
    UNION ALL SELECT 1 FROM express_group_members m JOIN express_groups g ON g.id=m.group_id
    WHERE jsonb_array_length(COALESCE(m.data->'pushPending','[]'))>0
    AND NOT EXISTS (SELECT 1 FROM order_removals r WHERE r.order_id=g.data->>'orderId') LIMIT 1`);
  return !!trigger.rowCount && sweepGroups(await loadStore(database), { at, id });
}

test('idle open group never loads the full store or takes the domain lock', { skip }, async t => {
  const database = await setup(t), db = guarded(database);
  await sweepExpressGroups({ database: { ...db, transaction: () => assert.fail('idle domain lock') },
    load: () => assert.fail('full load'), save: () => assert.fail('idle save'), id, now: () => AT });
  assert.equal(await expressGroupSweepNeeded(db, later(599999)), false);
  assert.equal(await expressGroupSweepNeeded(db, later(600000)), true);
});

test('deadline, terminal state, refund and cross-group push decisions match the full graph', { skip }, async t => {
  const database = await setup(t);
  const variants = [
    {}, { group: { closesAt: later(300000) } }, { group: { closingNotifiedAt: AT } },
    { group: { state: 'checkout_open', payBy: AT } },
    { group: { state: 'ordered', orderId: 'order', lastOrderState: 'production' } },
    { group: { state: 'ordered', orderId: 'order', lastOrderState: 'ready_for_dispatch' } },
    { group: { state: 'completed', orderId: 'order', lastOrderState: 'production' }, pending: true },
    { pending: true }, { pending: true, cross: true }, { pending: true, cross: true, invalid: true },
    { group: { state: 'ordered', orderId: 'order', lastOrderState: 'production' }, decision: true },
    { group: { state: 'ordered', orderId: 'order', lastOrderState: 'cancelled' }, cancelled: true },
    { group: { state: 'cancelled', orderId: 'order', lastOrderState: 'cancelled' }, cancelled: true, pending: true },
    { group: { state: 'ordered', orderId: 'order', lastOrderState: 'cancelled' }, cancelled: true, existingRefund: true },
    { group: { state: 'ordered', orderId: 'order', lastOrderState: 'cancelled' }, cancelled: true, noMoney: true },
    { group: { state: 'ordered', orderId: 'order', lastOrderState: 'cancelled' }, cancelled: true, cash: true },
  ];
  for (const variant of variants) await database.transaction(async () => {
    const store = await loadStore(database), group = store.expressGroups[0], order = store.orders[0];
    Object.assign(group, variant.group);
    if (variant.decision) order.groupOrder = { id: group.id, shopDecision: { status: 'pending', deadlineAt: later(60000) } };
    if (variant.cancelled) {
      Object.assign(order, { state: 'cancelled', cancelledAt: AT, cancellationReason: 'Fixture cancellation', groupOrder: { id: group.id }, expressOrder: {} });
      if (variant.noMoney) for (const p of Object.values(order.payments)) p.status = 'not_submitted';
      if (variant.cash) order.cash = { mode: 'fixture' };
      if (variant.existingRefund) order.groupOrder.refundRequestId = 'existing';
    }
    if (variant.pending) store.expressGroupMembers[0].pushPending = [{ body: 'Pending fixture' }];
    if (variant.cross) {
      const other = addGroup(store, { id: 'other_group', state: 'completed', tokenHash: 'other' });
      Object.assign(store.expressGroupMembers.find(m => m.groupId === other.id), { active: false, lastPushAt: variant.invalid ? 'invalid' : AT });
    }
    await saveStore(database, store);
    for (const offset of [0, 59999, 60000, 599999, 600000, 900000, 1500000]) {
      const at = later(offset);
      assert.equal(await expressGroupSweepNeeded(guarded(database), at), await legacyNeeded(database, at), JSON.stringify({ variant, offset }));
    }
    database.markRollback();
  });
});

test('positive probe repeats policy under the original transaction and rolls back together', { skip }, async t => {
  const database = await setup(t); let loads = 0, saves = 0;
  await assert.rejects(sweepExpressGroups({ database, id, now: () => later(900000),
    load: async () => { loads++; assert.equal(database.inWriteTransaction(), true); return loadStore(database); },
    save: async store => { saves++; assert.equal(store.expressGroups[0].state, 'checkout_open');
      assert.ok(store.auditLog.some(a => a.action === 'express_group.checkout_opened'));
      await saveStore(database, store); throw new Error('rollback proof'); },
  }), /rollback proof/);
  assert.equal(loads, 1); assert.equal(saves, 1);
  assert.equal((await database.query('SELECT state FROM express_groups')).rows[0].state, 'open');
  assert.equal((await database.query('SELECT count(*)::int n FROM notifications')).rows[0].n, 0);
});

test('terminal-only groups preserve the old trigger and terminal work still runs when another group triggers it', { skip }, async t => {
  const database = await setup(t);
  await database.transaction(async () => {
    const store = await loadStore(database);
    Object.assign(store.expressGroups[0], { state: 'completed', orderId: 'order', lastOrderState: 'other_state' });
    await saveStore(database, store);
  });
  assert.equal(await expressGroupSweepNeeded(guarded(database), AT), false);
  await database.transaction(async () => {
    const store = await loadStore(database); addGroup(store, { id: 'trigger', tokenHash: 'trigger' }); await saveStore(database, store);
  });
  assert.equal(await expressGroupSweepNeeded(guarded(database), AT), true);
  assert.equal(await legacyNeeded(database, AT), true);
});

test('seek batches find work after 200 idle groups including the empty starting key', { skip }, async t => {
  const database = await setup(t);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.expressGroups = []; store.expressGroupMembers = [];
    for (let i = 0; i < 202; i++) addGroup(store, { id: i ? `group_${String(i).padStart(3, '0')}` : '', tokenHash: `batch_${i}`,
      ...(i === 201 ? { closesAt: AT } : {}) });
    await saveStore(database, store);
  });
  assert.equal(await expressGroupSweepNeeded(guarded(database), AT), true);
  await database.query("UPDATE express_groups SET closes_at=$1", [later(900000)]);
  assert.equal(await expressGroupSweepNeeded(guarded(database), AT), false);
});

test('a stale positive probe reloads and does not save after another writer resolves the work', { skip }, async t => {
  const database = await setup(t);
  let loaded = 0;
  const db = { ...database, transaction: async fn => {
    // Simulate a writer between the read-only probe and domain-lock acquisition.
    await database.query('UPDATE express_groups SET closes_at=$1', [later(1800000)]);
    return database.transaction(fn);
  } };
  await sweepExpressGroups({ database: db, id, now: () => later(900000),
    load: async () => { loaded++; assert.equal(database.inWriteTransaction(), true); return loadStore(database); },
    save: () => assert.fail('stale probe saved'),
  });
  assert.equal(loaded, 1);
});

test('removed parents and removed basket siblings cannot produce work or cooldown context', { skip }, async t => {
  const database = await setup(t);
  await database.transaction(async () => {
    const store = await loadStore(database);
    Object.assign(store.expressGroups[0], { orderId: 'order', closesAt: AT });
    store.expressGroupMembers[0].lastPushAt = AT;
    const other = structuredClone(store.orders[0]); other.id = 'other_order'; store.orders.push(other);
    for (const order of store.orders) {
      order.basketId = 'basket'; order.state = 'awaiting_initial_payment';
      order.payments.initial.status = 'not_submitted';
    }
    store.baskets.push({ id: 'basket', clientId: 'client', receiptOrderId: 'order', orderIds: ['order','other_order'], totalMinor:24000,
      fulfillmentMode:'delivery',deadline:later(900000),payment:{status:'not_submitted',method:'qr_manual'},createdAt:AT,updatedAt:AT });
    await saveStore(database, store);
  });
  // Immutable removal facts are inserted only into this private test fixture.
  await database.query("INSERT INTO order_removals(order_id,removed_by,removed_at,reason) VALUES('other_order','admin',$1,'Fixture removal')", [AT]);
  assert.equal(await expressGroupSweepNeeded(guarded(database), AT), await legacyNeeded(database, AT));
  assert.equal(await expressGroupSweepNeeded(guarded(database), AT), false);
  await database.transaction(async () => {
    const store=await loadStore(database); addGroup(store,{id:'visible',tokenHash:'visible'});
    store.expressGroupMembers.find(m=>m.groupId==='visible').pushPending=[{body:'Visible update'}];
    await saveStore(database,store);
  });
  assert.equal(await legacyNeeded(database,AT),true);
  assert.equal(await expressGroupSweepNeeded(guarded(database),AT),true,'hidden memberships must not throttle a visible push');
});

test('scoped query and returned-row budgets stay flat as unrelated history grows', { skip }, async t => {
  const database = await setup(t);
  async function budget() {
    let rows = 0, queries = 0;
    const db = guarded({ ...database, query: async (...args) => {
      const result = await database.query(...args); rows += result.rows.length; queries++; return result;
    } });
    assert.equal(await expressGroupSweepNeeded(db, AT), false);
    return { rows, queries };
  }
  const before = await budget();
  await database.query(`INSERT INTO notifications(id,user_id,type,created_at,position,data)
    SELECT 'history_'||i,'client','general',$1,i,'{}'::jsonb FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO audit_log(id,at,action,position,data)
    SELECT 'history_'||i,$1,'fixture.history',i,'{}'::jsonb FROM generate_series(1,2000) i`, [AT]);
  await database.query(`INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
    SELECT 'history_'||i,'order','rider',7,125,$1,i FROM generate_series(1,2000) i`, [AT]);
  assert.deepEqual(await budget(), before);
});

test('refund decision includes supplements, voucher funding, settlements and existing requests', { skip }, async t => {
  const database = await setup(t);
  for (const source of ['none','supplement','voucher','pin','active_request','past_cancellation','settled_voucher','review']) {
    await database.transaction(async () => {
      const store = await loadStore(database), order = structuredClone(store.orders[0]);
      order.id = 'refund_order'; order.commercialCommittedAt = null; order.payoutMilestones = []; store.orders.push(order);
      Object.assign(store.expressGroups[0], { state:'ordered', orderId:order.id, lastOrderState:'cancelled' });
      Object.assign(order, { state:'cancelled', cancelledAt:AT, cancellationReason:'Fixture cancellation',groupOrder:{id:'group'},expressOrder:{} });
      for (const payment of Object.values(order.payments)) { payment.amountMinor=0; payment.status='confirmed'; }
      for (const allocation of order.paymentAllocations) {
        allocation.gridgoFundedMinor = source.includes('voucher') ? allocation.amountMinor : 0;
        allocation.amountMinor=0;
      }
      if(source.includes('voucher')) {
        Object.assign(order, { supplierSubtotalMinor:0,subtotalMinor:0,deliveryFeeMinor:0,totalMinor:0,onlineDueMinor:0,supplierPlatformPayoutMinor:0,
          voucher:{id:'fixture',fundedBy:'GRIDGO'},voucherDiscountMinor:1000,voucherServiceFeeMinor:1000,voucherDeliveryMinor:0 });
        for(const a of order.paymentAllocations) a.gridgoFundedMinor=a.component==='service_fee'?1000:0;
      }
      if(source==='pin') order.deliveryPin={change:{status:'applied',payment:{amountMinor:100}}};
      if(source==='review') { store.users.find(u=>u.id==='client').reviewData=true; order.supplierId=null; }
      await saveStore(database,store);
      if(source==='supplement') {
        await database.query(`INSERT INTO order_change_requests(id,order_id,supplier_id,status,version,extra_principal_minor,fee_minor,total_minor,created_at,data)
          VALUES('change','refund_order','supplier','applied',1,100,10,110,$1,'{}')`,[AT]);
        await database.query(`INSERT INTO order_change_payments(id,order_id,change_id,principal_minor,fee_minor,amount_minor,reference,proof_file_id,confirmed_by,created_at)
          VALUES('supplement','refund_order','change',100,10,110,'FIXTURE','photo_supplier','ops',$1)`,[AT]);
      }
      if(['active_request','past_cancellation','settled_voucher'].includes(source)) {
        await database.query(`INSERT INTO refund_requests(id,order_id,client_id,policy_version,status,version,kind,reason,before_production,late,order_state_at_filing,created_at,updated_at)
          VALUES('refund','refund_order','client','available_funds_v1',$1,1,$2,'Fixture',true,false,'cancelled',$3,$3)`,
        [source==='active_request'?'requested':'paid',source==='past_cancellation'?'cancellation':'complaint',AT]);
      }
      if(source==='settled_voucher') await database.query(`INSERT INTO refund_settlements(id,request_id,order_id,sequence,created_by,created_at,reason,shop_agreement,delivery_evidence,disposition,shop_entitlement_minor,rider_entitlement_minor,principal_minor,fee_minor,delivery_minor,platform_delivery_minor,total_minor,snapshot)
        VALUES('settlement','refund','refund_order',1,'ops',$1,'Fixture','','','cancelled',0,0,0,0,0,0,0,'{"noCashSettlement":true}')`,[AT]);
      const expected = ['supplement','voucher','pin'].includes(source);
      assert.equal(await legacyNeeded(database,AT),expected,source);
      assert.equal(await expressGroupSweepNeeded(guarded(database),AT),expected,source);
      database.markRollback();
    });
  }
});

test('cooldown visibility uses selected parents instead of scanning retained groups', { skip }, async t => {
  const database = await setup(t);
  await database.query("UPDATE express_group_members SET data=$1 WHERE group_id='group'",[{lastPushAt:AT,pushPending:[{body:'Fixture pending'}]}]);
  await database.query(`INSERT INTO express_groups(id,host_id,state,token_hash,closes_at,created_at,updated_at,data)
    SELECT 'retained_'||i,'other','completed','retained_'||i,$1,$1,$1,'{}' FROM generate_series(1,20000) i`,[AT]);
  await database.query(`INSERT INTO express_group_members(group_id,user_id,active,joined_at,data)
    SELECT 'retained_'||i,CASE WHEN i<=200 THEN 'client' ELSE 'other' END,false,$1,'{}' FROM generate_series(1,20000) i`,[AT]);
  await database.query('ANALYZE express_groups'); await database.query('ANALYZE express_group_members');
  const plans=[];
  const db={...database,query:async(sql,values)=>{
    if(sql.includes('WHERE user_id=ANY')||sql.includes('SELECT id FROM express_groups WHERE id=ANY'))
      plans.push((await database.query('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,values)).rows[0]['QUERY PLAN'][0].Plan);
    return database.query(sql,values);
  }};
  assert.equal(await expressGroupSweepNeeded(db,AT),false);
  function inspect(node) {
    if(node['Relation Name']==='express_groups') assert.ok(
      (node['Actual Rows']+(node['Rows Removed by Filter']||0))*node['Actual Loops']<=500,
      'cooldown visibility scanned unrelated group history');
    for(const child of node.Plans||[])inspect(child);
  }
  assert.ok(plans.length); for(const plan of plans)inspect(plan);
});

test('positive scoped decisions persist exactly the legacy group, inbox and audit rows', { skip }, async t => {
  const database = await setup(t);
  for (const at of [later(600000),later(900000)]) {
    async function outcome(scoped) {
      return database.transaction(async()=>{
        // PostgreSQL sequences are not rolled back with the synthetic save.
        await database.query("SELECT setval(pg_get_serial_sequence('notifications','sequence'),1,false)");
        let sequence=0; const createId=prefix=>`${prefix}_${++sequence}`;
        if(scoped) await sweepExpressGroups({database,load:()=>loadStore(database),save:store=>saveStore(database,store),id:createId,now:()=>at});
        else {const store=await loadStore(database);if(sweepGroups(store,{id:createId,at}))await saveStore(database,store);}
        const rows={};
        for(const table of ['express_groups','express_group_members','notifications','audit_log','orders','refund_requests','refund_events'])
          rows[table]=(await database.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;
        database.markRollback(); return rows;
      });
    }
    assert.deepEqual(await outcome(true),await outcome(false),at);
  }
});

test('the group deadline leaves oversized preview files editable only until the payment deadline', { skip }, async t => {
  const database = await setup(t);
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.settings.designPreview = { enabled: true };
    store.expressGroups[0].amounts = [{ userId: 'client', pageCount: 1000, fileCount: 1 }];
    await saveStore(database, store);
    await database.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true)");
  });
  const sweep = at => sweepExpressGroups({ database, id, now: () => at,
    load: () => loadStore(database), save: store => saveStore(database, store) });
  await sweep(later(900000));
  const [g] = (await loadStore(database)).expressGroups;
  assert.equal(g.state, 'open');
  assert.equal(g.payBy, later(1500000));
  assert.equal(g.closesAt, g.payBy);
  assert.equal(await expressGroupSweepNeeded(database, later(900001)), false);
  await sweep(g.payBy);
  assert.equal((await loadStore(database)).expressGroups[0].state, 'cancelled');
});
