import { pathToFileURL } from 'node:url';
import { appendAudit } from './audit.js';
import { createDatabase } from './database.js';
import { loadStore, saveStore } from './postgres-store.js';

export async function setDesignTester(args, database) {
  const [userId, mode, flag, ...words] = args;
  const reason = words.join(' ').trim();
  if (!userId || !['--on', '--off'].includes(mode) || flag !== '--reason' || !reason || reason.length > 500) {
    throw new Error('Usage: npm run design-preview:set -- <userId> --on|--off --reason <reason>');
  }
  return database.transaction(async () => {
    const store = await loadStore(database);
    const target = store.users.find(user => user.id === userId);
    const enabled = mode === '--on';
    if (!target || (enabled && (target.accountStatus ?? 'active') !== 'active')) {
      throw new Error('Choose an existing, active GRIDGO account');
    }
    const {rows: [old]} = await database.query(
      'SELECT enabled FROM design_preview_accounts WHERE user_id=$1 FOR UPDATE', [userId]);
    if ((old?.enabled ?? false) === enabled) return {enabled, changed: false};
    await database.query(`
      INSERT INTO design_preview_accounts (user_id, enabled) VALUES ($1, $2)
      ON CONFLICT (user_id) DO UPDATE SET enabled=EXCLUDED.enabled, updated_at=now()`, [userId, enabled]);
    appendAudit(store, {actor: {role: 'system'}, action: 'design_preview.access',
      entityType: 'user', entityId: userId, reason,
      before: {enabled: !enabled}, after: {enabled}});
    await saveStore(database, store);
    return {enabled, changed: true};
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let database;
  try {
    database = createDatabase();
    console.log(JSON.stringify(await setDesignTester(process.argv.slice(2), database)));
  } catch (error) {
    console.error(error.code || error.message);
    process.exitCode = 1;
  } finally {
    await database?.close();
  }
}
