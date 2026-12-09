import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { setupSaveParity, saveParityApi, saveRows } from './fixtures/save-parity.js';

const skip = !process.env.DATABASE_URL;
// The API before upload metadata left the domain lock (dev after PR #601).
const baseline = '59858304c3';
const bytes = await fs.readFile(new URL('./fixtures/artwork-check/pixel.jpg', import.meta.url));
const uploadStorage = (req, res) => {
  if (req.method === 'PUT') {
    req.resume();
    req.on('end', () => { res.writeHead(200, { ETag: '"fixture"' }); res.end(); });
  } else if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Length': bytes.length, ETag: '"fixture"' });
    res.end();
  } else {
    res.writeHead(req.method === 'DELETE' ? 204 : 404);
    res.end();
  }
};
const form = (purpose, save = false) => {
  const f = new FormData();
  f.append('purpose', purpose);
  if (save) f.append('saveToMyFiles', 'true');
  f.append('file', new Blob([bytes], { type: 'image/jpeg' }), 'phone.jpg');
  return f;
};

test('upload metadata on the owner lock keeps the domain-locked responses and rows for every app purpose', { skip }, async (t) => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  for (const input of [
    { who: 'client', purpose: 'artwork' },
    { who: 'client', purpose: 'artwork', save: true },
    { who: 'client', purpose: 'payment_proof' },
    { who: 'client', purpose: 'client_verification_document' },
    { who: 'client', purpose: 'client_shop_chat_attachment' },
    { who: 'client', purpose: 'support_chat_image' },
    { who: 'client', purpose: 'delivery_chat_image' },
    { who: 'supplier', purpose: 'production_photo' },
    { who: 'supplier', purpose: 'finished_product_photo' },
    { who: 'supplier', purpose: 'packing_photo' },
    { who: 'supplier', purpose: 'supplier_invoice' },
    { who: 'supplier', purpose: 'legal_document' },
    { who: 'rider', purpose: 'delivery_photo' },
    { who: 'rider', purpose: 'delivery_package_photo' },
    { who: 'rider', purpose: 'handoff_signature' },
    { who: 'rider', purpose: 'rider_verification_document' },
  ]) {
    const answers = [];
    for (const old of [true, false]) {
      await setupSaveParity(db);
      const cleanup = [];
      try {
        const api = await saveParityApi({ after: (fn) => cleanup.push(fn) }, false, {
          sourceRef: old ? baseline : null, storageHandler: uploadStorage, disableColour: true,
        });
        const result = await api(input.who, 'POST', '/files', form(input.purpose, input.save));
        answers.push({ status: result.status, body: result.body, rows: await saveRows(db) });
      } finally {
        for (const close of cleanup.splice(0).reverse()) await close();
      }
    }
    assert.deepEqual(answers[1], answers[0], JSON.stringify(input));
  }
});

test('an upload completes while a long mutation holds the domain lock, and neither write is lost', { skip }, async (t) => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  const api = await saveParityApi(t, false, { storageHandler: uploadStorage, disableColour: true });
  const before = Number((await db.query("SELECT row_count FROM store_collection_counts WHERE name='files'")).rows[0].row_count);
  let release, loaded;
  const mayCommit = new Promise((resolve) => { release = resolve; });
  const storeLoaded = new Promise((resolve) => { loaded = resolve; });
  // A complete-store mutation: it loads before the upload and saves after it.
  const mutation = db.transaction(async () => {
    const store = await loadStore(db);
    store.users.find((user) => user.id === 'client').name = 'Renamed during upload';
    loaded();
    await mayCommit;
    await saveStore(db, store);
  });
  await storeLoaded;
  // Before this change both uploads queued behind the held domain lock.
  let timer;
  const uploads = await Promise.race([
    Promise.all([
      api('client', 'POST', '/files', form('artwork')),
      api('supplier', 'POST', '/files', form('production_photo')),
    ]),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('upload waited for the domain lock')), 15_000); }),
  ]).finally(() => { clearTimeout(timer); release(); });
  for (const upload of uploads) assert.equal(upload.status, 201, JSON.stringify(upload.body));
  await mutation;
  const files = (await db.query('SELECT file_id, state, position FROM files WHERE file_id=ANY($1::text[]) ORDER BY position',
    [uploads.map((upload) => upload.body.file.fileId)])).rows;
  assert.deepEqual(files.map((row) => row.state), ['ready', 'ready']);
  assert.deepEqual(files.map((row) => row.position).sort(), [before, before + 1]);
  assert.equal((await db.query("SELECT name FROM users WHERE id='client'")).rows[0].name, 'Renamed during upload');
  const layout = (await db.query("SELECT row_count, positions_contiguous FROM store_collection_counts WHERE name='files'")).rows[0];
  assert.deepEqual(layout, { row_count: before + 2, positions_contiguous: true });
  // The complete store still reads both uploads after the stale save.
  const store = await db.snapshot(() => loadStore(db));
  for (const upload of uploads) assert.ok(store.files.some((file) => file.fileId === upload.body.file.fileId));
});

test('a complete save that appends a file during an upload takes the next position, not its stale index', { skip }, async (t) => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  const api = await saveParityApi(t, false, { storageHandler: uploadStorage, disableColour: true });
  const before = Number((await db.query("SELECT row_count FROM store_collection_counts WHERE name='files'")).rows[0].row_count);
  let release, loaded;
  const mayCommit = new Promise((resolve) => { release = resolve; });
  const storeLoaded = new Promise((resolve) => { loaded = resolve; });
  // The colour worker's complete-store fallback appends its rendered file.
  const mutation = db.transaction(async () => {
    const store = await loadStore(db);
    store.files.push({ ...structuredClone(store.files[0]), fileId: 'file_probe_render', objectKey: 'private/file_probe_render', references: [] });
    loaded();
    await mayCommit;
    await saveStore(db, store);
  });
  await storeLoaded;
  let upload;
  try { upload = await api('client', 'POST', '/files', form('artwork')); } finally { release(); }
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  await mutation;
  const rows = (await db.query('SELECT file_id, position FROM files WHERE file_id=ANY($1::text[]) ORDER BY position',
    [[upload.body.file.fileId, 'file_probe_render']])).rows;
  assert.deepEqual(rows, [
    { file_id: upload.body.file.fileId, position: before },
    { file_id: 'file_probe_render', position: before + 1 },
  ]);
  const layout = (await db.query("SELECT row_count, positions_contiguous FROM store_collection_counts WHERE name='files'")).rows[0];
  assert.deepEqual(layout, { row_count: before + 2, positions_contiguous: true });
});
