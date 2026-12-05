import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { setupSaveParity, saveParityApi, SAVE_AT } from './fixtures/save-parity.js';
import { AT } from './fixtures/reschedule.js';

// Positive timer saves also commit unrelated maintenance. A candidate-only or
// client-only writer would silently lose this invite's audit/inbox effects.
for (const timer of ['sweepCalls', 'sweepDispatchOffers', 'sweepExpressAcceptFirst', 'sweepSaveUpkeep']) {
  test(`${timer} retains shared maintenance in its atomic full save`, { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env); t.after(() => db.close());
    await setupSaveParity(db);
    const earlier = new Date(SAVE_AT - 1000).toISOString();
    await db.query(`INSERT INTO tester_invite_codes(client_id,code,created_at) VALUES('client','TIMERFIXTURE',$1)`, [AT]);
    await db.query(`INSERT INTO tester_invites(id,inviter_id,code,email,created_at,unmatched_reason)
      VALUES('timer_invite','client','TIMERFIXTURE','other@example.invalid',$1,'no_client_account')`, [AT]);
    if (timer === 'sweepCalls') {
      await db.query(`INSERT INTO order_calls(id,order_id,pair,rider_id,caller_id,callee_id,caller_role,callee_role,state,created_at,ring_expires_at,caller_seen_at,callee_seen_at)
        VALUES('00000000-0000-4000-9000-000000000001','a_active','delivery','rider','client','rider','client','rider','ringing',$1,$1,$1,$1)`, [earlier]);
    } else if (timer === 'sweepDispatchOffers') {
      await db.query(`UPDATE orders SET data=jsonb_set(data,'{dispatchOffer,expiresAt}',to_jsonb($1::text))
        WHERE id='m_offer'`, [earlier]);
    } else if (timer === 'sweepExpressAcceptFirst') {
      await db.query(`UPDATE orders SET state='initial_payment_review',data=data || $1::jsonb WHERE id='order'`,
      [JSON.stringify({ orderType: 'express', expressOrder: { version: 1, originalSupplierId: 'supplier', handoverVersion: 2,
        printSettings: [], acceptFlow: 2, events: [], paymentReview: { dueAt: earlier } } })]);
    }
    let output = '';
    await saveParityApi(t, false, { timer, traceLoads: true, onOutput: chunk => { output += chunk; } });
    const deadline = Date.now() + 10000;
    while (!output.includes('fixture_timer_completed') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(output.includes('fixture_timer_completed'), output);
    assert.match(output, /benchmark_full_store_load/, 'candidate graph never replaces the shared save boundary');
    assert.ok(!/sweep failed|lifecycle sweep failed|save upkeep failed/.test(output), output);
    assert.equal((await db.query("SELECT client_id FROM tester_invites WHERE id='timer_invite'")).rows[0].client_id, 'other');
    assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_log WHERE action='tester_invite.joined'")).rows[0].n, 1);
    for (const userId of ['ops', 'admin']) {
      assert.ok((await db.query("SELECT 1 FROM notifications WHERE user_id=$1 AND type='tester_invite_joined'", [userId])).rowCount,
        `${userId}: shared maintenance staff inbox`);
    }
    if (timer === 'sweepCalls') assert.equal((await db.query('SELECT state FROM order_calls')).rows[0].state, 'missed');
    if (timer === 'sweepDispatchOffers') assert.ok((await db.query("SELECT 1 FROM audit_log WHERE action='dispatch_offer.expired'")).rowCount);
    if (timer === 'sweepExpressAcceptFirst') assert.equal((await db.query("SELECT data#>>'{expressOrder,paymentReview,overdueAt}' AS at FROM orders WHERE id='order'")).rows[0].at, new Date(SAVE_AT).toISOString());
  });
}
