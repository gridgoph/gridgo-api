import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { createDatabase, DOMAIN_MUTATION_LOCK } from '../src/database.js';
import { isHotReadPath, isOrderCallsListPath, loadOrderCallsReadStore, loadStore, orderCallsRead, saveStore } from '../src/postgres-store.js';
import { callSweepProbe } from '../src/call-sweeps.js';
import { reconcileCalls } from '../src/order-calls.js';
import http from 'node:http';
import { instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT } from './fixtures/reschedule.js';

// GET /orders/:id/calls answers from one read-only snapshot without the domain
// lock. A call that is due to end sends the request back to the locked route,
// which ends it before answering, exactly as before.
const skip = !process.env.DATABASE_URL;
const at = Date.parse(AT);
const ago = seconds => new Date(at - seconds * 1000).toISOString();
const ORDERS = ['a_active', 'review', 'missing', 'unreleased', 'z_history', 'dual_order'];
const CALLERS = [null, 'missing', 'client', 'other', 'supplier', 'replacement', 'rider', 'ops', 'admin',
  'test_ops', 'review_client', 'review_supplier', 'review_rider', 'dual', 'suspended', 'staff', 'teammate', 'rider2'];
const ROLE_HEADERS = [{}, { 'x-gridgo-role': 'client' }, { 'x-gridgo-role': 'rider' },
  { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' }, { 'x-gridgo-role': 'ops_admin' }];

async function setupCalls(database) {
  const { setupConversations } = await import('./fixtures/order-conversations.js');
  await setupConversations(database);
  // A shop team member: such callers keep the complete graph (locked route).
  await database.transaction(async () => {
    const store = await loadStore(database);
    store.users.push({ id: 'teammate', role: 'supplier', email: 'teammate@example.invalid', name: 'Team Mate',
      clerkUserId: 'clerk_teammate', verificationStatus: 'approved', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'teammate', role: 'supplier', createdAt: AT });
    store.users.push({ id: 'rider2', role: 'rider', email: 'rider2@example.invalid', name: 'Previous Rider',
      clerkUserId: 'clerk_rider2', verificationStatus: 'approved', createdAt: AT });
    store.userRoleMemberships.push({ userId: 'rider2', role: 'rider', createdAt: AT });
    store.shopMemberships.push({ shopId: 'supplier', userId: 'teammate', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
    await saveStore(database, store);
  });
  const insert = (order, pair, rider, caller, callee, callerRole, calleeRole, state, created, extra = {}) => database.query(`INSERT INTO order_calls
    (order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at,accepted_at,ended_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
  [order, pair, rider, caller, callee, callerRole, calleeRole, state, created, extra.ring || ago(-30),
    extra.seen || created, extra.seen || created, extra.accepted || null, extra.ended || null]);
  await insert('a_active', 'pickup', 'rider', 'supplier', 'rider', 'supplier', 'rider', 'ended', ago(600), { ended: ago(540) });
  await insert('a_active', 'pickup', 'rider', 'rider', 'supplier', 'rider', 'supplier', 'missed', ago(500), { ended: ago(470) });
  await insert('a_active', 'delivery', 'rider', 'rider', 'client', 'rider', 'client', 'declined', ago(400), { ended: ago(390) });
  // Live and not due at the frozen clock: answered lock-free.
  await insert('a_active', 'delivery', 'rider', 'client', 'rider', 'client', 'rider', 'accepted', ago(60), { accepted: ago(50), seen: ago(10) });
  // A previous rider's call is never shown.
  await insert('a_active', 'pickup', 'rider2', 'supplier', 'rider2', 'supplier', 'rider', 'ended', ago(900), { ended: ago(880) });
  await insert('review', 'pickup', 'review_rider', 'review_supplier', 'review_rider', 'supplier', 'rider', 'ended', ago(300), { ended: ago(290) });
  await insert('z_history', 'delivery', 'rider', 'client', 'rider', 'client', 'rider', 'ended', ago(300), { ended: ago(290) });
}

const comparable = async (database) => ({
  calls: (await database.query(`SELECT id, order_id, state, ended_at FROM order_calls ORDER BY id`)).rows,
  notices: (await database.query(`SELECT user_id, type, order_id, data->>'callId' AS call_id
    FROM notifications ORDER BY user_id, type, call_id, order_id`)).rows,
});

test('only the call list read is classified lock-free; actions and other paths are not', () => {
  assert.equal(isOrderCallsListPath('/orders/a_active/calls'), true);
  for (const path of ['/orders/a_active/calls/00000000-0000-4000-9000-000000000001', '/orders/a_active/calls/x/accept',
    '/orders/a_active/calls/x/signals', '/orders/a_active/calls/x/ice', '/orders/a_active', '/orders/a_active/pickup-chat', '/orders/calls']) {
    assert.equal(isOrderCallsListPath(path), false, path);
  }
  // Not a hot read: the complete-store baseline and the other loaders never take it.
  assert.equal(isHotReadPath('/orders/a_active/calls'), false);
});

test('the call list graph is one bounded snapshot and cannot be saved', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupCalls(database);
  const { db, queries } = instrument(database);
  const store = await loadOrderCallsReadStore(db, 'clerk_supplier', '/orders/a_active/calls',
    { at: AT, sweepProbe: () => callSweepProbe(db) });
  assert.ok(!queries.some(q => /\bFROM (notifications|audit_log|location_pings|notification_push_outbox)\b/.test(q.sql)));
  assert.ok(queries.every(q => /\bWHERE\b|^(BEGIN|COMMIT|ROLLBACK)/.test(q.sql.trim())), queries.map(q => q.sql).join('\n'));
  assert.deepEqual(store.orders.map(row => row.id), ['a_active']);
  assert.deepEqual(orderCallsRead(store).calls.map(call => call.caller_id).sort(), ['rider', 'supplier', 'supplier']);
  assert.equal(orderCallsRead(store).userId, 'supplier');
  await assert.rejects(database.transaction(() => saveStore(database, store)), /read-only/);
  await database.query(`INSERT INTO shop_worker_sessions(shop_id,user_id,session_hash,failed_attempts,expires_at,updated_at)
    VALUES ('supplier','supplier',$1,0,$2,$2)`, [createHash('sha256').update('session_bound').digest('hex'), AT]);
  assert.deepEqual(await loadOrderCallsReadStore(database, 'clerk_supplier', '/orders/a_active/calls',
    { at: AT, sessionHash: createHash('sha256').update('session_bound').digest('hex'), sweepProbe: async () => () => false }), { fallback: true }, 'bound device');
  for (const [subject, why] of [['clerk_teammate', 'team member'], ['clerk_nobody', 'unknown subject']]) {
    assert.deepEqual(await loadOrderCallsReadStore(database, subject, '/orders/a_active/calls',
      { at: AT, sweepProbe: async () => () => false }), { fallback: true }, why);
  }
  assert.deepEqual(await loadOrderCallsReadStore(database, 'clerk_supplier', '/orders/a_active/calls',
    { at: AT, sweepProbe: async () => () => true }), { fallback: true }, 'a due call');
  // Review data, and any Operations/Super Admin membership (a review-only view),
  // are read in the snapshot itself: the server's earlier checks are not trusted.
  assert.deepEqual(await loadOrderCallsReadStore(database, 'clerk_review_rider', '/orders/review/calls',
    { at: AT, sweepProbe: async () => () => false }), { fallback: true }, 'review-marked caller');
  await database.query(`INSERT INTO user_role_memberships(user_id, role, created_at) VALUES ('rider', 'ops_admin', $1)`, [AT]);
  assert.deepEqual(await loadOrderCallsReadStore(database, 'clerk_rider', '/orders/a_active/calls',
    { at: AT, sweepProbe: async () => () => false }), { fallback: true }, 'a participant who gained an Operations membership');
  await database.query(`DELETE FROM user_role_memberships WHERE user_id = 'rider' AND role = 'ops_admin'`);
});

// Every caller, role header and order: the same status and bytes as the
// original locked, complete-store route on the same database.
test('call list HTTP bytes equal the locked complete-store route', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupCalls(database);
  const old = await parityApiForTest(t, true, at, { stableFixture: true });
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true,
    planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
  const before = await comparable(database);
  let count = 0, answered = 0;
  for (const who of CALLERS) for (const headers of ROLE_HEADERS) for (const orderId of ORDERS) {
    const path = `/orders/${orderId}/calls`;
    const expected = await old(who, 'GET', path, null, { raw: true, headers });
    const actual = await scoped(who, 'GET', path, null, { raw: true, headers });
    const label = `${who} ${JSON.stringify(headers)} ${path}`;
    assert.equal(actual.status, expected.status, label);
    assert.equal(actual.body, expected.body, label);
    assert.equal(actual.headers.get('cache-control'), expected.headers.get('cache-control'), label);
    if (expected.status === 200 && JSON.parse(expected.body).calls.length) answered++;
    count++;
  }
  assert.ok(answered >= 4, `${answered} non-empty call lists compared`);
  // A bound shop device (worker session for this Clerk session) takes the locked route.
  await database.query(`INSERT INTO shop_worker_sessions(shop_id,user_id,session_hash,failed_attempts,expires_at,updated_at)
    VALUES ('supplier','supplier',$1,0,$2,$2)`, [createHash('sha256').update('session_supplier').digest('hex'), AT]);
  for (const headers of ROLE_HEADERS) {
    const expected = await old('supplier', 'GET', '/orders/a_active/calls', null, { raw: true, headers });
    const actual = await scoped('supplier', 'GET', '/orders/a_active/calls', null, { raw: true, headers });
    assert.deepEqual({ status: actual.status, body: actual.body }, { status: expected.status, body: expected.body }, `bound ${JSON.stringify(headers)}`);
  }
  await database.query('DELETE FROM shop_worker_sessions');
  // A body the locked dispatcher refuses is refused the same way.
  // An oversized upload is answered, then reset, mid-body: keep what arrived.
  const rawGet = body => (origin, authorization) => new Promise(resolve => {
    let answer = null;
    const req = http.request(`${origin}/orders/a_active/calls`, { method: 'GET', headers: { ...authorization, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      answer = { status: res.statusCode, body: '' };
      res.on('data', chunk => { answer.body += chunk; }); res.on('end', () => resolve(answer));
    });
    req.on('error', error => resolve(answer || { error: error.code }));
    req.end(body);
  });
  for (const [label, body] of [['invalid JSON', '{'], ['over 1 MiB', JSON.stringify({ pad: 'x'.repeat(1024 * 1024) })]]) {
    const expected = await old('rider', 'GET', '/orders/a_active/calls', null, { sendRequest: rawGet(body) });
    const actual = await scoped('rider', 'GET', '/orders/a_active/calls', null, { sendRequest: rawGet(body) });
    assert.deepEqual(actual, expected, label);
    assert.equal(JSON.parse(expected.body).error, label === 'invalid JSON' ? 'invalid_json' : 'request_body_too_large', label);
    t.diagnostic(`${label}: ${expected.status} ${String(expected.body).slice(0, 120)}`);
  }
  assert.deepEqual(await comparable(database), before, 'neither read wrote anything');
  t.diagnostic(`${count} exact HTTP comparisons, ${answered} with calls`);
});

test('the call list answers while another request holds the domain lock', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupCalls(database);
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true, rejectFullLoad: true });
  const old = await parityApiForTest(t, true, at, { stableFixture: true });
  for (const [who, headers] of [['client', {}], ['rider', {}], ['supplier', { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' }]]) {
    const response = await scoped(who, 'GET', '/orders/a_active/calls', null, { headers });
    assert.equal(response.status, 200, `${who}: ${JSON.stringify(response.body)}`);
    assert.ok(response.body.calls.length > 0, who);
  }
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL }); await holder.connect();
  t.after(() => holder.end());
  await holder.query('BEGIN');
  await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DOMAIN_MUTATION_LOCK]);
  try {
    const started = Date.now();
    const response = await scoped('rider', 'GET', '/orders/a_active/calls', null, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.ok(Date.now() - started < 5000);
    // The original route waits for the same lock: the hold is real.
    await assert.rejects(old('rider', 'GET', '/orders/a_active/calls', null, { signal: AbortSignal.timeout(1500) }), /abort|timeout/i);
  } finally {
    await holder.query('ROLLBACK');
  }
});

// A due call: the read goes back to the locked route, which ends the call and
// commits the same call state and notices before answering the same body.
test('a due call is ended under the lock with the same answer and writes', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupCalls(database);
  const ringing = (await database.query(`INSERT INTO order_calls
    (order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    VALUES ('a_active','pickup','rider','supplier','rider','supplier','rider','ringing',$1,$2,$1,$1) RETURNING id`, [ago(45), ago(15)])).rows[0].id;
  const reset = async () => {
    await database.query(`UPDATE order_calls SET state='ringing', ended_at=NULL WHERE id=$1`, [ringing]);
    await database.query(`DELETE FROM notifications WHERE data->>'callId'=$1 OR type='order_call_activity'`, [ringing]);
  };
  const old = await parityApiForTest(t, true, at, { stableFixture: true, callSweep: false });
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true, callSweep: false });
  for (const [who, headers] of [['supplier', { 'x-gridgo-role': 'supplier', 'x-gridgo-shop-id': 'supplier' }], ['rider', {}], ['client', {}]]) {
    await reset();
    const expected = await old(who, 'GET', '/orders/a_active/calls', null, { raw: true, headers });
    const expectedRows = await comparable(database);
    await reset();
    const actual = await scoped(who, 'GET', '/orders/a_active/calls', null, { raw: true, headers });
    assert.equal(actual.status, expected.status, who);
    assert.equal(actual.body, expected.body, who);
    assert.deepEqual(await comparable(database), expectedRows, `${who}: committed call state and notices`);
    assert.equal(expectedRows.calls.find(call => call.id === ringing).state, 'missed', who);
  }
});

// Ending a call updates and deletes rows: reconciliation refuses any read-only
// graph or snapshot before it writes, whatever path reaches it.
test('call reconciliation refuses a read-only graph or snapshot before writing', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupCalls(database);
  await database.query(`INSERT INTO order_calls
    (order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    VALUES ('a_active','pickup','rider','supplier','rider','supplier','rider','ringing',$1,$2,$1,$1)`, [ago(45), ago(15)]);
  const before = await comparable(database);
  const scoped = await loadOrderCallsReadStore(database, 'clerk_supplier', '/orders/a_active/calls', { at: AT, sweepProbe: async () => () => false });
  await assert.rejects(database.transaction(() => reconcileCalls(database, scoped, { createId: () => 'x', at: AT })), /write transaction/);
  await assert.rejects(database.snapshot(async () => reconcileCalls(database, await loadStore(database), { createId: () => 'x', at: AT })), /write transaction/);
  assert.deepEqual(await comparable(database), before, 'nothing was ended');
});

// The handler decides at its own time, after the snapshot: a ringing call whose
// deadline passes between the snapshot and the handler is ended under the lock,
// exactly as the original route ends it.
test('a call that becomes due after the snapshot is ended before the answer', { skip }, async t => {
  const database = createDatabase(process.env); t.after(() => database.close());
  await setupCalls(database);
  const deadline = new Date(at + 50).toISOString();
  const ringing = (await database.query(`INSERT INTO order_calls
    (order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
    VALUES ('a_active','pickup','rider','supplier','rider','supplier','rider','ringing',$1,$2,$1,$1) RETURNING id`, [ago(29), deadline])).rows[0].id;
  const reset = async () => {
    await database.query(`UPDATE order_calls SET state='ringing', ended_at=NULL WHERE id=$1`, [ringing]);
    await database.query(`DELETE FROM notifications WHERE data->>'callId'=$1 OR type='order_call_activity'`, [ringing]);
  };
  // Both children: no timer, and the clock moves to +100 ms when the call
  // handler is entered (after the lock-free snapshot was read at +0 ms).
  const step = ['src/order-calls.js', '  const match = ROUTE.exec(pathname);\n  if (!match) return false;',
    `  const match = ROUTE.exec(pathname);\n  if (!match) return false;\n  globalThis.__parityNow = ${at + 100};`];
  const old = await parityApiForTest(t, true, at, { stableFixture: true, callSweep: false, transforms: [step] });
  const scoped = await parityApiForTest(t, false, at, { stableFixture: true, callSweep: false, transforms: [step] });
  await reset();
  const expected = await old('rider', 'GET', '/orders/a_active/calls', null, { raw: true });
  const expectedRows = await comparable(database);
  assert.equal(expectedRows.calls.find(call => call.id === ringing).state, 'missed');
  await reset();
  const actual = await scoped('rider', 'GET', '/orders/a_active/calls', null, { raw: true });
  assert.equal(actual.status, expected.status);
  assert.equal(actual.body, expected.body);
  assert.deepEqual(await comparable(database), expectedRows, 'committed call state and notices');
});
