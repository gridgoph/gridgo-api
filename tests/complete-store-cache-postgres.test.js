import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createDatabase } from '../src/database.js';
import { loadStore, loadReadOnlyStore, saveStore, originalDomainStore, clearCompleteStoreCache } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;

async function setup(db) {
  await resetDatabase(db, 'TRUNCATE users, platform_settings, voucher_campaigns, promotion_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await db.transaction(() => saveStore(db, fixture()));
  clearCompleteStoreCache(db);
}

/** Records this handle's SQL. The cache is per handle, so patch it in place. */
function recordQueries(db) {
  const original = db.query, texts = [];
  db.query = (text, values) => { texts.push(String(text)); return original(text, values); };
  return { texts, reset: () => { texts.length = 0; } };
}
// The complete loader reads audit_log whole only when it misses the cache.
const readTables = texts => texts.filter(text => /FROM audit_log\s*$/.test(text)).length;
const name = (store, id) => store.users.find(user => user.id === id)?.name;
/**
 * Runs load until one is served from the cache. Background work elsewhere on
 * the cluster (autoanalyze, another database) can end a transaction and so
 * rightly invalidate an entry; each miss refills it, so a hit follows.
 */
async function cachedLoad(queries, load) {
  for (let attempt = 0; attempt < 5; attempt++) {
    queries.reset();
    const store = await load();
    if (readTables(queries.texts) === 0) return store;
  }
  assert.fail('a repeated complete load was never served from the cache');
}

test('a repeated complete load with no commit between is served from the cache, and any commit is seen at once', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  const queries = recordQueries(db);
  const first = await loadReadOnlyStore(db);
  assert.equal(readTables(queries.texts), 1);
  const second = await cachedLoad(queries, () => loadReadOnlyStore(db));
  assert.deepEqual(second.users, first.users);
  assert.deepEqual(second.orders, first.orders);
  assert.equal(name(second, 'client'), 'client');

  // Another connection, as another API process, a CLI or psql would.
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  t.after(() => other.end());
  await other.query("UPDATE users SET name = 'Renamed elsewhere' WHERE id = 'client'");
  queries.reset();
  const third = await loadReadOnlyStore(db);
  assert.equal(readTables(queries.texts), 1, 'a commit invalidates the cache');
  assert.equal(name(third, 'client'), 'Renamed elsewhere');
  assert.equal(name(await loadStore(db), 'client'), 'Renamed elsewhere');

  // A rolled-back transaction ends too: the next load reads again and sees no change.
  await other.query('BEGIN');
  await other.query("UPDATE users SET name = 'Never committed' WHERE id = 'client'");
  await other.query('ROLLBACK');
  queries.reset();
  assert.equal(name(await loadReadOnlyStore(db), 'client'), 'Renamed elsewhere');
});

test('a caller mutating its own store cannot change what the next load returns', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  for (const load of [loadReadOnlyStore, loadStore]) {
    const store = await load(db);
    store.users.find(user => user.id === 'client').name = 'Mutated in memory';
    store.orders[0].timeline.push({ at: new Date().toISOString(), state: 'mutated', by: 'test' });
    store.users.pop();
    const next = await load(db);
    assert.equal(name(next, 'client'), 'client');
    assert.equal(next.orders[0].timeline.length, 1);
    assert.equal(next.users.length, store.users.length + 1);
  }
});

test('a transaction that has written reads its own rows, never the cache', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await loadReadOnlyStore(db);
  const queries = recordQueries(db);
  await db.transaction(async () => {
    await db.query("UPDATE users SET name = 'Own uncommitted write' WHERE id = 'client'");
    queries.reset();
    const store = await loadStore(db);
    assert.equal(readTables(queries.texts), 1);
    assert.equal(name(store, 'client'), 'Own uncommitted write');
    db.markRollback();
  });
  assert.equal(name(await loadReadOnlyStore(db), 'client'), 'client');
});

test('a writable hit shares a frozen baseline, and saving from it writes the change', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await loadStore(db);
  const queries = recordQueries(db);
  await db.transaction(async () => {
    const store = await cachedLoad(queries, () => loadStore(db));
    const baseline = originalDomainStore(store);
    assert.ok(Object.isFrozen(baseline) && Object.isFrozen(baseline.users[0]));
    assert.throws(() => { baseline.users[0].name = 'changed'; }, TypeError);
    assert.equal(Object.isFrozen(store.users[0]), false);
    store.users.find(user => user.id === 'client').name = 'Saved from a hit';
    await saveStore(db, store);
  });
  queries.reset();
  const after = await loadReadOnlyStore(db);
  assert.equal(readTables(queries.texts), 1);
  assert.equal(name(after, 'client'), 'Saved from a hit');
  assert.equal(name(await loadStore(db), 'supplier'), 'supplier');
});

test('a domain transaction that writes nothing leaves the cache valid', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await loadReadOnlyStore(db);
  const queries = recordQueries(db);
  for (let attempt = 0; ; attempt++) {
    await db.transaction(() => loadStore(db));
    queries.reset();
    await loadReadOnlyStore(db);
    if (readTables(queries.texts) === 0) break;
    assert.ok(attempt < 5, 'a domain transaction that wrote nothing invalidated the cache');
  }
  assert.equal(queries.texts.some(text => /pg_current_xact_id\(\)/.test(text)), false, 'no xid is assigned to mark the load');
});

test('facts compared with now() are read on every load, including a cache hit', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await loadReadOnlyStore(db);
  const queries = recordQueries(db);
  await cachedLoad(queries, () => loadReadOnlyStore(db));
  assert.ok(queries.texts.some(text => /FROM legal_versions WHERE document_id='supplier-agreement' AND effective_at<=now\(\)/.test(text)));
  assert.ok(queries.texts.some(text => /FROM survey_launch/.test(text)));
  assert.ok(queries.texts.some(text => /FROM supplier_performance_launch/.test(text)));
});

test('concurrent snapshots of the same state share one table read', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  const queries = recordQueries(db);
  let stores;
  for (let attempt = 0; ; attempt++) {
    clearCompleteStoreCache(db);
    queries.reset();
    stores = await Promise.all(Array.from({ length: 4 }, () => loadReadOnlyStore(db)));
    if (readTables(queries.texts) === 1) break;
    assert.ok(attempt < 5, 'concurrent loads of one snapshot each read every table');
  }
  for (const store of stores.slice(1)) {
    assert.notEqual(store.users, stores[0].users);
    assert.deepEqual(store.users, stores[0].users);
  }
});
