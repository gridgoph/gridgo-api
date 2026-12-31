import { activeOrderSql } from './order-removal.js';
import { loadExpressGroupSweepStore } from './postgres-store.js';
import { bigOrderPreview } from './big-order-preview.js';
import { groupLimitTriggers } from './big-orders.js';
import { sweepGroups } from './express-groups.js';

/** Preserve the old timer's trigger, including pending pushes on terminal groups. */
async function groupSweepTriggered(database) {
  return (await database.query(`SELECT 1 FROM express_groups
    WHERE state IN ('open','checkout_open','ordered') AND ${activeOrderSql("(data->>'orderId')")}
    UNION ALL SELECT 1 FROM express_group_members m JOIN express_groups g ON g.id=m.group_id
    WHERE jsonb_array_length(COALESCE(m.data->'pushPending','[]'))>0
      AND ${activeOrderSql("(g.data->>'orderId')")} LIMIT 1`)).rowCount > 0;
}

/** Run the existing policy on disposable batches, never a writable baseline.
 * The scoped graph contains every fact that can affect the boolean decision;
 * notices and refunds produced while probing are discarded.
 */
export async function expressGroupSweepNeeded(database, at) {
  return database.snapshot(async () => {
    if (!await groupSweepTriggered(database)) return false;
    let cursor = null, sequence = 0;
    while (true) {
      const store = await loadExpressGroupSweepStore(database, cursor);
      if (!store.expressGroups.length) return false;
      if (sweepGroups(store, { at, id: prefix => `probe_${prefix}_${++sequence}` })) return true;
      cursor = store.expressGroups.at(-1).id;
    }
  });
}

// The read-only probe only needs to know that a deadline is due. Resolve
// the host's policy under the write lock, on both timer and incidental saves.
export async function sweepGroupsWithLimits(database, store, ctx) {
  const oversized = new Set();
  if (store.settings.designPreview?.enabled) {
    for (const group of store.expressGroups || []) {
      if (group.state !== 'open' || group.payBy || Date.parse(ctx.at) < Date.parse(group.closesAt)) continue;
      const policy = await bigOrderPreview(database, { id: group.hostId, role: 'client' });
      if (groupLimitTriggers(policy, group).length) oversized.add(group.id);
    }
  }
  return sweepGroups(store, { ...ctx, oversized });
}

export async function sweepExpressGroups({ database, load, save, id, now }) {
  if (!await expressGroupSweepNeeded(database, now())) return;
  await database.transaction(async () => {
    // Recheck all work after locking: the probe is never persisted. Keep global
    // maintenance, audit, notifications and the outbox in their original save.
    const store = await load();
    if (await sweepGroupsWithLimits(database, store, { id, at: now() })) await save(store);
  });
}
