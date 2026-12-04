export const PAYOUT_QR_CONTENT_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
export const PAYOUT_QR_MAX_BYTES = 5 * 1024 * 1024;

export function readyPayoutQr(file, purpose, ownerId) {
  return Boolean(file && file.purpose === purpose && (ownerId == null || file.ownerId === ownerId)
    && file.state === 'ready' && !file.deletedAt && !file.deleteRequestedAt && file.objectKey);
}

export function payoutQrProjection(file) {
  if (!file) return null;
  return {
    fileId: file.fileId,
    originalFilename: file.originalFilename ?? null,
    detectedContentType: file.detectedContentType ?? null,
    size: file.size ?? null,
    readyAt: file.readyAt ?? null,
  };
}

export function changePayoutQrReference(previous, next, type, ownerId) {
  if (previous) {
    previous.references = (previous.references || []).filter(ref => !(ref.type === type && ref.id === ownerId));
  }
  if (next) (next.references ||= []).push({ type, id: ownerId, field: 'qr' });
}
