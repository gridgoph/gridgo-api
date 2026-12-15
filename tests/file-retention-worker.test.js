import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileRetention } from '../src/file-retention.js';
import { DOCX_CONTENT_TYPE } from '../src/docx.js';

function fixture({ enabled = false, failDelete = false } = {}) {
  let saved = { files: ['artwork', 'payment_proof', 'catalog_item_photo'].map((purpose) => ({
    fileId: purpose, purpose, ownerId: 'client', state: 'ready', objectKey: `private/${purpose}`,
    createdAt: '2020-01-01T00:00:00Z', references: purpose === 'catalog_item_photo' ? [] : [{ type: 'order', id: 'order' }],
  })), orders: [{ id: 'order', clientId: 'client', state: 'completed', completedAt: '2020-01-01T00:00:00Z' }], auditLog: [] };
  const objects = new Set(saved.files.map((file) => file.objectKey));
  let commits = 0;
  const database = { transaction: async (fn) => { const before = structuredClone(saved); try { return await fn(); } catch (error) { saved = before; throw error; } } };
  const worker = createFileRetention({ database, load: async () => structuredClone(saved),
    save: async (store) => { saved = structuredClone(store); commits++; },
    storage: { deleteObject: async (key) => { if (failDelete) throw new Error('unavailable'); objects.delete(key); } },
    enabled, now: () => '2026-10-04T00:00:00Z', id: () => `audit-${commits}` });
  return { worker, objects, get store() { return saved; }, get commits() { return commits; },
    hold: () => { saved.issues = [{ orderId: 'order', status: 'open' }]; } };
}
test('dry run counts each purpose without storage or metadata writes even when enabled', async () => {
  const f = fixture({ enabled: true }); const before = structuredClone(f.store);
  const report = await f.worker.run({ dryRun: true });
  assert.equal(report.total, 3); assert.deepEqual(report.byPurpose, { artwork: 1, payment_proof: 1, catalog_item_photo: 1 });
  assert.deepEqual(f.store, before); assert.equal(f.commits, 0); assert.equal(f.objects.size, 3);
});
test('saved artwork is skipped while unsaved files expire; legacy early retries cannot delete saved bytes', async () => {
  const f = fixture({ enabled: true });
  f.store.files[0].savedAt = '2020-01-01T00:00:00Z';
  const result = await f.worker.run({ dryRun: false });
  assert.equal(result.deleted, 2);
  assert.equal(f.store.files[0].state, 'ready');
  assert.ok(f.objects.has('private/artwork'));
  Object.assign(f.store.files[0], { state: 'delete_pending', deletionSource: 'early' });
  assert.equal(await f.worker.finishPending('artwork'), false);
});
test('own deletion of saved unattached artwork frees bytes with automatic cleanup off', async () => {
  const f = fixture();
  Object.assign(f.store.files[0], { savedAt: '2020-01-01T00:00:00Z', references: [] });
  f.store.orders = [];
  await f.worker.deleteEarly('artwork', { id: 'client', role: 'client' });
  assert.equal(f.store.files[0].state, 'deleted');
  assert.ok(!f.objects.has('private/artwork'));
});
test('account closure deletes saved files only after open orders and case holds clear, even with cleanup off', async () => {
  const f = fixture();
  Object.assign(f.store.files[0], { savedAt: null, savedFileDeletionRequestedAt: '2020-01-01T00:00:00Z' });
  f.store.orders[0].state = 'production';
  await f.worker.reconcile();
  assert.equal(f.store.files[0].state, 'ready');
  f.store.orders[0].state = 'completed'; f.hold();
  await f.worker.reconcile();
  assert.equal(f.store.files[0].state, 'ready');
  f.store.issues = [];
  await f.worker.reconcile();
  assert.equal(f.store.files[0].state, 'deleted');
  assert.ok(!f.objects.has('private/artwork'));
  assert.equal(f.store.files[1].state, 'ready', 'money evidence is untouched');
});
test('a saved-file delete retry rechecks open work after a storage outage', async () => {
  const f = fixture({ failDelete: true }); f.store.files[0].savedAt = '2020-01-01T00:00:00Z';
  await assert.rejects(f.worker.deleteEarly('artwork', { id: 'client', role: 'client' }));
  f.store.orders[0].state = 'production';
  // Retry must refuse before contacting unavailable storage again.
  assert.equal(await f.worker.finishPending('artwork'), false);
});
test('abandoned opted-in upload reservations expire under the unchanged grace policy', async () => {
  const f = fixture({ enabled: true });
  Object.assign(f.store.files[0], { state: 'pending_upload', saveToMyFilesRequestedAt: '2020-01-01T00:00:00Z', references: [] });
  f.store.orders = [];
  await f.worker.run({ dryRun: false });
  assert.equal(f.store.files[0].state, 'deleted');
});
test('account-closure retries preserve newly opened cases and cancel neither money nor evidence retention', async () => {
  const f = fixture();
  Object.assign(f.store.files[0], { savedFileDeletionRequestedAt: '2020-01-01T00:00:00Z',
    state: 'delete_pending', deletionSource: 'account_closed' });
  f.hold();
  assert.equal(await f.worker.finishPending('artwork'), false);
  assert.ok(f.objects.has('private/artwork'));
  f.store.issues = [];
  assert.equal(await f.worker.finishPending('artwork'), true);
  assert.equal(f.store.files[1].state, 'ready');
});
test('real cleanup is OFF by default, including an explicit execution request', async () => {
  const f = fixture(); const report = await f.worker.run({ dryRun: false });
  assert.equal(report.dryRun, true); assert.equal(report.deletionEnabled, false);
  assert.equal(f.commits, 0); assert.equal(f.objects.size, 3);
});
test('enabled cleanup removes bytes, tombstones rows, and records audit', async () => {
  const f = fixture({ enabled: true }); const report = await f.worker.run({ dryRun: false });
  assert.equal(report.deleted, 3); assert.equal(f.objects.size, 0);
  assert.ok(f.store.files.every((file) => file.state === 'deleted' && !file.objectKey));
  assert.equal(f.store.auditLog.filter((row) => row.action === 'file.retention_delete').length, 3);
});
test('Super Admin early deletion persists reason before storage failure; retry checks newly opened cases', async () => {
  const f = fixture({ failDelete: true });
  await assert.rejects(f.worker.deleteEarly('artwork', { id: 'admin', role: 'super_admin' }, '  Duplicate evidence  '));
  assert.equal(f.store.files[0].state, 'delete_pending');
  const audit = f.store.auditLog.find((row) => row.action === 'file.early_delete');
  assert.equal(audit.reason, 'Duplicate evidence'); assert.equal(audit.actorId, 'admin');
  f.hold(); assert.equal(await f.worker.finishPending('artwork'), false);
  assert.equal(f.objects.size, 3);
});
test('client early deletion is audited and open-case protection covers pending retries', async () => {
  const f = fixture(); await f.worker.deleteEarly('artwork', { id: 'client', role: 'client' });
  assert.equal(f.store.files[0].state, 'deleted');
  assert.equal(f.store.auditLog.find((row) => row.action === 'file.early_delete').actorRole, 'client');
  await assert.rejects(f.worker.deleteEarly('payment_proof', { id: 'client', role: 'client' }), { code: 'forbidden' });
});

test('disabled automatic deletion also protects queued retention work during boot reconciliation', async () => {
  const f = fixture();
  Object.assign(f.store.files[0], { state: 'delete_pending', deletionSource: 'retention' });
  await f.worker.reconcile();
  assert.equal(f.store.files[0].state, 'delete_pending'); assert.equal(f.objects.size, 3);
  assert.equal(f.commits, 0);
});
test('pending uploads remain untouched while cleanup is disabled', async () => {
  const f = fixture(); f.store.files[0].state = 'pending_upload';
  await f.worker.reconcile(); await f.worker.run({ dryRun: false });
  assert.equal(f.store.files[0].state, 'pending_upload'); assert.equal(f.objects.size, 3);
});
test('open cases are excluded from dry-run counts and enabled storage cleanup', async () => {
  const f = fixture({ enabled: true }); f.hold();
  const report = await f.worker.run({ dryRun: false });
  assert.deepEqual(report.byPurpose, { catalog_item_photo: 1 }); assert.equal(report.deleted, 1);
  assert.equal(f.store.files[0].state, 'ready'); assert.equal(f.store.files[1].state, 'ready');
  assert.equal(f.objects.size, 2);
});

test('optional client reason never turns a valid deletion into a server error', async () => {
  const f = fixture();
  await f.worker.deleteEarly('artwork', { id: 'client', role: 'client' }, 42);
  assert.equal(f.store.files[0].state, 'deleted');
});

test('legacy pending deletions cannot bypass the default-off rollout gate', async () => {
  const f = fixture(); f.store.files[0].state = 'delete_pending';
  await f.worker.reconcile();
  assert.equal(f.store.files[0].state, 'delete_pending');
  assert.equal(f.objects.size, 3); assert.equal(f.commits, 0);
});
test('legacy pending deletions must qualify under retention and receive a new audit intent', async () => {
  const f = fixture({ enabled: true });
  f.store.files[0].state = 'delete_pending'; f.store.orders[0].state = 'production';
  f.store.files[2].state = 'delete_pending';
  await f.worker.reconcile();
  assert.equal(f.objects.size, 3);
  const report = await f.worker.run({ dryRun: false });
  assert.equal(report.deleted, 1);
  assert.equal(f.store.files[0].state, 'delete_pending');
  assert.equal(f.store.files[2].state, 'deleted');
  assert.equal(f.store.auditLog[0].action, 'file.retention_delete');
});

test('a restored active account cancels eligibility of a queued verification cleanup', async () => {
  const f = fixture({ enabled: true });
  Object.assign(f.store.files[0], { purpose: 'verification_document', state: 'delete_pending', deletionSource: 'retention', references: [{ type: 'user', id: 'client' }] });
  f.store.users = [{ id: 'client', accountStatus: 'active' }];
  assert.equal(await f.worker.finishPending('artwork'), false);
  assert.equal(f.store.files[0].state, 'delete_pending'); assert.equal(f.objects.size, 3);
});


for (const type of ['application/pdf', DOCX_CONTENT_TYPE]) test(`derived previews (${type}) share holds and are removed even without a committed preview descriptor`, async () => {
  const f = fixture({ enabled: true });
  f.store.files[0].detectedContentType = type;
  const derived = `${f.store.files[0].objectKey}.preview-v1.png`;
  f.objects.add(derived);
  f.hold();
  await assert.rejects(f.worker.deleteEarly('artwork', { id: 'admin', role: 'super_admin' }, 'Reason'), { code: 'file_retention_hold' });
  await f.worker.run({ dryRun: false });
  assert.ok(f.objects.has(derived));
  f.store.issues = [];
  await f.worker.deleteEarly('artwork', { id: 'admin', role: 'super_admin' }, 'Reason');
  assert.ok(!f.objects.has(derived));
  assert.equal(f.store.files[0].state, 'deleted');
});

test('live category requests block saved-file deletion and retries until the last request ends', async () => {
  const f = fixture({ enabled: true });
  const art = f.store.files[0];
  f.store.orders = [];
  const client = { id: 'client', role: 'client' };
  const requests = f.store.orderFlowRequests = ['waiting', 'discussing', 'agreed'].map(status =>
    ({ id: status, status, expiresAt: '2026-10-05T00:00:00.000Z', input: { fileIds: [art.fileId] } }));
  art.references = requests.map(r => ({ type: 'order_flow_request', id: r.id, field: 'artwork' }));
  Object.assign(art, { savedAt: art.createdAt });
  await assert.rejects(f.worker.deleteEarly(art.fileId, client), { code: 'file_in_use' });
  Object.assign(f.store.files[0], { state: 'delete_pending', deletionSource: 'saved_file' });
  assert.equal(await f.worker.finishPending(art.fileId), false);
  assert.ok(f.objects.has('private/artwork'));
  f.store.orderFlowRequests[0].status = 'declined';
  f.store.orderFlowRequests[1].bigOrder = { status: 'closed' };
  assert.equal(await f.worker.finishPending(art.fileId), false);
  f.store.orderFlowRequests[2].expiresAt = '2026-10-04T00:00:00.000Z';
  assert.equal(await f.worker.finishPending(art.fileId), true);
  assert.ok(!f.objects.has('private/artwork'));
});
