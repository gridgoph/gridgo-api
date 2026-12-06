import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';
const DATABASE_URL = process.env.DATABASE_URL;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** Move every offer timestamp on the order back, as if `seconds` had passed. */
function age(order, seconds) {
  const shift = value => {
    if (typeof value === 'string' && ISO.test(value)) return new Date(Date.parse(value) - seconds * 1000).toISOString();
    if (Array.isArray(value)) return value.map(shift);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shift(v)]));
    return value;
  };
  if (order.dispatchOffer) order.dispatchOffer = shift(order.dispatchOffer);
  if (order.dispatchOfferAttempts) order.dispatchOfferAttempts = shift(order.dispatchOfferAttempts);
}
/** End the current offer now, without moving anything else. */
const expireNow = order => { order.dispatchOffer.expiresAt = new Date(Date.now() - 1000).toISOString(); };
async function setup(t, { riders = [] } = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  for (const key of riders) {
    store.users.push({ ...store.users.find(u => u.id === 'rider'), id: key, clerkUserId: `clerk_${key}`, email: `${key}@example.invalid` });
    store.userRoleMemberships.push({ userId: key, role: 'rider', createdAt: store.users[0].createdAt });
  }
  store.orders[0].state = 'ready_for_dispatch';
  await db.transaction(() => saveStore(db, store));
  const edit = fn => db.transaction(async () => { const s = await loadStore(db); fn(s); await saveStore(db, s); });
  return { db, api: await apiForTest(t), edit };
}
/** The order is offered while the only rider's app is closed, and nobody answers in time. */
async function expireUnseen({ api, edit, db }) {
  // Operations' board read runs the scheduler; the rider never reads anything.
  ok(await api('ops', 'GET', '/dispatch/offers'));
  const offered = (await loadStore(db)).orders[0].dispatchOffer;
  assert.equal(offered.status, 'offered');
  await edit(s => { age(s.orders[0], 31); });
  ok(await api('ops', 'GET', '/dispatch/offers'));
  return offered;
}

test('an offer that expired unseen is offered again when the only rider comes online', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t);
  const { api, edit, db } = ctx;
  const first = await expireUnseen(ctx);
  let saved = (await loadStore(db)).orders[0];
  assert.equal(saved.dispatchOffer.status, 'exhausted');
  assert.deepEqual(saved.dispatchOfferAttempts.map(a => [a.riderId, a.status]), [['rider', 'expired']]);
  // Time passes past the short back-off; the rider opens the app and goes online.
  await edit(s => { age(s.orders[0], 60); });
  const offers = ok(await api('rider', 'GET', '/dispatch/offers')).offers;
  assert.equal(offers.length, 1, 'the rider coming online brings the order back');
  assert.equal(offers[0].dispatchOffer.riderId, 'rider');
  assert.notEqual(offers[0].dispatchOffer.id, first.id);
  const accepted = ok(await api('rider', 'POST', '/dispatch/order/accept', { offerId: offers[0].dispatchOffer.id })).order;
  assert.equal(accepted.state, 'rider_assigned');
  saved = (await loadStore(db)).orders[0];
  assert.equal(saved.riderId, 'rider');
  assert.deepEqual(saved.dispatchOfferAttempts.map(a => a.status), ['expired', 'accepted']);
});

test('inside the back-off nothing is re-offered; the signals stay true; Operations hears once', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t);
  const { api, edit, db } = ctx;
  await expireUnseen(ctx);
  // The rider's app comes online at once: no offer behind any waiting signal.
  assert.deepEqual(ok(await api('rider', 'GET', '/dispatch/offers')).offers, []);
  assert.equal((await loadStore(db)).notifications.filter(n => n.type === 'dispatch_available' && n.userId === 'rider').length, 1);
  const inbox = ok(await api('rider', 'GET', '/notifications')).notifications;
  assert.equal(inbox.filter(n => n.type === 'dispatch_available').length, 0, 'no live offer, no offer row');
  // Operations' board does not show the expired offer as current.
  const board = ok(await api('ops', 'GET', '/dispatch/offers')).offers[0];
  assert.equal(board.dispatchOffer.status, 'exhausted');
  assert.ok(board.dispatchOffer.retryAt, 'Operations sees when it is offered again');
  assert.equal(board.dispatchOffer.retryRiders, undefined);
  assert.equal(board.dispatchOffer.exhaustedNoticeAt, undefined);
  // A second unanswered round does not alert Operations again.
  await edit(s => { age(s.orders[0], 31); });
  ok(await api('ops', 'GET', '/dispatch/offers'));
  assert.equal((await loadStore(db)).orders[0].dispatchOffer.status, 'offered');
  await edit(s => { age(s.orders[0], 31); });
  ok(await api('ops', 'GET', '/dispatch/offers'));
  const store = await loadStore(db);
  assert.equal(store.orders[0].dispatchOffer.status, 'exhausted');
  assert.deepEqual(store.notifications.filter(n => n.type === 'dispatch_offer_exhausted').map(n => n.appRole).sort(), ['ops_admin', 'super_admin']);
  // The rider's earlier offer rows are hidden too.
  assert.equal(ok(await api('rider', 'GET', '/notifications')).notifications.filter(n => n.type === 'dispatch_available').length, 0);
});

test('the sweep re-offers on its own with growing back-off, then only the rider\'s app brings it back', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t);
  const { api, edit, db } = ctx;
  await expireUnseen(ctx);
  const waitFor = async predicate => {
    for (let n = 0; n < 80; n++) { const order = (await loadStore(db)).orders[0]; if (predicate(order)) return order; await new Promise(r => setTimeout(r, 100)); }
    assert.fail('the sweep did not act');
  };
  const gaps = [];
  for (let round = 1; round <= 3; round++) {
    const exhausted = (await loadStore(db)).orders[0].dispatchOffer;
    assert.equal(exhausted.status, 'exhausted');
    gaps.push((Date.parse(exhausted.retryAt) - Date.parse(exhausted.at)) / 1000);
    await edit(s => { age(s.orders[0], 601); });
    // Nobody reads anything: the one-second sweep makes the offer.
    await waitFor(order => order.dispatchOffer.status === 'offered');
    await edit(s => { age(s.orders[0], 31); });
    await waitFor(order => order.dispatchOffer.status === 'exhausted');
  }
  assert.deepEqual(gaps.map(Math.round), [30, 120, 600]);
  let order = (await loadStore(db)).orders[0];
  assert.equal(order.dispatchOfferAttempts.filter(a => a.status === 'expired').length, 4);
  assert.equal(order.dispatchOffer.retryAt, undefined, 'the scheduler stops after its limit');
  assert.ok(order.dispatchOffer.retryRiders.rider);
  await edit(s => { age(s.orders[0], 601); });
  await new Promise(r => setTimeout(r, 1500));
  assert.equal((await loadStore(db)).orders[0].dispatchOffer.status, 'exhausted');
  // The rider opens the app: the order comes back.
  const offers = ok(await api('rider', 'GET', '/dispatch/offers')).offers;
  assert.equal(offers.length, 1);
  order = (await loadStore(db)).orders[0];
  assert.equal(order.dispatchOffer.status, 'offered');
  assert.equal(order.dispatchOffer.reoffer, true);
  assert.deepEqual(order.dispatchOfferAttempts.map(a => a.status), ['expired', 'expired', 'expired', 'expired']);
});

test('a decline is never re-offered, whatever the rider does', { skip: !DATABASE_URL }, async t => {
  const { api, edit, db } = await setup(t);
  const offer = ok(await api('rider', 'GET', '/dispatch/offers')).offers[0];
  ok(await api('rider', 'POST', '/dispatch/order/decline', { offerId: offer.dispatchOffer.id }));
  await edit(s => { age(s.orders[0], 3600); });
  assert.deepEqual(ok(await api('rider', 'GET', '/dispatch/offers')).offers, []);
  const saved = (await loadStore(db)).orders[0];
  assert.equal(saved.dispatchOffer.status, 'exhausted');
  assert.equal(saved.dispatchOffer.retryRiders, undefined);
  assert.equal(saved.dispatchOffer.retryAt, undefined);
});

test('Operations\' manual assignment wins over a pending re-offer, also when they race', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t, { riders: ['rider2'] });
  const { api, edit, db } = ctx;
  // Both riders let the offer expire unseen.
  ok(await api('ops', 'GET', '/dispatch/offers'));
  for (let n = 0; n < 2; n++) { await edit(s => { expireNow(s.orders[0]); }); ok(await api('ops', 'GET', '/dispatch/offers')); }
  assert.equal((await loadStore(db)).orders[0].dispatchOffer.status, 'exhausted');
  await edit(s => { age(s.orders[0], 60); });
  // rider comes online at the moment Operations assigns rider2 by hand.
  const [assigned, read] = await Promise.all([
    api('ops', 'POST', '/orders/order/transition', { state: 'rider_assigned', riderId: 'rider2' }),
    api('rider', 'GET', '/dispatch/offers'),
  ]);
  ok(assigned);
  ok(read);
  const late = await api('rider', 'POST', '/dispatch/order/accept', { offerId: read.body.offers[0]?.dispatchOffer?.id });
  assert.equal(late.status, 409);
  assert.deepEqual(ok(await api('rider', 'GET', '/dispatch/offers')).offers, []);
  const saved = (await loadStore(db)).orders[0];
  assert.equal(saved.riderId, 'rider2');
  assert.equal(saved.state, 'rider_assigned');
  assert.notEqual(saved.dispatchOffer?.status, 'offered');
  assert.equal(saved.dispatchOfferAttempts.filter(a => a.status === 'accepted').length, 0);
  assert.equal(saved.timeline.filter(entry => entry.state === 'rider_assigned').length, 1);
});

test('the same rider assigned by hand while a re-offer is made is assigned once', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t);
  const { api, edit, db } = ctx;
  await expireUnseen(ctx);
  await edit(s => { age(s.orders[0], 60); });
  const [assigned, read] = await Promise.all([
    api('ops', 'POST', '/orders/order/transition', { state: 'rider_assigned', riderId: 'rider' }),
    api('rider', 'GET', '/dispatch/offers'),
  ]);
  ok(assigned);
  ok(read);
  const accept = await api('rider', 'POST', '/dispatch/order/accept', { offerId: read.body.offers[0]?.dispatchOffer?.id });
  assert.equal(accept.status, 409);
  ok(await api('ops', 'GET', '/dispatch/offers'));
  const saved = (await loadStore(db)).orders[0];
  assert.equal(saved.riderId, 'rider');
  assert.equal(saved.timeline.filter(entry => entry.state === 'rider_assigned').length, 1);
  assert.ok(saved.dispatchOfferAttempts.filter(a => a.status === 'accepted').length <= 1);
  assert.notEqual(saved.dispatchOffer?.status, 'offered');
});

test('two riders coming online together get one offer between them', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t, { riders: ['rider2'] });
  const { api, edit, db } = ctx;
  ok(await api('ops', 'GET', '/dispatch/offers'));
  for (let n = 0; n < 2; n++) { await edit(s => { expireNow(s.orders[0]); }); ok(await api('ops', 'GET', '/dispatch/offers')); }
  assert.equal((await loadStore(db)).orders[0].dispatchOffer.status, 'exhausted');
  await edit(s => { age(s.orders[0], 60); });
  const replica = await apiForTest(t);
  const reads = await Promise.all([api('rider', 'GET', '/dispatch/offers'), replica('rider2', 'GET', '/dispatch/offers')]);
  const live = reads.flatMap(r => ok(r).offers).filter(o => o.dispatchOffer?.status === 'offered');
  assert.equal(live.length, 1);
  const outstanding = await db.query(`SELECT count(*)::int AS n FROM orders WHERE data#>>'{dispatchOffer,status}' = 'offered'`);
  assert.equal(outstanding.rows[0].n, 1);
  const winner = live[0].dispatchOffer.riderId;
  const loser = winner === 'rider' ? 'rider2' : 'rider';
  const call = winner === 'rider' ? api : replica;
  const attempts = await Promise.all([
    call(winner, 'POST', '/dispatch/order/accept', { offerId: live[0].dispatchOffer.id }),
    api(loser, 'POST', '/dispatch/order/accept', { offerId: live[0].dispatchOffer.id }),
  ]);
  assert.deepEqual(attempts.map(r => r.status), [200, 409]);
  const saved = (await loadStore(db)).orders[0];
  assert.equal(saved.riderId, winner);
  assert.equal(saved.dispatchOfferAttempts.filter(a => a.status === 'accepted').length, 1);
});

test('a due re-offer that can no longer be made is dropped, so the sweep goes quiet', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t);
  const { edit, db } = ctx;
  await expireUnseen(ctx);
  // The rider moves to the review-data pool: this order may no longer be offered to them.
  await edit(s => { age(s.orders[0], 60); s.users.find(u => u.id === 'rider').reviewData = true; });
  let order;
  for (let n = 0; n < 40; n++) {
    order = (await loadStore(db)).orders[0];
    if (!order.dispatchOffer.retryAt) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(order.dispatchOffer.status, 'exhausted');
  assert.equal(order.dispatchOffer.retryAt, undefined);
  assert.equal(order.dispatchOffer.retryRiders, undefined);
  const due = await db.query(`SELECT count(*)::int AS n FROM orders WHERE data#>>'{dispatchOffer,retryAt}' IS NOT NULL`);
  assert.equal(due.rows[0].n, 0);
});
