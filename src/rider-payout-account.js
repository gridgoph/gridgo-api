import { changePayoutQrReference, payoutQrProjection } from './payout-qr.js';
import { riderCase, riderPayoutAccount, riderPayoutQr } from './rider-starter.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';

const REFERENCE = 'rider_payout_account';
const HOLDERS = ['mine', 'family', 'other'];
export const RIDER_PAYOUT_CONSENT = 'I authorize GRIDGO to send rider payouts to this QR account. I am responsible for the receiving account details and have permission to use it.';

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code });
}

export function riderPayoutAccountProjection(store, riderId) {
  const account = riderPayoutAccount(store, riderId);
  if (!account) return null;
  return {
    accountName: account.accountName,
    holder: account.holder,
    version: account.version,
    updatedAt: account.updatedAt,
    qr: payoutQrProjection(riderPayoutQr(store, account)),
    consent: { accepted: true, wording: account.consentWording, at: account.updatedAt },
  };
}

export function saveRiderPayoutAccount(store, user, body, { at, id, audit }) {
  if (!body || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0
    || typeof body.accountName !== 'string' || body.accountName.length > 120 || !body.accountName.trim()
    || typeof body.qrFileId !== 'string' || !body.qrFileId || body.qrFileId.length > 120
    || Object.keys(body).some(key => !['expectedVersion', 'accountName', 'holder', 'qrFileId', 'consent'].includes(key))) {
    fail(400, 'invalid_payout_account');
  }
  if (!HOLDERS.includes(body.holder) || body.consent?.accepted !== true || body.consent.wording !== RIDER_PAYOUT_CONSENT) {
    fail(400, 'payout_consent_required');
  }
  const current = riderPayoutAccount(store, user.id);
  if (body.expectedVersion !== (current?.version ?? 0)) fail(409, 'payout_account_stale');
  const accountName = body.accountName.trim();
  const changesQr = current?.qrFileId !== body.qrFileId;
  const file = riderPayoutQr(store, { riderId: user.id, qrFileId: body.qrFileId });
  if (!file) fail(400, 'invalid_payout_qr');
  if (changesQr && file.references?.length) fail(409, 'file_already_attached');
  if (current && !changesQr && current.accountName === accountName && current.holder === body.holder) return false;

  const approvalCase = riderCase(store, user.id);
  if (approvalCase?.status === 'pending' && approvalCase.submittedAt) {
    approvalCase.version += 1;
    approvalCase.updatedAt = at;
  }
  if (changesQr) {
    const previous = (store.files || []).find(row => row.fileId === current?.qrFileId);
    changePayoutQrReference(previous, file, REFERENCE, user.id);
  }
  const account = { riderId: user.id, qrFileId: file.fileId, accountName, holder: body.holder,
    consentWording: RIDER_PAYOUT_CONSENT, updatedAt: at, version: (current?.version ?? 0) + 1 };
  if (current) Object.assign(current, account);
  else (store.riderPayoutAccounts ||= []).push(account);
  for (const membership of privilegedAdminMemberships(store)) {
    (store.notifications ||= []).push({
      id: id('ntf'), userId: membership.userId, appRole: membership.role, type: 'rider_payout_account_changed',
      approvalCaseId: approvalCase?.id, title: 'Rider payout account changed',
      body: 'The updated payout details apply to the next rider payout.', at, read: false,
    });
  }
  audit(store, { actor: user, action: current ? 'rider.payout_account_updated' : 'rider.payout_account_created',
    entityType: 'rider_payout_account', entityId: user.id, detail: { version: account.version, qrFileId: file.fileId, holder: account.holder, consentWording: account.consentWording } });
  queueInvalidate(store, { resource: 'approvals', id: approvalCase?.id });
  queueInvalidate(store, { resource: 'identity', userIds: [user.id] });
  return true;
}
