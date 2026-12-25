import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import pg from 'pg';
import { DISPATCH_RETRY_DUE_SQL, RIDER_REOFFER_DUE_SQL, LEGACY_EXHAUSTED_SQL } from '../src/dispatch-probes.js';
import { DOMAIN_MUTATION_LOCK } from '../src/database.js';
import { domainClockEnv } from './fixtures/reschedule-http.js';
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
async function setup(t, { riders = [], mutate = () => {}, beforeApi = () => {}, env = {} } = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  for (const key of riders) {
    store.users.push({ ...store.users.find(u => u.id === 'rider'), id: key, clerkUserId: `clerk_${key}`, email: `${key}@example.invalid` });
    store.userRoleMemberships.push({ userId: key, role: 'rider', createdAt: store.users[0].createdAt });
  }
  store.orders[0].state = 'ready_for_dispatch';
  mutate(store);
  await db.transaction(() => saveStore(db, store));
  await beforeApi(db);
  const edit = fn => db.transaction(async () => { const s = await loadStore(db); fn(s); await saveStore(db, s); });
  return { db, api: await apiForTest(t, env), edit };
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

const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Four unanswered offers: the scheduler is done, only the rider's offer read may re-offer. */
function fourExpired(order, at) {
  order.dispatchOfferAttempts = [1, 2, 3, 4].map(n => ({ id: `offer_old_${n}`, status: 'expired', riderId: 'rider',
    offeredAt: at, expiresAt: at, timeoutSeconds: 30, respondedAt: at }));
  order.dispatchOffer = { status: 'exhausted', at, exhaustedNoticeAt: at, retryRiders: { rider: new Date(Date.parse(at) + 600_000).toISOString() } };
}
async function until(db, predicate, message) {
  for (let n = 0; n < 80; n++) { const order = (await loadStore(db)).orders[0]; if (predicate(order)) return order; await sleep(100); }
  assert.fail(message);
}
const rowVersion = async db => (await db.query(`SELECT xmin::text AS v FROM orders WHERE id = 'order'`)).rows[0].v;

/**
 * Hold the domain lock from outside for `ms` while `during` runs. Any API work
 * that wants the lock shows as a waiting advisory lock; the parked order must
 * cause none, and a rider read must not wait for it.
 */
async function noDomainLockWanted(ms, during) {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [DOMAIN_MUTATION_LOCK]);
    let waits = 0;
    const end = Date.now() + ms;
    const watching = (async () => {
      while (Date.now() < end) {
        waits += (await client.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rows[0].n;
        await sleep(50);
      }
    })();
    await during();
    await watching;
    assert.equal(waits, 0, 'the API waited for the domain lock while the order was parked');
  } finally {
    await client.query('SELECT pg_advisory_unlock_all()').catch(() => {});
    await client.end();
  }
}
async function assertParkedCostsNothing({ api, db }, at = () => new Date().toISOString()) {
  for (const [sql, params] of [[DISPATCH_RETRY_DUE_SQL, [at()]], [RIDER_REOFFER_DUE_SQL, [at(), 'rider']], [LEGACY_EXHAUSTED_SQL, []]])
    assert.equal((await db.query(sql, params)).rowCount, 0, sql);
  const version = await rowVersion(db);
  await noDomainLockWanted(2500, async () => {
    // Two lifecycle sweeps (one-second test interval) and a rider read.
    await sleep(1200);
    const [read, board] = await Promise.race([Promise.all([api('rider', 'GET', '/dispatch/offers'), api('ops', 'GET', '/dispatch/offers')]),
      sleep(1200).then(() => [null, null])]);
    assert.ok(read && board, 'an offer read waited for the domain lock');
    assert.deepEqual(ok(read).offers, []);
    ok(board);
  });
  assert.equal(await rowVersion(db), version);
  assert.equal(ok(await api('ops', 'GET', '/orders/order')).order.dispatchOffer.retryAt, undefined, 'no re-offer time for Operations while parked');
}

test('a due re-offer under a recovery hold parks at no cost, then runs from the save after the hold clears', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t, { env: { GRIDGO_LIFECYCLE_INTERVAL_MS: '1000' } });
  const { api, edit, db } = ctx;
  await expireUnseen(ctx);
  await edit(s => { age(s.orders[0], 60); s.orders[0].shopRecovery = { status: 'pending' }; });
  const parked = await until(db, o => o.dispatchOffer.retryHeld, 'the held re-offer was not parked');
  assert.equal(parked.dispatchOffer.status, 'exhausted');
  assert.equal(parked.dispatchOffer.retryAt, undefined, 'a hold has no wake time');
  assert.equal(parked.dispatchOffer.retryRiders, undefined);
  await assertParkedCostsNothing(ctx);
  // The hold clears; the next full save (here an Operations settings change)
  // reconciles in its own transaction and re-offers.
  await edit(s => { delete s.orders[0].shopRecovery; });
  const settings = ok(await api('ops', 'GET', '/settings'));
  ok(await api('ops', 'PATCH', '/settings', { expectedVersion: settings.version, reason: 'Any full save', riderOfferTimeoutSeconds: 30 }));
  const offered = await until(db, o => o.dispatchOffer.status === 'offered', 'no re-offer after the hold cleared');
  assert.equal(offered.dispatchOffer.riderId, 'rider');
  assert.equal(offered.dispatchOffer.retryHeld, undefined);
});

test('a client cancellation refund on a live re-offer parks the withdrawal at no cost; withdrawing the refund resumes it', { skip: !DATABASE_URL }, async t => {
  const ctx = await setup(t, { env: { GRIDGO_LIFECYCLE_INTERVAL_MS: '1000' }, mutate: s => {
    s.files.push({ fileId: 'qr', ownerId: 'client', purpose: 'refund_qr', state: 'ready', originalFilename: 'qr.png',
      declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, objectKey: 'private/qr',
      createdAt: s.orders[0].createdAt, readyAt: s.orders[0].createdAt, references: [] });
  } });
  const { api, edit, db } = ctx;
  await expireUnseen(ctx);
  await edit(s => { age(s.orders[0], 60); });
  const live = ok(await api('rider', 'GET', '/dispatch/offers')).offers[0];
  assert.equal(live.dispatchOffer.status, 'offered');
  const refund = ok(await api('client', 'POST', '/orders/order/refund-requests', { kind: 'cancellation', reason: 'Please cancel',
    evidenceFileIds: [], destination: { qrFileId: 'qr', provider: 'gcash', accountName: 'Client Wallet', ownershipConfirmed: true } }), 201).refund;
  const parked = (await loadStore(db)).orders[0];
  assert.equal(parked.dispatchOffer.status, 'withdrawn');
  assert.equal(parked.dispatchOffer.retryHeld, true);
  assert.equal(parked.dispatchOffer.retryAt, undefined, 'a hold has no wake time');
  assert.deepEqual(parked.dispatchOfferAttempts.map(a => a.status), ['expired', 'withdrawn']);
  await assertParkedCostsNothing(ctx);
  // Withdrawing the refund clears the hold; its own save offers the order again.
  ok(await api('client', 'POST', `/refund-requests/${refund.id}/withdraw`, { expectedVersion: refund.version, reason: "Changed my mind" }));
  const resumed = (await loadStore(db)).orders[0];
  assert.equal(resumed.dispatchOffer.status, 'offered');
  assert.equal(resumed.dispatchOffer.riderId, 'rider');
  assert.equal(resumed.dispatchOffer.retryHeld, undefined);
  assert.deepEqual(resumed.dispatchOfferAttempts.map(a => a.status), ['expired', 'withdrawn']);
});

test('Sunday platform closure: a parked re-offer waits for Monday\'s opening at no cost, then is offered', { skip: !DATABASE_URL }, async t => {
  // Sunday 10:00 in Manila; GRIDGO opens Monday 08:00 (00:00 UTC).
  const sunday = '2026-12-06T02:00:00.000Z', monday = '2026-12-07T00:00:00.000Z';
  const before = new Date(Date.parse(sunday) - 120_000).toISOString();
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  Object.assign(store.orders[0], { state: 'ready_for_dispatch', operatingClock: true,
    dispatchOfferAttempts: [{ id: 'offer_sat', status: 'expired', riderId: 'rider', offeredAt: before, expiresAt: before, timeoutSeconds: 30, respondedAt: before }],
    // The pre-close state: a scheduler re-offer due during the closure.
    dispatchOffer: { status: 'exhausted', at: before, exhaustedNoticeAt: before, retryAt: new Date(Date.parse(sunday) - 1000).toISOString(),
      retryRiders: { rider: new Date(Date.parse(sunday) - 1000).toISOString() } } });
  await db.transaction(() => saveStore(db, store));
  await t.test('closed', async st => {
    const api = await apiForTest(st, { GRIDGO_LIFECYCLE_INTERVAL_MS: '1000', ...domainClockEnv(sunday) });
    assert.equal(ok(await api('ops', 'GET', '/orders/order')).order.dispatchOffer.retryAt, undefined);
    const parked = await until(db, o => o.dispatchOffer.retryHeld, 'not parked');
    assert.equal(parked.dispatchOffer.retryAt, monday, 'wakes at the next opening');
    assert.equal(parked.dispatchOffer.retryRiders, undefined);
    await assertParkedCostsNothing({ api, db }, () => sunday);
    assert.equal((await loadStore(db)).orders[0].dispatchOffer.status, 'exhausted');
  });
  await t.test('open', async st => {
    await apiForTest(st, { ...domainClockEnv(new Date(Date.parse(monday) + 1000).toISOString()) });
    const offered = await until(db, o => o.dispatchOffer.status === 'offered', 'no re-offer at the opening');
    assert.equal(offered.dispatchOffer.riderId, 'rider');
    assert.equal(offered.dispatchOffer.retryHeld, undefined);
  });
});

test('a POST to /dispatch/offers is not presence and commits nothing', { skip: !DATABASE_URL }, async t => {
  const at = new Date(Date.now() - 3600_000).toISOString();
  const { api, db } = await setup(t, { mutate: s => fourExpired(s.orders[0], at) });
  // Let boot upkeep (order clock backfill) settle before measuring.
  ok(await api('ops', 'GET', '/dispatch/offers'));
  await sleep(1500);
  const version = await rowVersion(db);
  const audits = (await db.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
  assert.equal((await api('rider', 'POST', '/dispatch/offers', {})).status, 404);
  assert.equal(await rowVersion(db), version);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n, audits);
  assert.equal((await loadStore(db)).orders[0].dispatchOffer.status, 'exhausted');
});

test('accept and decline never act as presence on any order', { skip: !DATABASE_URL }, async t => {
  const at = new Date(Date.now() - 3600_000).toISOString();
  const { api, db } = await setup(t, { mutate: s => {
    fourExpired(s.orders[0], at);
    const second = structuredClone(s.orders[0]);
    second.id = 'order2';
    fourExpired(second, at);
    s.orders.push(second);
  } });
  const offered = async () => (await loadStore(db)).orders.filter(o => o.dispatchOffer?.status === 'offered').map(o => o.id);
  assert.equal((await api('rider', 'POST', '/dispatch/order/accept', {})).status, 409);
  assert.deepEqual(await offered(), []);
  assert.equal((await api('rider', 'POST', '/dispatch/order2/decline', { offerId: 'offer_old_4' })).status, 409);
  assert.deepEqual(await offered(), []);
  // The rider's offer read is presence: one reservation (the rider holds one at a time).
  assert.equal(ok(await api('rider', 'GET', '/dispatch/offers')).offers.length, 1);
  const [live] = await offered();
  // Accepting it must not re-offer the other order under the read's presence.
  ok(await api('rider', 'POST', `/dispatch/${live}/accept`, {}));
  assert.deepEqual(await offered(), []);
  const other = (await loadStore(db)).orders.find(o => o.id !== live);
  assert.equal(other.dispatchOffer.status, 'exhausted');
  assert.equal(other.riderId ?? null, null);
});

test('an ID-less accept never makes its own reservation; it still accepts a live one', { skip: !DATABASE_URL }, async t => {
  const at = new Date(Date.now() - 3600_000).toISOString();
  const { api, db } = await setup(t, { mutate: s => {
    // Four unanswered offers: the scheduler is done, only the rider's offer read may re-offer.
    s.orders[0].dispatchOfferAttempts = [1, 2, 3, 4].map(n => ({ id: `offer_old_${n}`, status: 'expired', riderId: 'rider',
      offeredAt: at, expiresAt: at, timeoutSeconds: 30, respondedAt: at }));
    s.orders[0].dispatchOffer = { status: 'exhausted', at, exhaustedNoticeAt: at, retryRiders: { rider: at } };
  } });
  const refused = await api('rider', 'POST', '/dispatch/order/accept', {});
  assert.equal(refused.status, 409);
  let saved = (await loadStore(db)).orders[0];
  assert.equal(saved.riderId ?? null, null);
  assert.equal(saved.state, 'ready_for_dispatch');
  assert.notEqual(saved.dispatchOffer.status, 'offered');
  assert.equal(saved.dispatchOfferAttempts.filter(a => a.status === 'accepted').length, 0);
  assert.equal((await api('rider', 'POST', '/dispatch/order/decline', { offerId: 'offer_old_4' })).status, 409);
  assert.equal((await loadStore(db)).orders[0].dispatchOfferAttempts.filter(a => a.status === 'declined').length, 0);
  // The rider's offer read makes the reservation; an older build's ID-less accept then takes it.
  assert.equal(ok(await api('rider', 'GET', '/dispatch/offers')).offers.length, 1);
  ok(await api('rider', 'POST', '/dispatch/order/accept', {}));
  saved = (await loadStore(db)).orders[0];
  assert.equal(saved.riderId, 'rider');
  assert.equal(saved.dispatchOfferAttempts.filter(a => a.status === 'accepted').length, 1);
});

test('an order exhausted before this build: no burst at boot, no second staff alert, the rider read brings it back', { skip: !DATABASE_URL }, async t => {
  const at = new Date(Date.now() - 3600_000).toISOString();
  const ctx = await setup(t, { mutate: s => {
    // Exactly the shape the previous build saved.
    s.orders[0].dispatchOfferAttempts = [{ id: 'offer_old', status: 'expired', riderId: 'rider', offeredAt: at,
      expiresAt: at, timeoutSeconds: 30, respondedAt: at }];
    s.orders[0].dispatchOffer = { status: 'exhausted', at };
    for (const userId of ['ops', 'admin']) s.notifications.push({ id: `ntf_old_${userId}`, userId,
      appRole: userId === 'ops' ? 'ops_admin' : 'super_admin', type: 'dispatch_offer_exhausted', orderId: 'order',
      title: 'No rider accepted this delivery', body: 'old', at, read: false });
  // The API's first save marks the order as noticed, so this is checked before it starts.
  }, beforeApi: async db => assert.equal((await db.query(LEGACY_EXHAUSTED_SQL)).rowCount, 1) });
  const { api, db } = ctx;
  const exhaustedRows = async () => (await loadStore(db)).notifications.filter(n => n.type === 'dispatch_offer_exhausted').length;
  await sleep(2500);
  // Booted and swept: still exhausted, nothing offered, nothing new for staff.
  assert.equal((await loadStore(db)).orders[0].dispatchOffer.status, 'exhausted');
  ok(await api('ops', 'GET', '/dispatch/offers'));
  let order = (await loadStore(db)).orders[0];
  assert.equal(order.dispatchOffer.status, 'exhausted');
  assert.equal(order.dispatchOffer.retryAt, undefined, 'the scheduler never re-offers it on its own');
  assert.equal(await exhaustedRows(), 2);
  // The rider's own offer read brings it back.
  const offers = ok(await api('rider', 'GET', '/dispatch/offers')).offers;
  assert.equal(offers.length, 1);
  assert.equal((await db.query(LEGACY_EXHAUSTED_SQL)).rowCount, 0);
  // Unanswered again: no second alert, and still no scheduler re-offer.
  await ctx.edit(s => { expireNow(s.orders[0]); });
  ok(await api('ops', 'GET', '/dispatch/offers'));
  order = (await loadStore(db)).orders[0];
  assert.equal(order.dispatchOffer.status, 'exhausted');
  assert.equal(order.dispatchOffer.retryAt, undefined);
  assert.ok(order.dispatchOffer.retryRiders.rider);
  assert.equal(await exhaustedRows(), 2);
});

test('with nothing due the re-offer probes stay on their partial indexes among many exhausted orders', { skip: !DATABASE_URL }, async t => {
  const { db } = await setup(t);
  const future = new Date(Date.now() + 3600_000).toISOString();
  await db.transaction(async () => {
    await db.query(`SET LOCAL session_replication_role = replica`);
    // Copy the fixture order 3000 times as exhausted orders whose re-offers are not yet due.
    const columns = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'orders'
      AND table_schema = current_schema() AND is_generated = 'NEVER' ORDER BY ordinal_position`)).rows.map(r => `"${r.column_name}"`).join(', ');
    await db.query(`INSERT INTO orders (${columns}) SELECT ${columns} FROM (SELECT (jsonb_populate_record(o, jsonb_build_object('id', 'bulk_' || g,
        'data', o.data || jsonb_build_object('dispatchOffer', jsonb_build_object('status', 'exhausted', 'at', $1::text,
          'exhaustedNoticeAt', $1::text, 'retryAt', $1::text, 'retryRiders', jsonb_build_object('rider_other', $1::text)))))).*
      FROM orders o, generate_series(1, 3000) g WHERE o.id = 'order') copies`, [future]);
    await db.query('ANALYZE orders');
    const now = new Date().toISOString();
    for (const [sql, params, index] of [[DISPATCH_RETRY_DUE_SQL, [now], 'orders_dispatch_retry_at'],
      [RIDER_REOFFER_DUE_SQL, [now, 'rider'], 'orders_dispatch_retry_riders'],
      [LEGACY_EXHAUSTED_SQL, [], 'orders_dispatch_exhausted_legacy']]) {
      const plan = JSON.stringify((await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN']);
      assert.ok(plan.includes(index), `${index} not used: ${plan}`);
      assert.ok(!/"Node Type":"Seq Scan","Parent Relationship":"[^"]*","Parallel Aware":false,"Async Capable":false,"Relation Name":"orders"/.test(plan), plan);
      assert.equal((await db.query(sql, params)).rowCount, 0);
    }
    throw Object.assign(new Error('rollback'), { rollback: true });
  }).catch(error => { if (!error.rollback) throw error; });
});
