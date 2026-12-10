// One-time mapping of friends already counted under the form rules into
// Invite a friend (api#596, decision 3; docs/INVITE_FRIEND_API.md#mapping).
// Dry run by default: prints the list Admin reviews and writes nothing.
// `--apply` writes the same list in one locked transaction, with audit rows.
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createDatabase } from './database.js';
import { loadStore, saveStore } from './postgres-store.js';
import { referralMappingPlan, applyReferralMapping } from './referrals.js';

export async function runReferralMapping(args, database, { now = () => new Date().toISOString() } = {}) {
  const unknown = args.filter(arg => arg !== '--apply');
  if (unknown.length) throw new Error('Usage: npm run referrals:map [-- --apply]');
  if (!args.includes('--apply')) {
    return database.transaction(async () => ({ dryRun: true, ...referralMappingPlan(await loadStore(database)) }));
  }
  return database.transaction(async () => {
    const store = await loadStore(database);
    const ctx = { id: prefix => `${prefix}_${crypto.randomUUID()}`, at: now(), actorId: null };
    const applied = applyReferralMapping(store, ctx);
    if (applied.applied) {
      store.auditLog.push({ id: ctx.id('aud'), at: ctx.at, actorId: null, actorRole: 'system', action: 'referral.mapping_applied',
        entityType: 'client_referral', entityId: 'mapping', detail: { mapped: applied.applied, skipped: applied.skip } });
      await saveStore(database, store);
    }
    return { dryRun: false, ...applied };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let database;
  try { database = createDatabase(); console.log(JSON.stringify(await runReferralMapping(process.argv.slice(2), database), null, 2)); }
  catch (error) { console.error(error.code || error.message); process.exitCode = 1; }
  finally { await database?.close(); }
}
