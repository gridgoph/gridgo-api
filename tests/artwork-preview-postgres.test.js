import test from 'node:test';
import { Readable } from 'node:stream';
import { resetDatabase } from './fixtures/reset-database.js';
import { previewPdf } from './helpers/preview-fixtures.mjs';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore, loadHotReadStore, readFileRecord, saveArtworkPreviewPage, loadColourSourceStore, saveColourAnalysisDirect } from '../src/postgres-store.js';
import { createArtworkPreviews } from '../src/artwork-preview.js';
import { createColourWorker } from '../src/colour-worker.js';
import { queueColourRequest, sourceColourRequest } from '../src/colour-analysis.js';
import { authorizeFileRead } from '../src/attachments.js';
import { createFileRetention } from '../src/file-retention.js';

const DATABASE_URL = process.env.DATABASE_URL;
test('deleting artwork during conversion cannot recreate original or derived bytes', { skip: !DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users CASCADE');
  await db.transaction(async () => {
    const store = await loadStore(db);
    store.users.push({ id: 'preview-owner', clerkUserId: 'clerk_preview_owner', role: 'client', accountType: 'individual', email: 'owner@preview.test', name: 'Owner', createdAt: '2026-10-01T00:00:00Z' });
    store.files.push({ fileId: 'preview-file', purpose: 'artwork', ownerId: 'preview-owner', state: 'ready', size: 10, detectedContentType: 'application/pdf', declaredContentType: 'application/pdf', objectKey: 'private/file.pdf', originalFilename: 'file.pdf', createdAt: '2026-10-01T00:00:00Z', references: [] });
    await saveStore(db, store);
  });
  const objects = new Set(['private/file.pdf']);
  let started; const rendering = new Promise(resolve => { started = resolve; });
  let release; const rendered = new Promise(resolve => { release = resolve; });
  const storage = { deleteObject: async key => objects.delete(key), putObject: async ({ key }) => objects.add(key) };
  const load = () => loadStore(db), save = store => saveStore(db, store);
  const previews = createArtworkPreviews({ database: db, readFile: (id, opts) => readFileRecord(db, id, opts), savePage: (...args) => saveArtworkPreviewPage(db, ...args), storage, render: async () => { started(); await rendered; return Buffer.from('png'); } });
  const resolving = previews.resolve('preview-file', { loadRead: () => loadHotReadStore(db, 'clerk_preview_owner', '/files/preview-file/preview-url'), sourcePath: '/unused-in-this-render-race-test', authorize: (store, file) => authorizeFileRead({ id: 'preview-owner', role: 'client' }, store, file) });
  // Attach rejection handler immediately; the fixture pauses only the renderer.
  const refused = assert.rejects(resolving, { code: 'file_not_found' });
  await rendering;
  const retention = createFileRetention({ database: db, load, save, storage, id: () => 'preview-audit' });
  await retention.deleteEarly('preview-file', { id: 'preview-owner', role: 'super_admin' }, 'Deletion race test');
  release(); await refused;
  assert.equal(objects.size, 0);
  assert.equal((await load()).files.find(file => file.fileId === 'preview-file').state, 'deleted');
});

async function previewFixture(t, source = {}) {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users CASCADE');
  await db.transaction(async () => {
    const store = await loadStore(db);
    store.users.push({ id: 'preview-owner', clerkUserId: 'clerk_preview_owner', role: 'client',
      accountType: 'individual', email: 'owner@preview.test', name: 'Owner', createdAt: '2026-10-01T00:00:00Z' });
    store.files.push({ fileId: 'preview-file', purpose: 'artwork', ownerId: 'preview-owner', state: 'ready',
      size: 3, declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
      objectKey: 'private/file.pdf', originalFilename: 'file.pdf',
      createdAt: '2026-10-01T00:00:00Z', ...source });
    await saveStore(db, store);
  });
  return db;
}

test('a stale upload colour save preserves the published PDF preview for the next reader', { skip: !DATABASE_URL }, async t => {
  const bytes = previewPdf();
  const source = { purpose: 'artwork', state: 'ready', detectedContentType: 'application/pdf', size: bytes.length, detected: {} };
  queueColourRequest(source, sourceColourRequest({}), '2026-10-01T00:00:00Z');
  const db = await previewFixture(t, source);
  const previewDb = createDatabase({ DATABASE_URL }); t.after(() => previewDb.close());
  const objects = new Map([['private/file.pdf', bytes]]);
  const writes = [];
  const storage = {
    statObject: async key => ({ size: objects.get(key).length }),
    getObject: async key => Readable.from(objects.get(key)),
    putObject: async ({ key, body }) => { objects.set(key, body); writes.push(key); },
    presignGet: async key => ({ url: key }),
  };
  const previews = createArtworkPreviews({
    database: previewDb, storage, readFile: (id, opts) => readFileRecord(previewDb, id, opts),
    savePage: (...args) => saveArtworkPreviewPage(previewDb, ...args),
  });
  const drain = createColourWorker({
    database: db, storage, loadSource: id => loadColourSourceStore(db, id),
    saveDirect: async (database, file, output) => {
      // Commit on a separate connection after the worker's last read, before its UPDATE.
      assert.equal(file.preview, undefined);
      await previews.prewarm(file.fileId);
      await saveColourAnalysisDirect(database, file, output);
    },
  });
  await drain();
  const file = await readFileRecord(db, 'preview-file');
  assert.equal(file.colourAnalyses[0].status, 'ready');
  assert.equal(file.detected.pageCount, 2);
  const signed = await previews.resolve(file.fileId);
  assert.equal(signed.url, 'private/file.pdf.preview-v1.png');
  assert.deepEqual(writes, [signed.url], 'the reader reuses the warm PNG');
  assert.equal(file.preview.status, 'ready');
  assert.equal(file.preview.size, objects.get(signed.url).length);
});

test('preview publication finishes under a held domain lock and survives its stale file save', { skip: !DATABASE_URL }, async t => {
  const db = await previewFixture(t);
  let signalRead, releaseSave;
  const read = new Promise(resolve => { signalRead = resolve; });
  const maySave = new Promise(resolve => { releaseSave = resolve; });
  const saving = db.transaction(async () => {
    const store = await loadStore(db);
    signalRead();
    await maySave;
    store.files.find(file => file.fileId === 'preview-file').savedAt = '2026-10-01T00:01:00Z';
    await saveStore(db, store);
  });
  await read;
  const storage = { putObject: async () => {}, statObject: async () => ({ size: 3 }), presignGet: async () => ({ url: 'signed' }) };
  const previews = createArtworkPreviews({
    database: db, readFile: (id, opts) => readFileRecord(db, id, opts),
    savePage: (...args) => saveArtworkPreviewPage(db, ...args), storage, render: async () => Buffer.from('png'),
  });
  let timer;
  try {
    const result = await Promise.race([
      previews.resolve('preview-file', { sourcePath: '/unused',
        loadRead: () => loadHotReadStore(db, 'clerk_preview_owner', '/files/preview-file/preview-url'),
        authorize: (store, file) => authorizeFileRead({ id: 'preview-owner', role: 'client' }, store, file) }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('preview waited for the domain lock')), 5000); }),
    ]);
    assert.equal(result.url, 'signed');
  } finally {
    clearTimeout(timer);
    releaseSave();
    await saving;
  }
  const file = await readFileRecord(db, 'preview-file');
  assert.equal(file.preview.status, 'ready');
  assert.equal(file.savedAt, '2026-10-01T00:01:00Z');
});
