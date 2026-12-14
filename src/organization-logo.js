import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { memberEvent, memberFail as fail, partnerFor } from './member-perks.js';

// Only decoded, square, single-frame pixels reach the private bucket.
export async function prepareOrganizationLogo(file) {
  let bytes;
  try {
    const image = sharp(file.tempPath, { limitInputPixels: 16_777_216 });
    const { width, height, pages = 1 } = await image.metadata();
    if (width !== height || pages !== 1) throw new Error();
    bytes = await image.rotate().resize(512, 512, { withoutEnlargement: true }).webp().toBuffer();
  } catch {
    fail(422, 'invalid_organization_logo');
  }
  await writeFile(file.tempPath, bytes);
  Object.assign(file, { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    originalFilename: 'logo.webp', declaredContentType: 'image/webp', sniffBytes: bytes.subarray(0, 8192) });
  return 'image/webp';
}

export function logoReview(partner) {
  return { logoFileId: partner.data.logoFileId ?? null, logoReview: partner.data.logoReview ?? null };
}

export function changeLogo(store, partner, body, { user, at, id, decision = null, reason = null }) {
  if (!partnerFor(store, partner.userId)) fail(409, 'organization_partner_required');
  if (body.expectedVersion !== partner.version) fail(409, 'organization_partner_stale', undefined, { currentVersion: partner.version });
  const before = logoReview(partner);
  const file = store.files.find(row => row.fileId === body.fileId && row.ownerId === partner.userId
    && row.purpose === 'organization_logo' && row.state === 'ready');
  if (!file) fail(404, 'file_not_found');
  const release = fileId => {
    const old = store.files.find(row => row.fileId === fileId);
    if (old) old.references = old.references.filter(ref => ref.field !== 'organizationLogo');
  };
  if (decision === null) {
    if (file.references.length) fail(409, 'file_in_use');
    if (before.logoReview?.status === 'pending') release(before.logoReview.fileId);
    file.references.push({ type: 'user', id: partner.userId, field: 'organizationLogo', approved: false });
    partner.data.logoReview = { status: 'pending', fileId: file.fileId, submittedAt: at };
  } else {
    if (!['approved', 'rejected'].includes(decision)) fail(400, 'invalid_logo_decision');
    if (before.logoReview?.status !== 'pending' || before.logoReview.fileId !== file.fileId) fail(409, 'logo_review_stale');
    if (decision === 'approved') {
      release(before.logoFileId);
      partner.data.logoFileId = file.fileId;
      file.references.find(ref => ref.field === 'organizationLogo').approved = true;
    } else release(file.fileId);
    partner.data.logoReview = { ...before.logoReview, status: decision, decidedAt: at,
      ...(decision === 'rejected' ? { reason } : {}) };
  }
  partner.version++;
  partner.updatedAt = at;
  memberEvent(store, 'organization_logo.' + (decision ?? 'submitted'), {
    id, at, actor: user, organizationUserId: partner.userId, entityType: 'organization', entityId: partner.userId,
    before, after: logoReview(partner), reason,
    notify: decision ? [{ userId: partner.userId, title: 'Organization logo', body: 'Your logo was ' + decision + '. Open Partnership for details.' }] : [],
    staffBody: decision ? 'An organization logo was reviewed.' : 'An organization logo is waiting for review.',
  });
}
