import { readyPayoutQr } from './payout-qr.js';
import { sameReviewData } from './review-data.js';

export const STARTER_JOB_LIMIT = 5;
export const STARTER_MAX_TOTAL_MINOR = 150_000;
export const RIDER_PAYOUT_QR_PURPOSE = 'rider_payout_qr';
export const STARTER_DOCUMENTS = Object.freeze(['drivers_license', 'drivers_license_back', 'plate_photo']);

const manilaDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' });

export function riderCase(store, riderId) {
  return (store.approvalCases || []).find(row => row.kind === 'rider' && row.userId === riderId);
}

export function riderPayoutAccount(store, riderId) {
  return (store.riderPayoutAccounts || []).find(row => row.riderId === riderId);
}

export function riderPayoutQr(store, account) {
  const file = account && (store.files || []).find(row => row.fileId === account.qrFileId);
  return readyPayoutQr(file, RIDER_PAYOUT_QR_PURPOSE, account?.riderId) ? file : null;
}

export function missingRiderDocuments(store, riderId, kinds, at) {
  const today = manilaDay.format(new Date(at));
  const files = new Map((store.files || []).filter(file => file.ownerId === riderId && file.purpose === 'rider_verification_document'
    && file.state === 'ready' && !file.deleteRequestedAt && !file.deletedAt).map(file => [file.fileId, file]));
  const current = new Map((store.riderDocuments || []).filter(row => row.riderId === riderId && row.isCurrent !== false)
    .map(row => [row.kind, row]));
  return kinds.filter(kind => {
    const document = current.get(kind);
    return !document || !files.has(document.fileId) || document.reuploadReason
      || (kind === 'drivers_license' && !(document.expiresOn > today))
      || (kind === 'motorcycle_photo' && !document.description?.trim());
  });
}

export function starterMissing(store, riderId, at) {
  const missing = missingRiderDocuments(store, riderId, STARTER_DOCUMENTS, at);
  const plate = (store.riderProfiles || []).find(row => row.userId === riderId)?.plateNumber?.trim();
  if (!plate || plate === 'PROFILE-COMPLETION-REQUIRED') missing.push('plate_number');
  const account = riderPayoutAccount(store, riderId);
  if (!account?.consentWording || !riderPayoutQr(store, account)) missing.push('payout_qr');
  return missing;
}

export function hasStartedRiding(approvalCase) {
  return Boolean(approvalCase?.riderReview?.starter?.startedAt);
}

export function starterWorkActive(store, riderId) {
  const rider = (store.users || []).find(user => user.id === riderId);
  const approvalCase = riderCase(store, riderId);
  return Boolean(rider && (rider.accountStatus ?? 'active') === 'active' && approvalCase?.status === 'pending'
    && hasStartedRiding(approvalCase)
    && (store.userRoleMemberships || []).some(row => row.userId === riderId && row.role === 'rider'));
}

export function starterJobCount(store, riderId) {
  const rider = (store.users || []).find(user => user.id === riderId);
  return (store.starterOrderFacts || store.orders || []).reduce((count, order) => {
    const accepted = order.starterRiderAcceptances?.[riderId];
    if (!Array.isArray(accepted) || !sameReviewData(order, rider)) return count;
    const cancelledByRider = order.starterCancellationRole
      ? order.starterCancellationRole === 'rider'
      : Boolean(order.cancelledBy && Object.hasOwn(order.starterRiderAcceptances, order.cancelledBy)
        && order.cancelledBy !== order.clientId && order.cancelledBy !== order.supplierId);
    // Supplier cancellations are distinct from client and GRIDGO cancellations.
    const cancelledBySupplier = order.starterCancellationRole
      ? order.starterCancellationRole === 'supplier'
      : Boolean(order.cancelledBy && order.cancelledBy === order.supplierId && order.cancelledBy !== order.clientId);
    return order.state !== 'cancelled' || cancelledByRider || cancelledBySupplier ? count + accepted.length : count;
  }, 0);
}

export function riderStarterProjection(store, riderId, at) {
  const approvalCase = riderCase(store, riderId);
  const active = starterWorkActive(store, riderId);
  const jobsUsed = starterJobCount(store, riderId);
  return {
    startedAt: approvalCase?.riderReview?.starter?.startedAt ?? null,
    active,
    jobsUsed,
    jobsLimit: STARTER_JOB_LIMIT,
    jobsRemaining: approvalCase?.status === 'approved' ? null : Math.max(0, STARTER_JOB_LIMIT - jobsUsed),
    maxOrderTotalMinor: STARTER_MAX_TOTAL_MINOR,
    missing: starterMissing(store, riderId, at),
  };
}
