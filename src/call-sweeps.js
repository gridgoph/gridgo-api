import { activeOrderSql } from './order-removal.js';
import { loadCallPolicyStore } from './postgres-store.js';
import { callEndState, callHistoryClosed, reconcileCalls } from './order-calls.js';

const BATCH_SIZE = 200;
async function callBatch(database, cursor, activeOnly) {
  return (await database.query(`SELECT * FROM order_calls
    WHERE id ${cursor ? '>' : '>='} $1::uuid AND ${activeOrderSql('order_calls.order_id')}
      ${activeOnly ? "AND state IN ('ringing','accepted')" : ''}
    ORDER BY id LIMIT $2`, [cursor || '00000000-0000-0000-0000-000000000000', BATCH_SIZE])).rows;
}

/** Reads every active call and its policy facts in one snapshot. The result
 * answers, for any time, whether the call policy would end one of them. */
export async function callSweepProbe(database) {
  return database.snapshot(async () => {
    const batches = [];
    let cursor = null;
    while (true) {
      const calls = await callBatch(database, cursor, true);
      if (!calls.length) break;
      batches.push({ calls, store: await loadCallPolicyStore(database, calls) });
      if (calls.length < BATCH_SIZE) break;
      cursor = calls.at(-1).id;
    }
    return at => batches.some(({ calls, store }) => calls.some(call => callEndState(call, store, at)));
  });
}

/** No lock and no writes until the same call policy detects actual work. */
export async function callSweepNeeded(database, at) {
  return database.snapshot(async () => {
    let cursor = null;
    while (true) {
      const calls = await callBatch(database, cursor, true);
      if (!calls.length) return false;
      const store = await loadCallPolicyStore(database, calls);
      if (calls.some(call => callEndState(call, store, at))) return true;
      if (calls.length < BATCH_SIZE) return false;
      cursor = calls.at(-1).id;
    }
  });
}

export async function sweepCallLifecycle({ database, load, save, createId, now }) {
  if (!await callSweepNeeded(database, now())) return;
  // Never save the probe: race-sensitive authorization and timeout decisions
  // are repeated from the full writable graph after acquiring the domain lock.
  await database.transaction(async () => {
    const store = await load();
    if (await reconcileCalls(database, store, { createId, at: now() })) await save(store);
  });
}

/** Caller retains the existing transaction-scoped domain lock for the whole purge. */
export async function purgeCallHistory(database, at) {
  if (!database.inWriteTransaction()) throw new Error('Call history purge requires a write transaction');
  let cursor = null, removed = 0;
  while (true) {
    const calls = await callBatch(database, cursor, false);
    if (!calls.length) return removed;
    const store = await loadCallPolicyStore(database, calls);
    for (const call of calls) if (callHistoryClosed(call, store, at)) {
      await database.query('DELETE FROM order_calls WHERE id = $1', [call.id]);
      removed++;
    }
    if (calls.length < BATCH_SIZE) return removed;
    cursor = calls.at(-1).id;
  }
}
