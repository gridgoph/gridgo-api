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

test('a writable hit shares a frozen baseline on a read snapshot', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await loadStore(db);
  const queries = recordQueries(db);
  const store = await cachedLoad(queries, () => loadStore(db));
  const baseline = originalDomainStore(store);
  assert.ok(Object.isFrozen(baseline) && Object.isFrozen(baseline.users[0]));
  assert.throws(() => { baseline.users[0].name = 'changed'; }, TypeError);
  assert.equal(Object.isFrozen(store.users[0]), false);
  store.users.find(user => user.id === 'client').name = 'Changed in memory';
  assert.equal(name(baseline, 'client'), 'client');
});

test('a domain write transaction reads live even when the cache is warm, and saves', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await loadReadOnlyStore(db);
  const queries = recordQueries(db);
  queries.reset();
  await db.transaction(async () => {
    const store = await loadStore(db);
    assert.equal(readTables(queries.texts), 1, 'a READ COMMITTED load never takes cached rows');
    assert.equal(queries.texts.some(text => /pg_current_snapshot/.test(text)), false);
    store.users.find(user => user.id === 'client').name = 'Saved live';
    await saveStore(db, store);
  });
  assert.equal(name(await loadReadOnlyStore(db), 'client'), 'Saved live');
});

test('a write that races a commit outside the domain lock keeps that commit', { skip }, async t => {
  // Regression: a READ COMMITTED writer once took rows cached before another
  // connection committed, while later statements in the same transaction saw
  // the commit; save() then wrote the stale name back.
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  t.after(() => other.end());
  await loadReadOnlyStore(db);
  const original = db.query;
  await cachedLoad(recordQueries(db), () => loadReadOnlyStore(db));
  db.query = original;
  let raced = false;
  db.query = async (text, values) => {
    const result = await original(text, values);
    // Right after the loader's first statement, before it reads users.
    if (!raced && /FROM legal_versions/.test(String(text)) && db.inWriteTransaction()) {
      raced = true;
      await other.query("UPDATE users SET name = 'Concurrent commit' WHERE id = 'client'");
    }
    return result;
  };
  try {
    await db.transaction(async () => {
      const store = await loadStore(db);
      assert.equal(name(store, 'client'), 'Concurrent commit');
      store.users.find(user => user.id === 'client').phone = '+639170000000';
      await saveStore(db, store);
    });
  } finally {
    db.query = original;
  }
  assert.ok(raced);
  const { rows: [row] } = await other.query("SELECT name, phone FROM users WHERE id = 'client'");
  assert.deepEqual({ ...row }, { name: 'Concurrent commit', phone: '+639170000000' });
});

test('a SERIALIZABLE transaction reads its tables even when the cache is warm', { skip }, async t => {
  // PostgreSQL tracks a serializable transaction's reads only if it runs them.
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set('options', '-c default_transaction_isolation=serializable');
  const db = createDatabase({ ...process.env, DATABASE_URL: url.toString() });
  t.after(() => db.close());
  await setup(db);
  await loadReadOnlyStore(db);
  const queries = recordQueries(db);
  await cachedLoad(queries, () => loadReadOnlyStore(db));
  queries.reset();
  await db.transaction(async () => {
    assert.equal((await db.query("SELECT current_setting('transaction_isolation') AS level")).rows[0].level, 'serializable');
    await loadStore(db);
    db.markRollback();
  });
  assert.equal(readTables(queries.texts), 1);
});

test('a cache hit hydrates a missing legacy shop owner exactly as a miss does', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  // The supplier lost its self-owner row (legacy or SQL-provisioned); the
  // replacement shop's owner row is marked removed and must stay removed.
  await db.query("DELETE FROM shop_memberships WHERE shop_id = 'supplier' AND user_id = 'supplier'");
  await db.query("UPDATE shop_memberships SET status = 'removed' WHERE shop_id = 'replacement' AND user_id = 'replacement'");
  clearCompleteStoreCache(db);
  const owners = store => store.shopMemberships
    .filter(row => ['supplier', 'replacement'].includes(row.shopId))
    .map(row => `${row.shopId}:${row.userId}:${row.role}:${row.status}`).sort();
  const queries = recordQueries(db);
  const miss = await loadStore(db);
  assert.equal(readTables(queries.texts), 1);
  const hit = await cachedLoad(queries, () => loadStore(db));
  assert.deepEqual(owners(miss), ['replacement:replacement:owner:removed', 'supplier:supplier:owner:active']);
  assert.deepEqual(owners(hit), owners(miss));
  assert.deepEqual(owners(originalDomainStore(hit)), owners(originalDomainStore(miss)));
  assert.deepEqual(hit.shopMemberships, miss.shopMemberships);
});

test('a domain transaction that writes nothing leaves the cache valid and assigns no xid', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await loadReadOnlyStore(db);
  const queries = recordQueries(db);
  for (let attempt = 0; ; attempt++) {
    queries.reset();
    await db.transaction(() => loadStore(db));
    assert.equal(queries.texts.some(text => /pg_current_xact_id\(\)/.test(text)), false, 'the write transaction never asks for an xid');
    queries.reset();
    await loadReadOnlyStore(db);
    if (readTables(queries.texts) === 0) break;
    assert.ok(attempt < 5, 'a domain transaction that wrote nothing invalidated the cache');
  }
});

test('GRIDGO_COMPLETE_STORE_CACHE=off reads every load live', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  const previous = process.env.GRIDGO_COMPLETE_STORE_CACHE;
  process.env.GRIDGO_COMPLETE_STORE_CACHE = 'off';
  t.after(() => { if (previous === undefined) delete process.env.GRIDGO_COMPLETE_STORE_CACHE; else process.env.GRIDGO_COMPLETE_STORE_CACHE = previous; });
  const queries = recordQueries(db);
  await loadReadOnlyStore(db);
  await loadReadOnlyStore(db);
  assert.equal(readTables(queries.texts), 2);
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

test('after a failed shared fill one waiter reads again and the others share it', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  const original = db.query;
  t.after(() => { db.query = original; });
  for (let attempt = 0; ; attempt++) {
    clearCompleteStoreCache(db);
    let audits = 0, failed = false;
    db.query = (text, values) => {
      if (/FROM audit_log\s*$/.test(String(text))) {
        audits++;
        if (!failed) { failed = true; return Promise.reject(new Error('injected fill failure')); }
      }
      return original(text, values);
    };
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => loadReadOnlyStore(db)));
    db.query = original;
    const rejected = results.filter(result => result.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /injected fill failure/);
    if (audits === 2) {
      for (const result of results.filter(result => result.status === 'fulfilled')) assert.equal(name(result.value, 'client'), 'client');
      break;
    }
    assert.ok(attempt < 5, `a failed fill was retried by ${audits - 1} waiters, not one`);
  }
});

test('the first writable load of a snapshot keeps its own baseline; the second shares a frozen one', { skip }, async t => {
  // A write path that commits after its one load (uploads, attach) must not
  // pay to freeze a baseline nobody will reuse.
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  const queries = recordQueries(db);
  for (let attempt = 0; ; attempt++) {
    clearCompleteStoreCache(db);
    queries.reset();
    const first = await loadStore(db);
    const second = await loadStore(db);
    if (readTables(queries.texts) !== 1) { assert.ok(attempt < 5); continue; }
    assert.equal(Object.isFrozen(originalDomainStore(first)), false);
    assert.equal(Object.isFrozen(originalDomainStore(second)), true);
    assert.deepEqual(originalDomainStore(second).users, originalDomainStore(first).users);
    break;
  }
});

test('a final save retires only its own complete write graph after persisting the diff', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setup(db);
  await db.transaction(async () => {
    const store = await loadStore(db);
    const client = store.users.find(row => row.id === 'client');
    client.name = 'First edit';
    await saveStore(db, store);
    assert.equal(name(originalDomainStore(store), 'client'), 'First edit');
    client.name = 'Final edit';
    await saveStore(db, store, { finalSave: true });
    assert.equal(originalDomainStore(store), undefined);
    assert.equal(name(store, 'client'), 'Final edit');
    await assert.rejects(saveStore(db, store), /read-only/);
  });
  assert.equal(name(await loadStore(db), 'client'), 'Final edit');
});
