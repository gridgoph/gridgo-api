import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { up } from '../migrations/1796560100000_shop_home_offer_reads.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;
const INDEX = 'orders_shop_acceptance_supplier_idx';

/** Runs a migration the way node-pg-migrate does outside a transaction: each queued step on its own. */
async function migrate(db, { lookup = sql => db.query(sql).then(result => result.rows) } = {}) {
  const steps = [];
  const pgm = { noTransaction() {}, sql: text => steps.push(text), db: { select: lookup, query: sql => db.query(sql) } };
  await up(pgm);
  for (const step of steps) await db.query(step);
}
const state = async db => (await db.query(`SELECT i.indisvalid AS valid, i.indisunique AS unique FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1`, [INDEX])).rows[0];

/** An interrupted concurrent build leaves an invalid index under the migration's name. */
async function leaveInvalidIndex(db) {
  await db.query(`DROP INDEX IF EXISTS ${INDEX}`);
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.orders.push({ ...structuredClone(store.orders[0]), id: 'order_twin' });
  await db.transaction(() => saveStore(db, store));
  await db.query(`UPDATE orders SET data = data || '{"shopAcceptance":{"supplierId":"same_shop"}}'::jsonb
    WHERE id IN (SELECT id FROM orders ORDER BY id LIMIT 2)`);
  await assert.rejects(db.query(`CREATE UNIQUE INDEX CONCURRENTLY ${INDEX} ON orders ((data #>> '{shopAcceptance,supplierId}')) WHERE data ? 'shopAcceptance'`));
  assert.deepEqual(await state(db), { valid: false, unique: true });
}

test('the Home offer index migration replaces an invalid index left by an interrupted build', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await leaveInvalidIndex(db);
  await migrate(db);
  assert.deepEqual(await state(db), { valid: true, unique: false });
  // A rerun over a valid index keeps it and succeeds.
  await migrate(db);
  assert.deepEqual(await state(db), { valid: true, unique: false });
});

test('the Home offer index migration fails rather than record an invalid index', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await leaveInvalidIndex(db);
  // An invalid index that appears after the migration looked for one.
  await assert.rejects(migrate(db, { lookup: async () => [] }), /orders_shop_acceptance_supplier_idx/);
  await migrate(db);
  assert.deepEqual(await state(db), { valid: true, unique: false });
});
