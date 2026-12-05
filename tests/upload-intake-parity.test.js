import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createDatabase } from '../src/database.js';
import {
  loadStore,
  saveStore,
  loadUploadIntakeStore, loadUploadMetadataStore,
  loadClientSaveStore,
} from '../src/postgres-store.js';
import {
  setupSaveParity,
  saveParityApi,
  saveRows,
} from './fixtures/save-parity.js';
import { instrument } from './fixtures/order-reads.js';
import { AT } from './fixtures/reschedule.js';
const skip = !process.env.DATABASE_URL,
  baseline = 'd2c7e393f1add38f8a83066faa9d4a9f010e2dcc';
const bytes = await fs.readFile(
  new URL('./fixtures/artwork-check/pixel.jpg', import.meta.url)
);
const form = (save = false, purpose = 'artwork') => {
  const f = new FormData();
  f.append('purpose', purpose);
  f.append('saveToMyFiles', String(save));
  f.append('file', new Blob([bytes], { type: 'image/jpeg' }), 'phone.jpg');
  return f;
};
export const uploadStorage = (req, res) => {
  if (req.method === 'PUT') {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { ETag: '"fixture"' });
      res.end();
    });
  } else if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Length': bytes.length, ETag: '"fixture"' });
    res.end();
  } else if (req.method === 'DELETE') {
    res.writeHead(204);
    res.end();
  } else {
    res.writeHead(404);
    res.end();
  }
};
test(
  'client intake retains baseline HTTP and money/audit/inbox rows except membership-scoped purpose hints',
  { skip },
  async (t) => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    for (const input of [
      { who: 'client' },
      { who: 'client', save: true },
      { who: 'client', save: true, quota: 1 },
      { who: 'client', save: true, failSql: 'INSERT INTO audit_log' },
      { who: 'client', purpose: 'payment_proof' },
      { who: 'supplier', purpose: 'production_photo' },
      { who: 'supplier', purpose: 'supplier_invoice' },
      { who: 'supplier', purpose: 'supplier_invoice', failSql: 'INSERT INTO audit_log' },
      { who: 'staff', purpose: 'production_photo', shopTeam: true },
      { who: 'rider', purpose: 'delivery_photo' },
      { who: 'ops', purpose: 'payment_qr' },
      { who: 'admin', purpose: 'payment_qr' },
      { who: 'client', purpose: 'invalid' },
    ]) {
      const answers = [];
      for (const old of [true, false]) {
        await setupSaveParity(db);
        if (input.shopTeam)
          await db.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
            VALUES('supplier','staff','staff','active',$1,$1)`, [AT]);
        if (input.quota)
          await db.transaction(async () => {
            const s = await loadStore(db);
            s.settings.savedFilesLimitBytes = input.quota;
            await saveStore(db, s);
          });
        const cleanup = [];
        t.after(async () => {
          for (const close of cleanup.splice(0).reverse()) await close();
        });
        const api = await saveParityApi(
          { after: (fn) => cleanup.push(fn) },
          false,
          {
            sourceRef: old ? baseline : null,
            storageHandler: uploadStorage,
            disableColour: true,
            failSql: input.failSql || null,
          }
        );
        const result = await api(
          input.who,
          'POST',
          '/files',
          form(input.save, input.purpose),
          input.shopTeam ? { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } } : {},
        );
        answers.push({
          status: result.status,
          body: result.body,
          rows: await saveRows(db),
        });
        for (const close of cleanup.splice(0).reverse()) await close();
      }
      if (input.purpose === 'invalid') {
        const clientPurposes = [
          'cash_remedy_qr', 'cash_repayment_proof', 'approval_signature', 'approval_sample_photo', 'artwork', 'mockup', 'payment_proof',
          'refund_qr', 'refund_evidence', 'client_verification_document', 'client_shop_chat_attachment',
          'support_chat_image', 'delivery_chat_image',
        ];
        assert.deepEqual(answers[1].body.allowedPurposes, clientPurposes);
        // The historical API advertised other roles' upload purposes. Only this
        // intentional hint change is exempt from full response and row parity.
        assert.ok(answers[0].body.allowedPurposes.includes('payment_qr'));
        answers[0].body.allowedPurposes = clientPurposes;
      }
      assert.deepEqual(answers[1], answers[0], JSON.stringify(input));
      assert.equal(
        answers[1].status,
        input.failSql
          ? 500
          : input.quota
            ? 409
            : input.purpose === 'invalid'
              ? 400
              : 201,
        JSON.stringify(answers[1].body)
      );
    }
  }
);

test('upload retries replay only the same scoped request and object', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  let puts = 0;
  let bucketChecks = 0;
  let output = '';
  const api = await saveParityApi(t, false, {
    disableColour: true,
    env: { CORS_ALLOWED_ORIGINS: 'http://localhost:19006' },
    onOutput: chunk => { output += chunk; },
    storageHandler: (req, res) => {
      if (req.method === 'PUT') puts++;
      if (req.method === 'HEAD' && /^\/reschedule-test\/?$/.test(req.url)) bucketChecks++;
      uploadStorage(req, res);
    },
  });
  const key = 'upload-retry';
  const requestId = '9d59a788-2b0e-4406-9f08-968794278aa7';
  const initial = await api('client', 'POST', '/files', form(true), {
    key, headers: { Origin: 'http://localhost:19006', 'X-Request-Id': requestId },
  });
  assert.equal(initial.status, 201, JSON.stringify(initial.body));
  const replay = await api('client', 'POST', '/files', form(true), { key });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, initial.body);
  const mismatch = await api('client', 'POST', '/files', form(false), { key });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.error, 'idempotency_key_conflict');
  assert.equal(puts, 1);
  assert.equal((await db.query("SELECT count(*) FROM audit_log WHERE action='file.saved' AND entity_id=$1",
    [initial.body.file.fileId])).rows[0].count, 1);
  const otherPurpose = await api('client', 'POST', '/files', form(false, 'payment_proof'), { key });
  assert.equal(otherPurpose.status, 201, JSON.stringify(otherPurpose.body));
  assert.notEqual(otherPurpose.body.file.fileId, initial.body.file.fileId);
  const otherOwner = await api('other', 'POST', '/files', form(), { key });
  assert.equal(otherOwner.status, 201, JSON.stringify(otherOwner.body));
  assert.notEqual(otherOwner.body.file.fileId, initial.body.file.fileId);
  assert.equal(bucketChecks, 1, 'only startup checks the bucket');
  assert.match(initial.headers.get('server-timing') || '', /auth;dur=.*receive;dur=.*check;dur=.*meta;dur=.*store;dur=.*total;dur=/);
  assert.match(initial.headers.get('access-control-expose-headers') || '', /Retry-After/);
  assert.equal(initial.headers.get('x-request-id'), requestId);
  assert.match(output, new RegExp(`POST /files 201 .*request_id=${requestId}.*receive=.*check=.*meta=.*store=.*total=`));
  assert.doesNotMatch(output, /phone\.jpg|upload-retry|clerk_client/);
});

test('concurrent retries leave one file and one storage write for an upload key', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  let signalPut, releasePut, puts = 0;
  const putting = new Promise(resolve => { signalPut = resolve; });
  const mayFinish = new Promise(resolve => { releasePut = resolve; });
  const api = await saveParityApi(t, false, {
    disableColour: true,
    storageHandler: async (req, res) => {
      if (req.method === 'PUT') {
        puts++;
        signalPut();
        await mayFinish;
      }
      uploadStorage(req, res);
    },
  });
  const opts = { key: 'simultaneous-upload', signal: AbortSignal.timeout(15_000) };
  const initial = api('rider', 'POST', '/files', form(false, 'delivery_photo'), opts);
  try {
    await Promise.race([putting, initial.then(result => assert.fail(JSON.stringify(result.body)))]);
    const concurrent = await api('rider', 'POST', '/files', form(false, 'delivery_photo'), opts);
    assert.equal(concurrent.status, 409, JSON.stringify(concurrent.body));
    assert.equal(concurrent.body.error, 'upload_in_progress');
    assert.equal(concurrent.headers.get('retry-after'), '1');
  } finally {
    releasePut();
  }
  const created = await initial;
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const replay = await api('rider', 'POST', '/files', form(false, 'delivery_photo'), opts);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, created.body);
  assert.equal(puts, 1);
  assert.equal((await db.query("SELECT count(*) FROM files WHERE purpose='delivery_photo'")).rows[0].count, 1);
});

test('a compensated failed write permits retrying the same upload key', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  let unavailable = true;
  const api = await saveParityApi(t, false, {
    disableColour: true,
    storageHandler: (req, res) => {
      if (req.method !== 'PUT' || !unavailable) return uploadStorage(req, res);
      req.resume();
      req.on('end', () => { res.writeHead(403); res.end(); });
    },
  });
  const key = 'retry-failed-storage';
  const failed = await api('client', 'POST', '/files', form(), { key });
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.equal(failed.body.error, 'minio_unavailable');
  const state = () => db.query(`SELECT f.state FROM file_upload_keys k JOIN files f ON f.file_id=k.file_id
    WHERE k.owner_id='client'`).then(result => result.rows[0].state);
  assert.equal(await state(), 'deleted');
  unavailable = false;
  const retry = await api('client', 'POST', '/files', form(), { key });
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal(await state(), 'ready');
  const replay = await api('client', 'POST', '/files', form(), { key });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.file.fileId, retry.body.file.fileId);
});

test('rider payout QR uploads retain private storage, reads and idempotent replay', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  const storageWrites = [];
  const api = await saveParityApi(t, false, {
    storageHandler: (req, res) => {
      if (req.method === 'PUT') storageWrites.push(req.headers['cache-control']);
      uploadStorage(req, res);
    },
  });
  const key = 'starter-rider-payout-qr';
  const upload = () => api('rider', 'POST', '/files', form(false, 'rider_payout_qr'), { key });
  const created = await upload();
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.file.state, 'ready');
  assert.deepEqual(storageWrites, ['private, no-store, max-age=0']);
  const metadata = `/files/${created.body.file.fileId}`;
  const own = await api('rider', 'GET', metadata);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('cache-control'), 'private, no-store, max-age=0');
  assert.equal((await api('client', 'GET', metadata)).status, 403);
  const replay = await upload();
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, created.body);
  assert.equal(storageWrites.length, 1);
});

test(
  'upload intake and client save graphs avoid unrelated inbox, audit, ping and outbox history',
  { skip },
  async (t) => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    await setupSaveParity(db);
    const { db: probe, queries } = instrument(db);
    const intake = await loadUploadIntakeStore(probe, 'clerk_client');
    assert.equal(intake.users.find((r) => r.id === 'client').id, 'client');
    assert.ok(queries.length < 15);
    assert.ok(
      !queries.some((q) =>
        /FROM (orders|notifications|audit_log|location_pings|notification_push_outbox)\b/.test(
          q.sql
        )
      )
    );
    await db.transaction(async () => {
      const store = await loadClientSaveStore(
        probe,
        'clerk_client',
        '/files',
        {}
      );
      assert.ok(store);
      assert.ok(
        !queries.some((q) =>
          /FROM (audit_log|location_pings|notification_push_outbox)\b/.test(
            q.sql
          )
        )
      );
    });
  }
);

test('a personal upload rechecks current identity in one query and reads the team graph for shop context', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  await db.query("INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at) VALUES('supplier','client','staff','active',$1,$1)", [AT]);
  const { db: probe, queries } = instrument(db);
  const metadata = await loadUploadMetadataStore(probe, 'clerk_client', { role: 'client' });
  const intake = await loadUploadIntakeStore(db, 'clerk_client');
  assert.equal(queries.length, 1);
  assert.deepEqual(metadata.users, intake.users.filter(user => user.id === 'client'));
  assert.deepEqual(metadata.approvalCases, intake.approvalCases.filter(row => row.userId === 'client'));
  assert.deepEqual(metadata.settings, intake.settings);
  await db.query("UPDATE users SET account_status='suspended',account_status_reason='test',account_status_by='ops',account_status_at=now() WHERE id='client'");
  const rechecked = await loadUploadMetadataStore(db, 'clerk_client', {});
  assert.equal(rechecked.users[0].accountStatus, 'suspended');
  const shop = await loadUploadMetadataStore(db, 'clerk_client', { role: 'supplier', shopId: 'supplier' });
  assert.ok(shop.shopMemberships.some(row => row.userId === 'client' && row.shopId === 'supplier'));
});
