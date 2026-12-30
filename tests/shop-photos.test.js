import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { authorizeFileRead, authorizeFileUpload, resolveFileTarget, validateUpload } from '../src/attachments.js';
import { assertEarlyFileDeletion, retentionDecision } from '../src/file-retention-policy.js';
import { prepareShopPhoto, routeShopPhotos } from '../src/shop-photos.js';

const purpose = 'shop_photo';
const file = { purpose, fileId: 'image', ownerId: 'supplier', state: 'ready', createdAt: '2026-11-02T00:00:00Z',
  references: [{ type: 'user', id: 'supplier', field: 'shopPhoto' }] };

test('only bounded, oriented pixels are stored, even for camera files with metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shop-photo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tempPath = join(dir, 'upload');
  await sharp({ create: { width: 2000, height: 1000, channels: 3, background: 'yellow' } })
    .withMetadata({ orientation: 6 }).jpeg().toFile(tempPath);
  const image = { tempPath, originalFilename: 'private.jpg' };
  assert.equal(await prepareShopPhoto(image), 'image/webp');
  assert.equal(image.originalFilename, 'photo.webp');
  const bytes = await readFile(tempPath);
  assert.equal(bytes.length, image.size);
  const meta = await sharp(bytes).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format, meta.exif], [600, 1200, 'webp', undefined]);
  await writeFile(tempPath, Buffer.from([255, 216, 255, 0]));
  await assert.rejects(prepareShopPhoto(image), { status: 422, code: 'invalid_shop_photo' });
});

test('photo purpose denies other roles, oversized images, PDFs, generic reads and generic attachment', () => {
  assert.throws(() => authorizeFileUpload({ role: 'client' }, purpose), { status: 403 });
  assert.throws(() => validateUpload({ size: 15 * 1024 * 1024 + 1 }, purpose), { status: 413 });
  assert.throws(() => validateUpload({ size: 5, originalFilename: 'a.pdf', declaredContentType: 'application/pdf',
    sniffBytes: Buffer.from('%PDF-') }, purpose), { status: 415 });
  for (const role of ['supplier', 'client', 'ops_admin', 'super_admin']) {
    assert.throws(() => authorizeFileRead({ role, id: 'supplier' }, {}, file), { status: 403 });
  }
  assert.throws(() => resolveFileTarget({}, purpose, { slot: 'cover' }), { code: 'shop_photo_not_attachable' });
});

test('retention protects attached shop photos and releases unlinked uploads', () => {
  const at = '2026-12-02T00:00:00Z';
  assert.equal(retentionDecision({}, file, at).reason, 'in_use');
  assert.throws(() => assertEarlyFileDeletion({}, file, { role: 'super_admin' }, 'reason', at), { code: 'file_in_use' });
  assert.equal(retentionDecision({}, { ...file, references: [] }, at).eligible, true);
});

test('review queue cannot leak private fields when signing is unavailable', async () => {
  const db = { query: async sql => sql.includes('design_preview_accounts')
    ? { rows: [{ policy: { enabled: true } }] }
    : { rows: [{ objectKey: 'private', slot: 'front', status: 'pending', fileId: 'image' }] } };
  const result = await routeShopPhotos({ db, identity: { id: 'ops', role: 'ops_admin' },
    req: { method: 'GET', headers: {} }, path: '/ops/shop-photos', sign: async () => { throw new Error(); } });
  assert.equal(result.body.photos[0].downloadUrl, null);
  assert.ok(!JSON.stringify(result).includes('private'));
});
