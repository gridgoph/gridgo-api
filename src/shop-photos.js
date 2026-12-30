import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { identityHasMembership } from './authorization-context.js';
import { designPreview } from './design-preview.js';
import { appendDirectAudit, loadShopCodeCatalogue } from './postgres-store.js';
import { buildShopProfile } from './shop-profile.js';
import { setupOwner } from './shop-setup.js';

const slots = ['front', 'inside', 'work'];
const mine = '/me/shop-photos';
const queue = '/ops/shop-photos';
const decision = /^\/ops\/shop-photos\/([A-Za-z0-9_-]{1,128})$/;
const gallery = /^\/shops\/([^/]+)\/photos$/;
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
export const isShopPhotoRoute = path => path === mine || path === queue || decision.test(path) || gallery.test(path);

// Decode before storage. No EXIF, filenames, hidden frames or original bytes
// are needed to review the photo or help someone find the shop.
export async function prepareShopPhoto(file) {
  let bytes;
  try {
    const image = sharp(file.tempPath, { limitInputPixels: 64_000_000 }).timeout({ seconds: 15 });
    const { format, pages = 1 } = await image.metadata();
    if (pages !== 1 || !['jpeg', 'png', 'webp'].includes(format)) throw new Error('unsupported_image');
    bytes = await image.rotate().resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 }).toBuffer();
  } catch {
    fail(422, 'invalid_shop_photo');
  }
  await writeFile(file.tempPath, bytes);
  Object.assign(file, { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    originalFilename: 'photo.webp', declaredContentType: 'image/webp', sniffBytes: bytes.subarray(0, 32) });
  return 'image/webp';
}

const ready = `f.purpose='shop_photo' AND f.state='ready' AND f.detected_content_type='image/webp'
  AND f.object_key IS NOT NULL AND f.size_bytes>0 AND f.data->>'deleteRequestedAt' IS NULL
  AND f.data->>'deletedAt' IS NULL`;
const selectPhotos = `
  SELECT p.shop_id AS "shopId", a.version, p.slot, p.status, p.reason, p.file_id AS "fileId",
    p.submitted_at AS "submittedAt", f.object_key AS "objectKey", s.shop_name AS "shopName"
  FROM shop_photos p JOIN shop_photo_albums a USING(shop_id,review_data)
    JOIN users u ON u.id=p.shop_id AND u.review_data=p.review_data AND u.account_status='active'
    JOIN supplier_profiles s ON s.user_id=u.id AND s.home_printer IS NULL
    JOIN files f ON f.file_id=p.file_id AND f.owner_id=p.shop_id
  WHERE ${ready} AND p.review_data=$1 AND f.data->'shopPhotoReviewData'=to_jsonb(p.review_data)
    AND EXISTS (SELECT FROM user_role_memberships WHERE user_id=u.id AND role='supplier')
    AND EXISTS (SELECT FROM approval_cases WHERE user_id=u.id AND kind='supplier' AND status IN ('pending','approved'))`;

async function photoLinks(row, sign) {
  try {
    const signed = await sign(row.objectKey);
    return { downloadUrl: signed.url, downloadUrlExpiresAt: signed.expiresAt };
  } catch {
    return { downloadUrl: null, downloadUrlExpiresAt: null };
  }
}

async function privatePhoto(row, sign) {
  const { slot, fileId, status, submittedAt, reason } = row;
  return { slot, fileId, status, submittedAt, reason, ...await photoLinks(row, sign) };
}

async function readAlbum(db, shopId, review, sign, client = false) {
  const { rows } = await db.query(`${selectPhotos} AND p.shop_id=$2 ${client ? "AND p.status='approved'" : ''}
    ORDER BY CASE p.slot WHEN 'front' THEN 1 WHEN 'inside' THEN 2 ELSE 3 END, p.status='approved'`, [review, shopId]);
  if (client) return Promise.all(rows.map(async row => ({ slot: row.slot, ...await photoLinks(row, sign) })));
  const { rows: [album] } = await db.query('SELECT version FROM shop_photo_albums WHERE shop_id=$1 AND review_data=$2',
    [shopId, review]);
  return { shopId, version: album?.version ?? 0, photos: await Promise.all(rows.map(row => privatePhoto(row, sign))) };
}

function validateChange(body, fields) {
  if (!body || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0 || body.expectedVersion > 2147483647
    || Object.keys(body).some(key => key !== 'expectedVersion' && !fields.includes(key))) fail(400, 'invalid_shop_photos');
}

// Called under the domain lock. All changes, including the version and file
// references, roll back together if any submitted slot fails validation.
async function advance(db, shopId, review, version) {
  const changed = version === 0
    ? await db.query('INSERT INTO shop_photo_albums(shop_id,review_data,version) VALUES ($1,$2,1) ON CONFLICT DO NOTHING', [shopId, review])
    : await db.query(`UPDATE shop_photo_albums SET version=version+1
        WHERE shop_id=$1 AND review_data=$2 AND version=$3`, [shopId, review, version]);
  if (!changed.rowCount) fail(409, 'shop_photos_stale');
}

async function remove(db, shopId, review, slot, statuses) {
  await db.query(`
    WITH removed AS (DELETE FROM shop_photos WHERE shop_id=$1 AND review_data=$2 AND slot=$3
      AND status=ANY($4::text[]) RETURNING file_id)
    DELETE FROM file_references WHERE file_id IN (SELECT file_id FROM removed)
      AND reference_type='user' AND reference_id=$1 AND field='shopPhoto'`, [shopId, review, slot, statuses]);
}

async function submit(db, actor, body, at) {
  validateChange(body, slots);
  const changes = slots.filter(slot => Object.hasOwn(body, slot));
  const ids = changes.map(slot => body[slot]).filter(id => id !== null);
  if (!changes.length || ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
    || new Set(ids).size !== ids.length) fail(400, 'invalid_shop_photos');
  const { id: shopId, reviewData: review } = actor;
  await advance(db, shopId, review, body.expectedVersion);
  if (ids.length) {
    const valid = await db.query(`SELECT FROM files f WHERE ${ready} AND f.owner_id=$1 AND f.file_id=ANY($2::text[])
      AND f.data->'shopPhotoReviewData'=to_jsonb($3::boolean) AND f.data->>'createdByUserId'=$4
      AND NOT EXISTS (SELECT FROM file_references WHERE file_id=f.file_id)`,
    [shopId, ids, review, actor.actorUserId]);
    if (valid.rowCount !== ids.length) fail(404, 'file_not_found');
  }
  for (const slot of changes) {
    const fileId = body[slot];
    await remove(db, shopId, review, slot, fileId ? ['pending', 'rejected'] : ['pending', 'rejected', 'approved']);
    if (!fileId) continue;
    await db.query(`INSERT INTO shop_photos(shop_id,review_data,slot,file_id,status,submitted_at,submitted_by)
      VALUES ($1,$2,$3,$4,'pending',$5,$6)`, [shopId, review, slot, fileId, at, actor.actorUserId]);
    await db.query(`INSERT INTO file_references(file_id,reference_type,reference_id,field,position)
      VALUES ($1,'user',$2,'shopPhoto',0)`, [fileId, shopId]);
  }
  const { rows } = await db.query('SELECT slot,status FROM shop_photos WHERE shop_id=$1 AND review_data=$2', [shopId, review]);
  if (rows.length && !rows.some(row => row.slot === 'front' && row.status !== 'rejected'))
    fail(400, 'shop_front_required');
  await appendDirectAudit(db, { actor, action: 'shop_photos.updated', entityType: 'shop_photos', entityId: shopId,
    detail: { changes, version: body.expectedVersion + 1 } }, at);
}

const reviewerFilter = `AND p.status='pending' AND p.submitted_by<>$2 AND p.shop_id<>$2
  AND NOT EXISTS (SELECT FROM shop_memberships m WHERE m.shop_id=p.shop_id AND m.user_id=$2 AND m.status='active')`;

async function reviewPhoto(db, actor, fileId, body, at) {
  validateChange(body, ['status', 'reason']);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!['approved', 'rejected'].includes(body.status)
    || (body.status === 'rejected' ? !reason || reason.length > 500 : Object.hasOwn(body, 'reason')))
    fail(400, 'invalid_shop_photo_decision');
  const { rows: [pending] } = await db.query(`${selectPhotos} ${reviewerFilter} AND p.file_id=$3`,
    [actor.reviewData, actor.id, fileId]);
  if (!pending) fail(404, 'shop_photo_not_found');
  const { shopId, slot } = pending;
  await advance(db, shopId, actor.reviewData, body.expectedVersion);
  if (body.status === 'approved') await remove(db, shopId, actor.reviewData, slot, ['approved']);
  await db.query('UPDATE shop_photos SET status=$2,reason=$3 WHERE file_id=$1', [fileId, body.status, reason || null]);
  await appendDirectAudit(db, { actor, action: 'shop_photo.' + body.status, entityType: 'shop_photos',
    entityId: shopId, reason: reason || null, detail: { fileId, slot, version: body.expectedVersion + 1 } }, at);
  return shopId;
}

export async function routeShopPhotos({ db, req, path, at, identity, store, body, sign }) {
  if (!identity) fail(401, 'unauthorized');
  if (path === mine) {
    const actor = await setupOwner(db, req, store, identity);
    if (req.method === 'PATCH') await submit(db, actor, body, at);
    else if (req.method !== 'GET') fail(405, 'method_not_allowed');
    return { body: await readAlbum(db, actor.id, actor.reviewData, sign) };
  }
  const role = req.headers['x-gridgo-role'] || identity.role;
  if (!await designPreview(db, identity, role)) fail(404, 'not_found');
  if (req.headers['x-gridgo-shop-id'] || req.headers['x-gridgo-worker-token'] || !identityHasMembership(identity, role))
    fail(403, 'forbidden');
  const actor = { id: identity.id, name: identity.name, role, reviewData: identity.reviewData === true };
  const client = gallery.exec(path);
  if (client) {
    if (role !== 'client') fail(403, 'forbidden');
    if (req.method !== 'GET') fail(405, 'method_not_allowed');
    const supplierId = client[1];
    const view = await loadShopCodeCatalogue(db, [supplierId]);
    if (view.supplierProfiles.some(row => row.userId === supplierId && row.homePrinter)) fail(404, 'shop_not_found');
    const profile = buildShopProfile(view, supplierId, { viewer: actor, at })?.profile;
    if (profile?.printerType !== 'shop') fail(404, 'shop_not_found');
    return { body: { supplierId, initials: profile.initials,
      photos: await readAlbum(db, supplierId, actor.reviewData, sign, true) } };
  }
  if (!['ops_admin', 'super_admin'].includes(role)) fail(403, 'forbidden');
  if (path === queue && req.method === 'GET') {
    const { rows } = await db.query(`${selectPhotos} ${reviewerFilter} ORDER BY p.submitted_at,p.file_id LIMIT 50`,
      [actor.reviewData, actor.id]);
    return { body: { photos: await Promise.all(rows.map(async row => ({ shopId: row.shopId,
      shopName: row.shopName, version: row.version, ...await privatePhoto(row, sign) }))) } };
  }
  const match = decision.exec(path);
  if (!match || req.method !== 'PATCH') fail(405, 'method_not_allowed');
  const shopId = await reviewPhoto(db, actor, match[1], body, at);
  return { body: await readAlbum(db, shopId, actor.reviewData, sign) };
}
