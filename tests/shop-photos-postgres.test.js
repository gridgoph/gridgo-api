import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createDatabase } from '../src/database.js';
import { saveStore, loadStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { fixture, AT } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;
const mine = '/me/shop-photos';
const desk = '/ops/shop-photos';
const gallery = '/shops/supplier/photos';
const owner = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } };
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};

async function setup(t) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.designPreview = { enabled: true };
  store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
  await db.transaction(() => saveStore(db, store));
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) SELECT id,true FROM users WHERE id <> 'replacement'");
  const objects = new Map();
  let revoke = false;
  const api = await apiForTest(t, domainClockEnv(AT), {
    storageHandler: async (req, res) => {
      const key = new URL(req.url, 'http://test').pathname;
      if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Length': objects.get(key)?.length ?? 0 }).end();
      if (req.method === 'PUT') {
        const chunks = [];
        for await (const bytes of req) chunks.push(bytes);
        objects.set(key, Buffer.concat(chunks));
        if (revoke) await db.query("UPDATE design_preview_accounts SET enabled=false WHERE user_id='supplier'");
        return res.writeHead(200, { ETag: '"test"' }).end();
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        return res.writeHead(204).end();
      }
      if (req.method === 'GET' && objects.has(key)) return res.writeHead(200).end(objects.get(key));
      res.writeHead(404).end();
    },
  });
  const image = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#235123' } })
    .withMetadata().png().toBuffer();
  const upload = (who = 'supplier', opts, bytes = image) => {
    const form = new FormData();
    form.append('purpose', 'shop_photo');
    form.append('file', new Blob([bytes], { type: 'image/png' }), 'original-private.png');
    return api(who, 'POST', '/files', form, opts);
  };
  return { api, db, objects, upload, revokeDuringPut: () => { revoke = true; } };
}

test('photo intake gates upload and replay before storage, rechecks after transfer and compensates revocation', { skip }, async t => {
  const { api, db, objects, upload, revokeDuringPut } = await setup(t);
  ok(await api(null, 'GET', mine), 401);
  ok(await api('other', 'GET', mine, null, owner), 403);
  ok(await api('supplier', 'GET', gallery), 403);
  ok(await api('client', 'GET', desk), 403);
  ok(await upload('client'), 403);
  ok(await upload('other', owner), 403);
  ok(await upload('replacement'), 404);
  ok(await upload('supplier', owner, Buffer.from('bad')), 415);
  assert.equal(objects.size, 0);
  const key = 'photo-intake-retry';
  const { file } = ok(await upload('supplier', { ...owner, key }), 201);
  assert.equal(file.detectedContentType, 'image/webp');
  assert.equal(file.originalFilename, undefined);
  assert.equal(ok(await upload('supplier', { ...owner, key })).file.fileId, file.fileId);
  assert.equal(objects.size, 1);
  const metadata = await sharp([...objects.values()][0]).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.exif, undefined);
  ok(await api('supplier', 'POST', '/files/' + file.fileId + '/attach', { slot: 'cover' }), 400);
  for (const who of ['supplier', 'client', 'admin']) {
    ok(await api(who, 'GET', '/files/' + file.fileId + '/download-url'), 403);
  }
  revokeDuringPut();
  ok(await upload(), 404);
  assert.equal(objects.size, 1);
  ok(await upload('supplier', { ...owner, key }), 404);
  ok(await api('supplier', 'PATCH', mine, { expectedVersion: 0, front: file.fileId }), 404);
  assert.equal((await db.query("SELECT FROM files WHERE purpose='shop_photo' AND state='ready'")).rowCount, 1);
});

test('only reviewed photos reach visible client shops and approved images survive rejected replacements', { skip }, async t => {
  const { api, db, upload } = await setup(t);
  const read = async () => ok(await api('client', 'GET', gallery));
  const save = (expectedVersion, changes) => api('supplier', 'PATCH', mine, { expectedVersion, ...changes });
  const submit = async () => ok(await upload(), 201).file.fileId;
  const decide = (fileId, expectedVersion, status, reason) =>
    api('ops', 'PATCH', desk + '/' + fileId, { expectedVersion, status, reason });
  const photoDone = async () => ok(await api('supplier', 'GET', '/me/shop-setup')).setup.steps[3].done;
  assert.deepEqual(await read(), { supplierId: 'supplier', initials: 'FS', photos: [] });
  assert.deepEqual(ok(await api('supplier', 'GET', mine)), { shopId: 'supplier', version: 0, photos: [] });
  const front = await submit(), inside = await submit(), work = await submit();
  ok(await save(0, { inside }), 400);
  ok(await save(0, { front, inside: front }), 400);
  ok(await save(0, { front, inside: 'photo_supplier' }), 404);
  ok(await save(0, { front, unknown: work }), 400);
  await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('replacement',true)");
  ok(await api('replacement', 'PATCH', mine, { expectedVersion: 0, front }), 404);
  const sent = ok(await save(0, { front, inside, work }));
  assert.equal(sent.version, 1);
  assert.deepEqual(sent.photos.map(photo => photo.status), ['pending', 'pending', 'pending']);
  assert.equal(await photoDone(), true);
  assert.deepEqual((await read()).photos, []);
  assert.equal(ok(await api('admin', 'GET', desk)).photos.length, 3);
  ok(await save(0, { work: null }), 409);
  ok(await decide(front, 1, 'rejected', ' '), 400);
  ok(await decide(front, 1, 'rejected', 'Retake without a face'));
  assert.equal(await photoDone(), false);
  assert.deepEqual((await read()).photos, []);
  const newFront = await submit();
  ok(await save(2, { front: newFront }));
  const replies = await Promise.all([decide(newFront, 3, 'approved'), decide(inside, 3, 'approved')]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
  ok(await decide(replies[0].status === 409 ? newFront : inside, 4, 'approved'));
  ok(await decide(work, 5, 'approved'));
  const view = await read();
  assert.deepEqual(view.photos.map(row => row.slot), ['front', 'inside', 'work']);
  for (const photo of view.photos) {
    assert.deepEqual(Object.keys(photo).sort(), ['downloadUrl', 'downloadUrlExpiresAt', 'slot']);
    assert.ok(new URL(photo.downloadUrl).searchParams.has('X-Amz-Signature'));
    const image = await fetch(photo.downloadUrl);
    assert.equal(image.status, 200);
    assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).format, 'webp');
  }
  const next = await submit();
  ok(await save(6, { front: next }));
  assert.equal(new URL((await read()).photos[0].downloadUrl).pathname, new URL(view.photos[0].downloadUrl).pathname);
  ok(await decide(next, 7, 'rejected', 'Hide the phone number'));
  assert.equal(new URL((await read()).photos[0].downloadUrl).pathname, new URL(view.photos[0].downloadUrl).pathname);
  assert.equal((await loadStore(db)).files.find(row => row.fileId === newFront).references[0].field, 'shopPhoto');
  await db.query("UPDATE supplier_profiles SET visible_to_clients=false WHERE user_id='supplier'");
  ok(await api('client', 'GET', gallery), 404);
  await db.query("UPDATE supplier_profiles SET visible_to_clients=true WHERE user_id='supplier'");
  await db.query("UPDATE supplier_profiles SET home_printer='{}' WHERE user_id='supplier'");
  ok(await api('client', 'GET', gallery), 404);
  ok(await api('supplier', 'GET', mine), 404);
  ok(await upload(), 404);
  await db.query("UPDATE supplier_profiles SET home_printer=NULL WHERE user_id='supplier'");
  await db.query("UPDATE users SET review_data=true WHERE id='other'");
  ok(await api('other', 'GET', gallery), 404);
  ok(await save(8, { front: null, inside: null, work: null }));
  assert.deepEqual((await read()).photos, []);
  assert.equal((await db.query("SELECT FROM file_references WHERE field='shopPhoto'")).rowCount, 0);
  await db.query("UPDATE platform_settings SET settings=jsonb_set(settings,'{designPreview,enabled}','false')");
  ok(await api('client', 'GET', gallery), 404);
  ok(await api('ops', 'GET', desk), 404);
  ok(await upload(), 404);
});
