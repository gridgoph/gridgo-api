import test from 'node:test';
import assert from 'node:assert/strict';
import { notifyOrderParties } from '../src/client-order-notifications.js';
import { deriveDomainEvents } from '../src/domain-events.js';
import { enqueueNotificationPushes, deviceAcceptsNotification, pushedNotification } from '../src/push-outbox.js';
import { notificationVisible, takeQueuedInvalidates } from '../src/notifications.js';
import { pushMessageFor } from '../src/push.js';

function fixture() {
  const ids = ['idle', 'busy', 'pending', 'suspended', 'removed', 'no_device', 'other_app'];
  return {
    users: ids.map(id => ({id, role: 'client', accountStatus: id === 'removed' ? 'removed' : 'active'})),
    userRoleMemberships: ids.map(userId => ({userId, role: 'rider'})),
    approvalCases: ids.map(userId => ({userId, kind:'rider', status: ['pending','suspended'].includes(userId) ? userId : 'approved'})),
    orders: [
      {id:'job',state:'ready_for_dispatch',fulfillmentMode:'delivery',timeline:[], dispatchOffer:{id:'current',status:'offered',riderId:'idle',expiresAt:new Date(Date.now()+30000).toISOString()}},
      {id:'trip',state:'rider_assigned',riderId:'busy'},
    ],
    deviceTokens: ids.filter(id => id !== 'no_device').map(userId => ({id:`device_${userId}`,userId,platform:'android',appRole:userId === 'other_app' ? 'client' : 'rider',token:'registered'})),
    notifications: [],
  };
}
let sequence = 0;
const options = {createId: () => `n${++sequence}`, at:'2026-10-06T00:00:00Z'};
const offers = s => s.notifications.filter(n => n.type === 'dispatch_available');

test('only the exclusively offered approved rider with a claimed rider device enters the push outbox', async () => {
  const s = fixture();
  s.deviceTokens.push({id:'anonymous',userId:null,platform:'android'});
  notifyOrderParties(s, s.orders[0], options);
  assert.deepEqual(offers(s).map(n => n.userId), ['idle']);
  const queued = [];
  await enqueueNotificationPushes({query:async (sql,args) => {if (sql.startsWith('SELECT')) return {rows:[]}; queued.push(args);return {rowCount:1};}}, s, offers(s));
  assert.deepEqual(queued.map(row => row.slice(1)), [['device_idle','idle']]);
});

test('active trip states do not introduce eligibility or notification filters', () => {
  for (const state of ['rider_assigned','picked_up','out_for_delivery','delivered','awaiting_collection','completed','cancelled']) {
    const s=fixture();s.orders[1].state=state;s.orders[0].dispatchOffer.riderId='busy';
    notifyOrderParties(s,s.orders[0],options);
    assert.equal(offers(s).some(n=>n.userId==='busy'), true, state);
  }
});

test('a retry, real re-offer, or deleted inbox row never alerts the same rider twice', () => {
  const s=fixture();const job=s.orders[0];
  notifyOrderParties(s,job,options);
  offers(s)[0].deletedAt=options.at;
  job.timeline.push({state:'rider_assigned',at:options.at},{state:'ready_for_dispatch',at:'2026-10-06T01:00:00Z'});
  notifyOrderParties(s,job,options);
  assert.equal(offers(s).filter(n=>n.userId==='idle').length,1);
  // Migration-era occurrences also deduplicate against the new per-job key.
  offers(s)[0].occurrenceKey='legacy-occurrence';
  notifyOrderParties(s,job,options);
  assert.equal(offers(s).filter(n=>n.userId==='idle').length,1);
});

test('held, assigned, and contained pickup jobs are not offered; release of a hold alerts once', () => {
  for (const patch of [{riderId:'busy'},{shopRecovery:{status:'awaiting_client'}},{fulfillmentMode:'pickup',paymentPlan:'pickup_full_online'}]) {
    const s=fixture();Object.assign(s.orders[0],patch);
    notifyOrderParties(s,s.orders[0],options);
    assert.equal(offers(s).length,0);
  }
  const before=fixture();before.orders[0].shopRecovery={status:'awaiting_client'};
  const after=structuredClone(before);after.orders[0].shopRecovery.status='accepted';
  deriveDomainEvents(after,before,options);
  assert.equal(offers(after).filter(n=>n.userId==='idle').length,1);
  deriveDomainEvents(after,before,options);
  assert.equal(offers(after).filter(n=>n.userId==='idle').length,1);
});

test('queued alerts follow the exclusive offer and job holds, regardless of active trips', () => {
  const s=fixture();notifyOrderParties(s,s.orders[0],options);
  const n=offers(s)[0], device=s.deviceTokens[0];
  assert.equal(deviceAcceptsNotification(s,device,n),true);
  s.orders[1].riderId='idle';
  assert.equal(deviceAcceptsNotification(s,device,n),true);
  s.orders[0].dispatchOffer.id='new-reservation';
  assert.equal(deviceAcceptsNotification(s,device,n),false);
  s.orders[0].dispatchOffer.id='current';
  s.orders[1].state='completed';
  s.orders[0].riderId='busy';
  assert.equal(deviceAcceptsNotification(s,device,n),false);
  s.orders[0].riderId=null;s.orders[0].shopRecovery={status:'awaiting_client'};
  assert.equal(deviceAcceptsNotification(s,device,n),false);
});

test('dispatch lock-screen copy is fixed and the deep link uses the existing order id field', () => {
  const message=pushMessageFor({id:'n',type:'dispatch_available',orderId:'job',title:'private',body:'private',customer:'private'});
  assert.equal(message.title,'New delivery job');
  assert.equal(message.body,'A job is ready for pickup. Open GRIDGO to view it.');
  assert.deepEqual(message.data,{notificationId:'n',type:'dispatch_available',orderId:'job'});
  assert.equal(message.androidChannelId,'gridgo_default');
});

test('refund and deadline pauses suppress new and queued alerts and remove inbox offers', () => {
  for (const pause of [
    ...['requested', 'reviewed', 'approved', 'destination_review', 'payment_in_progress', 'payment_unknown'].map(status =>
      s => { s.refundRequests = [{orderId:'job',status}]; }),
    s => { s.refundSettlements = [{orderId:'job',sequence:1}]; },
    s => { s.orders[0].rescheduleRequest = {status:'declined'}; },
    s => { s.orders[0].state = 'cancelled'; },
  ]) {
    const s = fixture();
    notifyOrderParties(s,s.orders[0],options);
    const n = offers(s)[0];
    pause(s);
    assert.equal(deviceAcceptsNotification(s,s.deviceTokens[0],n),false);
    assert.equal(notificationVisible(s,n,'idle','rider'),false);
    s.notifications = [];
    notifyOrderParties(s,s.orders[0],options);
    assert.equal(offers(s).length,0);
  }
});

test('refund-only changes invalidate the prior rider pool and withdrawal restores eligibility', () => {
  const before = fixture();
  const held = structuredClone(before);
  held.refundRequests = [{orderId:'job',status:'requested'}];
  deriveDomainEvents(held,before,options);
  const hints = takeQueuedInvalidates(held);
  assert.ok(hints.some(h => h.resource === 'dispatch' && h.id === 'job' && h.userIds?.includes('idle')));
  assert.equal(offers(held).length,0);
  const resumed = structuredClone(held);
  resumed.refundRequests[0].status = 'withdrawn';
  deriveDomainEvents(resumed,held,options);
  assert.equal(offers(resumed).filter(n => n.userId === 'idle').length,1);
});

test('rejected and withdrawn refunds and payout-only holds leave dispatch available', () => {
  for (const status of ['rejected','withdrawn']) {
    const s = fixture();
    s.refundRequests = [{orderId:'job',status}];
    s.orders[0].payoutHold = true;
    notifyOrderParties(s,s.orders[0],options);
    assert.equal(offers(s).filter(n => n.userId === 'idle').length,1);
  }
});

test('a rider offer push is one live notification per order that ends with the offer', () => {
  const at = '2026-12-08T03:00:00.000Z';
  const offer = (orderId, expiresAt, id = 'n') => pushMessageFor({id, type:'dispatch_available', orderId, at, expiresAt}, {}, {at});
  const first = offer('job', '2026-12-08T03:01:00.000Z');
  assert.equal(first.collapseKey, 'dispatch-offer-job');
  assert.equal(first.ttlSeconds, 60);
  assert.equal(first.expiresAt, '2026-12-08T03:01:00.000Z');
  // A re-offer for the same order replaces the earlier notification; another order does not.
  assert.equal(offer('job', '2026-12-08T03:05:00.000Z', 'n2').collapseKey, first.collapseKey);
  assert.notEqual(offer('other', '2026-12-08T03:01:00.000Z').collapseKey, first.collapseKey);
  // A late send never asks the provider for a negative lifetime.
  assert.equal(offer('job', '2026-12-08T02:59:00.000Z').ttlSeconds, 0);
  // The fixed copy stays: no customer, address or money.
  assert.equal(first.title, 'New delivery job');
  assert.deepEqual(first.data, {notificationId:'n', type:'dispatch_available', orderId:'job', at});
});

test('the outbox sends a rider offer with the live offer expiry and keeps the inbox row unchanged', () => {
  const s = fixture();
  notifyOrderParties(s, s.orders[0], options);
  const [n] = offers(s);
  const before = structuredClone(n);
  const at = new Date().toISOString();
  const sent = pushedNotification(s, n, at);
  assert.equal(sent.expiresAt, s.orders[0].dispatchOffer.expiresAt);
  const message = pushMessageFor(sent, {}, {at});
  assert.equal(message.ttlSeconds, Math.floor((Date.parse(s.orders[0].dispatchOffer.expiresAt) - Date.parse(at)) / 1000));
  assert.ok(message.ttlSeconds > 0 && message.ttlSeconds <= 30);
  assert.deepEqual(n, before);
});
