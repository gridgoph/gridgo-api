import { matchTesterInvites, testerInviteNeedsReconciliation } from './tester-invites.js';
import { reconcilePromotionInvites } from './promotions.js';
import { recordTesterCartStep, foundingTesterNeedsReconciliation } from './founding-testers.js';

/** A conservative probe. Callers run it first on a read snapshot without the
 * domain lock, then again under that lock before the actual reconciliation, so
 * a negative answer can predate a concurrent commit (the next eligible read
 * reconciles it) and only a positive one under the lock writes.
 * Invitation policies run on a disposable copy; no speculative audit, notification
 * or random identifier reaches persistence. Rewards use their real entry guards.
 */
export function testerBootstrapNeedsWrite(store, clientId, { at }) {
  const probe = structuredClone(store);
  let sequence = 0;
  const ctx = { at, id: prefix => `${prefix}_bootstrap_probe_${++sequence}` };
  if (matchTesterInvites(probe, ctx)) return true;
  if (reconcilePromotionInvites(probe, ctx)) return true;
  if (recordTesterCartStep(probe, clientId, at)) return true;
  return foundingTesterNeedsReconciliation(probe, clientId)
    || testerInviteNeedsReconciliation(probe, clientId);
}
