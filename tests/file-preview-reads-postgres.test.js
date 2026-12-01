import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadHotReadStore, saveStore, isHotReadPath, isFilePreviewReadPath } from '../src/postgres-store.js';
import { instrument } from './fixtures/order-reads.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { AT } from './fixtures/reschedule.js';

import { setupPreviews } from './fixtures/file-previews.js';

const skip = !process.env.DATABASE_URL;
const path = '/files/art_a_active/preview-url';

test('preview read selection admits only the existing preview methods and exact paths', () => {
  assert.equal(isFilePreviewReadPath('GET', path), true);
  for (const action of ['preview', 'preview-failure']) assert.equal(isFilePreviewReadPath('POST', `/files/art_a_active/${action}`), true);
  for (const [method, url] of [['POST', path], ['GET', '/files/art_a_active/preview'],
    ['GET', '/files/art_a_active/preview-failure'], ['DELETE', path], ['POST', '/files/art_a_active/attach'],
    ['POST', '/files/art_a_active/preview/extra']]) assert.equal(isFilePreviewReadPath(method, url), false);
});

test('cached preview paths select read-only bounded file graphs', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await setupPreviews(db);
  assert.equal(isHotReadPath(path), true);
  assert.equal(isHotReadPath('/files/art_a_active/attach'), false);
  const { db: traced, queries } = instrument(db);
  const store = await loadHotReadStore(traced, 'clerk_client', path);
  assert.deepEqual(store.files.map(row => row.fileId), ['art_a_active']);
  assert.ok(queries.every(q => /\bWHERE\b/.test(q.sql)));
  assert.ok(!queries.some(q => /\bFROM (notifications|audit_log|location_pings|notification_push_outbox)\b/.test(q.sql)));
  await assert.rejects(db.transaction(() => saveStore(db, store)), /read-only/);
});

test('cached PDF/image previews and failure reports work with full and wallet loaders forbidden', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await setupPreviews(db);
  const api = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true });
  for (const file of ['art_a_active', 'art_z_history']) {
    const result = await api('client', 'GET', `/files/${file}/preview-url`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.fileId, file);
    assert.equal(result.headers.get('cache-control'), 'private, no-store, max-age=0');
  }
  const reported = await api('client', 'POST', '/files/art_a_active/preview-failure', { reason: 'image_load_failed' });
  assert.equal(reported.status, 200, JSON.stringify(reported.body));
  assert.deepEqual(reported.body, { ok: true });
  assert.equal((await api('client', 'POST', '/files/art_z_history/preview')).status, 200, 'image Retry does not render');
  await db.query(`UPDATE files SET data=jsonb_set(data,'{preview,attemptedAt}',to_jsonb($1::text)) WHERE file_id='art_a_active'`, [AT]);
  assert.equal((await api('client', 'POST', '/files/art_a_active/preview')).status, 429, 'PDF Retry retains its throttle before any save');
  await db.query(`UPDATE files SET detected_content_type='application/vnd.openxmlformats-officedocument.wordprocessingml.document' WHERE file_id='art_a_active'`);
  assert.equal((await api('client', 'GET', path)).status, 422, 'Word originals never render or sign a preview');
});

test('preview HTTP answers match the original full path across roles, privacy and validation errors', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await setupPreviews(db);
  const baseline = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const scoped = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true,
    planner: '-c enable_seqscan=off -c enable_bitmapscan=off -c jit=off' });
  let comparisons = 0;
  for (const who of [null, 'missing', 'client', 'other', 'supplier', 'replacement', 'rider', 'ops', 'admin',
    'test_ops', 'review_client', 'review_supplier', 'review_rider', 'dual', 'suspended']) {
    for (const file of ['art_a_active', 'art_z_history', 'art_multi', 'art_single_job', 'art_cancelled_job',
      'art_unreleased', 'art_review', 'production_photo_a_active', 'missing']) {
      for (const [method, suffix, body] of [
        ['GET', '/preview-url'], ['GET', '/preview-url?page=2'], ['GET', '/preview-url?page=0'],
        ['POST', '/preview-failure', { reason: 'download_failed' }],
        ['POST', '/preview-failure', { reason: 'invalid' }],
      ]) {
        const url = `/files/${file}${suffix}`;
        const before = await baseline(who, method, url, body, { raw: true });
        const after = await scoped(who, method, url, body, { raw: true });
        assert.deepEqual({ status: after.status, body: after.body }, { status: before.status, body: before.body }, `${who} ${method} ${url}`);
        assert.equal(after.headers.get('cache-control'), before.headers.get('cache-control'));
        comparisons++;
      }
    }
  }
  for (const state of ['pending_upload', 'delete_pending', 'deleted']) {
    await db.query("UPDATE files SET state=$1,object_key=CASE WHEN $1='deleted' THEN NULL ELSE object_key END WHERE file_id='art_a_active'", [state]);
    const before = await baseline('client', 'GET', path, null, { raw: true });
    const after = await scoped('client', 'GET', path, null, { raw: true });
    assert.deepEqual({ status: after.status, body: after.body }, { status: before.status, body: before.body }, state);
    comparisons++;
  }
  t.diagnostic(`${comparisons} exact HTTP comparisons`);
});

test('preview graphs and query budgets stay flat as unrelated history grows tenfold', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await setupPreviews(db);
  const sample = async () => {
    const { db: traced, queries } = instrument(db);
    return { store: await loadHotReadStore(traced, 'clerk_supplier', path), queries };
  };
  const grow = async (from, to) => {
    await db.query(`INSERT INTO notifications(id,user_id,type,created_at,position,data)
      SELECT 'preview_notice_'||i,'ops','general',$3,i,'{}' FROM generate_series($1::int,$2::int) i`, [from, to, AT]);
    await db.query(`INSERT INTO audit_log(id,at,action,position,data)
      SELECT 'preview_audit_'||i,$3,'fixture.history',i,'{}' FROM generate_series($1::int,$2::int) i`, [from, to, AT]);
    await db.query(`INSERT INTO location_pings(id,order_id,rider_id,lat,lng,at,position)
      SELECT 'preview_ping_'||i,'a_active','rider',7,125,$3,i FROM generate_series($1::int,$2::int) i`, [from, to, AT]);
  };
  await grow(1, 2000); const before = await sample();
  await grow(2001, 20000); assert.deepEqual(await sample(), before);
});

test('preview authorization and metadata are read from one repeatable-read snapshot', { skip }, async t => {
  const db = createDatabase(process.env), writer = createDatabase(process.env);
  t.after(() => db.close()); t.after(() => writer.close());
  await setupPreviews(db);
  let changed = false;
  const traced = { ...db, query: async (sql, values) => {
    const result = await db.query(sql, values);
    if (!changed && /FROM files WHERE file_id = \$1/.test(sql)) {
      changed = true;
      await writer.query("UPDATE orders SET client_id='other' WHERE id='z_history'");
    }
    return result;
  } };
  const graph = await loadHotReadStore(traced, 'clerk_client', path);
  assert.equal(changed, true);
  assert.equal(graph.orders.find(row => row.id === 'z_history').clientId, 'client');
  assert.equal((await loadHotReadStore(db, 'clerk_client', path)).orders.find(row => row.id === 'z_history').clientId, 'other');
});

test('review-only previews retain the complete visibility graph and reject saves', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await setupPreviews(db);
  const graph = await loadHotReadStore(db, 'clerk_test_ops', path);
  assert.ok(graph.files.some(file => file.fileId === 'art_unrelated'));
  await assert.rejects(db.transaction(() => saveStore(db, graph)), /read-only/);
});

test('preview reads preserve shared-team selection and bound-worker authorization fallbacks', { skip }, async t => {
  const { createHash } = await import('node:crypto');
  const db = createDatabase(process.env); t.after(() => db.close());
  await setupPreviews(db);
  await db.query(`INSERT INTO shop_memberships(shop_id,user_id,role,status,created_at,updated_at)
    VALUES('supplier','staff','staff','active',$1,$1),('replacement','staff','staff','active',$1,$1),('supplier','ops','staff','active',$1,$1)`, [AT]);
  await db.query(`INSERT INTO shop_pin_staff(id,shop_id,name,role,status,pin_hash,pin_version,failed_attempts,job_alerts,created_at,updated_at)
    VALUES('preview_staff','supplier','Fixture','staff','active','fixture',1,0,true,$1,$1)`, [AT]);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await db.query(`INSERT INTO shop_worker_sessions(shop_id,user_id,session_hash,pin_staff_id,pin_version,token_hash,expires_at,failed_attempts,updated_at)
    VALUES('supplier','ops',$1,'preview_staff',1,$2,'2026-10-05T00:30:00Z',0,$3)`, [hash('session_ops'),hash('preview-worker'),AT]);
  const baseline = await parityApiForTest(t,true,Date.parse(AT),{stableFixture:true});
  const scoped = await parityApiForTest(t,false,Date.parse(AT),{stableFixture:true});
  const compare = async (who, headers) => {
    const before = await baseline(who,'GET','/files/art_m_offer/preview-url',null,{headers,raw:true});
    const after = await scoped(who,'GET','/files/art_m_offer/preview-url',null,{headers,raw:true});
    assert.deepEqual({status:after.status,body:after.body},{status:before.status,body:before.body},JSON.stringify(headers));
    return after.status;
  };
  assert.equal(await compare('staff',{'x-gridgo-shop-id':'supplier'}),200);
  assert.equal(await compare('staff',{'x-gridgo-shop-id':'replacement'}),403);
  assert.equal(await compare('ops',{'x-gridgo-worker-token':'preview-worker'}),200);
  for (const headers of [{},{'x-gridgo-worker-token':'wrong'},{'x-gridgo-worker-token':'preview-worker','x-gridgo-role':'ops_admin'},
    {'x-gridgo-worker-token':'preview-worker','x-gridgo-shop-id':'replacement'}]) assert.equal(await compare('ops',headers),403);
  await db.query('UPDATE shop_worker_sessions SET expires_at=$1',[AT]);
  assert.equal(await compare('ops',{'x-gridgo-worker-token':'preview-worker'}),403);
});
