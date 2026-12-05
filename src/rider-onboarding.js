import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';
import { hasStartedRiding, missingRiderDocuments, riderCase, riderStarterProjection, starterMissing } from './rider-starter.js';

export const REQUIRED_RIDER_DOCUMENTS = Object.freeze(['drivers_license', 'drivers_license_back', 'or_cr', 'motorcycle_photo', 'resume']);
export const RIDER_CONSENT = 'I agree that GRIDGO keeps my license, OR/CR, motorcycle photo and resume only to check that I can ride for GRIDGO. Only GRIDGO Ops can see them.';

function fail(status, code, message, details = {}) {
  throw Object.assign(new Error(message), { status, code, details });
}

export function riderVerification(store, approvalCase) {
  if (!approvalCase) return null;
  const review = approvalCase.riderReview || {};
  return {
    status: approvalCase.status === 'approved' ? 'approved'
      : approvalCase.status !== 'pending' ? approvalCase.status
      : review.status === 'needs_reupload' ? 'needs_reupload'
      : approvalCase.submittedAt ? 'under_review' : 'intake',
    consent: review.consent || null,
    consentVersion: 1,
    consentWording: RIDER_CONSENT,
    requiredDocuments: REQUIRED_RIDER_DOCUMENTS,
  };
}

export function assertRiderDocumentsComplete(store, riderId, at) {
  const approvalCase = riderCase(store, riderId);
  const missing = hasStartedRiding(approvalCase) ? starterMissing(store, riderId, at) : [];
  missing.push(...missingRiderDocuments(store, riderId, REQUIRED_RIDER_DOCUMENTS.filter(kind => !missing.includes(kind)), at));
  const license = (store.riderDocuments || []).find(row => row.kind === 'drivers_license' && row.riderId === riderId && row.isCurrent !== false);
  if (license?.expiresOn && license.expiresOn <= new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(at))) {
    fail(409, 'document_expired', 'Replace the expired driver license.');
  }
  if (missing.length) fail(409, 'rider_documents_incomplete', 'Attach all required current rider documents.', { missing });
}

function acceptedDocumentConsent(consent) {
  return consent?.accepted === true && consent.version === 1 && Object.keys(consent).every(k => ['accepted', 'version'].includes(k));
}

export const RIDER_DOCUMENT_STATUSES = [
  'needs_documents', 'starter', 'waiting_for_review', 'reupload_requested', 'approved', 'suspended', 'rejected',
];

export function riderDocumentReview(store, riderId, at) {
  const approvalCase = riderCase(store, riderId);
  const rider = (store.users || []).find(row => row.id === riderId);
  const starter = riderStarterProjection(store, riderId, at);
  const remaining = missingRiderDocuments(store, riderId, ['or_cr', 'motorcycle_photo', 'resume'], at);
  const missingDocuments = [...starter.missing, ...remaining];
  // A rider who submitted through the released intake can still be reviewed using that bundle.
  const completeForReview = !remaining.length && (starter.startedAt ? !starter.missing.length
    : !starter.missing.some(kind => ['drivers_license', 'drivers_license_back', 'plate_number'].includes(kind)));
  const status = riderVerification(store, approvalCase)?.status;
  const canApprove = status === 'under_review' && completeForReview && Boolean(approvalCase?.riderReview?.consent);
  const legacyStatus = !approvalCase && rider?.role === 'rider' ? rider.verificationStatus : null;
  const documentStatus = rider?.accountStatus === 'suspended' || status === 'suspended' || legacyStatus === 'suspended' ? 'suspended'
    : status === 'approved' || legacyStatus === 'approved' ? 'approved'
    : status === 'rejected' || legacyStatus === 'rejected' ? 'rejected'
    : status === 'needs_reupload' ? 'reupload_requested'
    : canApprove ? 'waiting_for_review'
    : starter.active && !starter.missing.length ? 'starter' : 'needs_documents';
  return { documentStatus, starter, missingDocuments, canApprove: documentStatus === 'waiting_for_review' };
}

export function startRiding(store, user, body, { at, id, audit }) {
  const approvalCase = riderCase(store, user.id);
  if (!approvalCase || approvalCase.status !== 'pending') fail(409, 'approval_state_conflict', 'A pending rider application is required.');
  if (!body || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion <= 0
    || Object.keys(body).some(key => !['expectedVersion', 'consent'].includes(key))) {
    fail(400, 'expected_version_required', 'Send the current rider application version.');
  }
  if (!acceptedDocumentConsent(body.consent)) fail(400, 'consent_required', 'Accept the current rider document privacy consent.');
  if (hasStartedRiding(approvalCase)) return false;
  if (body.expectedVersion !== approvalCase.version) fail(409, 'approval_case_stale', 'Refresh the rider application before starting.');
  const missing = starterMissing(store, user.id, at);
  if (missing.length) fail(409, 'rider_documents_incomplete', 'Complete the Start riding requirements.', { missing });
  approvalCase.riderReview = { ...approvalCase.riderReview,
    starter: { startedAt: at, consent: { acceptedAt: at, version: 1, wording: RIDER_CONSENT } } };
  approvalCase.version += 1;
  approvalCase.updatedAt = at;
  (store.approvalCaseEvents ||= []).push({ id: id('ace'), approvalCaseId: approvalCase.id,
    applicationRevision: approvalCase.applicationRevision, fromStatus: 'pending', toStatus: 'pending',
    actorUserId: user.id, actorKind: 'applicant', requestId: 'rider-starter:' + approvalCase.id + ':' + approvalCase.version,
    snapshot: { action: 'start_riding', consent: approvalCase.riderReview.starter.consent }, createdAt: at });
  audit(store, { actor: user, action: 'rider.starter_started', entityType: 'approval_case', entityId: approvalCase.id });
  notifyRiderReview(store, approvalCase, 'starter', { createId: id, at });
  return true;
}

export function remindRider(store, approvalCase, actor, body, { at, id, audit }) {
  if (approvalCase?.kind !== 'rider') fail(404, 'approval_case_not_found', 'Rider application not found.');
  if (typeof body?.requestId !== 'string' || !body.requestId.trim() || body.requestId.length > 200
    || Object.keys(body).some(key => key !== 'requestId')) fail(400, 'request_id_required', 'Send a unique requestId.');
  const key = body.requestId.trim();
  const prior = (store.approvalCaseEvents || []).find(event => event.requestId === key);
  if (prior) {
    if (prior.approvalCaseId !== approvalCase.id || prior.snapshot?.action !== 'remind') fail(409, 'request_id_conflict', 'Use a new requestId.');
    return false;
  }
  const review = riderDocumentReview(store, approvalCase.userId, at);
  if (!review.missingDocuments.length || !['needs_documents', 'starter', 'reupload_requested', 'rejected'].includes(review.documentStatus)) {
    fail(409, 'rider_reminder_not_available', 'The rider has no documents to upload.');
  }
  (store.approvalCaseEvents ||= []).push({ id: id('ace'), approvalCaseId: approvalCase.id,
    applicationRevision: approvalCase.applicationRevision, fromStatus: approvalCase.status, toStatus: approvalCase.status,
    actorUserId: actor.id, actorKind: 'approver', requestId: key, snapshot: { action: 'remind' }, createdAt: at });
  for (const recipient of [{ userId: approvalCase.userId, role: 'rider' }, ...privilegedAdminMemberships(store)]) {
    (store.notifications ||= []).push({ id: id('ntf'), userId: recipient.userId, appRole: recipient.role,
      type: 'rider_documents_reminder', title: 'Rider documents', body: 'Please upload your documents in the GRIDGO Rider app.',
      approvalCaseId: approvalCase.id, at, read: false });
  }
  audit(store, { actor, action: 'rider.documents_reminded', entityType: 'approval_case', entityId: approvalCase.id });
  return true;
}

export function resubmitRejectedRider(store, user, document, { at, id }) {
  const approvalCase = riderCase(store, user.id);
  if (approvalCase?.status !== 'rejected' || !approvalCase.riderReview?.consent
    || ![...REQUIRED_RIDER_DOCUMENTS, 'plate_photo', 'payout_qr'].includes(document.kind)) return;
  try {
    assertRiderDocumentsComplete(store, user.id, at);
  } catch (error) {
    if (['rider_documents_incomplete', 'document_expired'].includes(error.code)) return;
    throw error;
  }
  const previousReason = approvalCase.rejectionReason;
  const requestId = 'rider-document-resubmit:' + document.id;
  approvalCase.status = 'pending';
  approvalCase.version += 1;
  approvalCase.applicationRevision += 1;
  approvalCase.submittedAt = at;
  approvalCase.updatedAt = at;
  approvalCase.riderReview = { ...approvalCase.riderReview, status: 'under_review' };
  delete approvalCase.riderReview.requestedKinds;
  for (const field of ['decidedAt', 'decidedBy', 'rejectionReason', 'suspensionReason']) delete approvalCase[field];
  if (user.role === 'rider') {
    user.verificationStatus = 'pending';
    user.verificationNote = null;
  }
  (store.approvalCaseEvents ||= []).push({ id: id('ace'), approvalCaseId: approvalCase.id,
    applicationRevision: approvalCase.applicationRevision, fromStatus: 'rejected', toStatus: 'pending',
    actorUserId: user.id, actorKind: 'applicant', requestId,
    snapshot: { action: 'document_resubmit', documentKind: document.kind, previousReason }, createdAt: at });
  (store.auditLog ||= []).push({ id: id('aud'), at, actorId: user.id, actorRole: 'rider',
    action: 'rider.document_resubmitted', entityType: 'approval_case', entityId: approvalCase.id,
    detail: { documentKind: document.kind, version: approvalCase.version } });
  notifyRiderReview(store, approvalCase, 'under_review', { createId: id, at });
}

export function recordRiderConsent(approvalCase, consent, at) {
  if (!acceptedDocumentConsent(consent)) {
    fail(400, 'consent_required', 'Accept the current rider document privacy consent.');
  }
  approvalCase.riderReview = { ...approvalCase.riderReview, status: 'under_review', consent: { acceptedAt: at, version: 1, wording: RIDER_CONSENT } };
}

export function notifyRiderReview(store, approvalCase, status, { createId, at }) {
  const recipients = [{ userId: approvalCase.userId, role: 'rider' }, ...privilegedAdminMemberships(store)];
  store.notifications ||= [];
  for (const { userId, role } of recipients) store.notifications.push({
    id: createId('ntf'), userId, appRole: role, type: `rider_${status}`, title: 'Rider application updated',
    body: 'Open GRIDGO to review the application status.', approvalCaseId: approvalCase.id,
    domainEventKey: `rider_review:${approvalCase.id}:${approvalCase.version}:${status}`, read: false, at,
  });
  queueInvalidate(store, { resource: 'approvals', id: approvalCase.id });
  queueInvalidate(store, { resource: 'identity', id: approvalCase.userId });
}

export function requestRiderReupload({ store, approvalCase, body, actor, actorRole, at, createId }) {
  if (!approvalCase || approvalCase.kind !== 'rider') fail(404, 'approval_case_not_found', 'Rider application not found.');
  if (!body || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1
    || typeof body.requestId !== 'string' || !body.requestId.trim() || body.requestId.length > 200
    || Object.keys(body).some(k => !['expectedVersion', 'requestId', 'documents'].includes(k))
    || !Array.isArray(body.documents) || !body.documents.length || body.documents.length > REQUIRED_RIDER_DOCUMENTS.length + 1
    || body.documents.some(d => !d || ![...REQUIRED_RIDER_DOCUMENTS, 'plate_photo'].includes(d.kind) || typeof d.reason !== 'string'
      || !d.reason.trim() || d.reason.length > 1000 || Object.keys(d).some(k => !['kind', 'reason'].includes(k)))
    || new Set(body.documents.map(d => d.kind)).size !== body.documents.length) {
    fail(400, 'invalid_reupload_request', 'Provide expectedVersion, requestId and document kinds with a reason each.');
  }
  const payload = JSON.stringify({ expectedVersion: body.expectedVersion, documents: body.documents });
  const prior = (store.approvalCaseEvents || []).find(e => e.requestId === body.requestId);
  if (prior) {
    if (prior.approvalCaseId !== approvalCase.id || prior.snapshot?.reuploadPayload !== payload) fail(409, 'request_id_conflict', 'This requestId already belongs to a different decision.');
    return { replayed: true };
  }
  if (approvalCase.status !== 'pending' || !approvalCase.submittedAt || approvalCase.riderReview?.status === 'needs_reupload') {
    fail(409, 'approval_state_conflict', 'Only an application under review can be sent back.');
  }
  if (approvalCase.version !== body.expectedVersion) fail(409, 'approval_case_stale', 'Refresh the rider application before deciding.');
  const documents = body.documents.map(input => {
    const document = (store.riderDocuments || []).find(d => d.riderId === approvalCase.userId && d.kind === input.kind && d.isCurrent !== false);
    if (!document) fail(409, 'rider_documents_incomplete', 'A requested document is missing.');
    return { document, reason: input.reason.trim() };
  });
  for (const { document, reason } of documents) document.reuploadReason = reason;
  approvalCase.riderReview = { ...approvalCase.riderReview, status: 'needs_reupload', requestedKinds: body.documents.map(d => d.kind) };
  approvalCase.version += 1;
  approvalCase.updatedAt = at;
  (store.approvalCaseEvents ||= []).push({ id: createId('ace'), approvalCaseId: approvalCase.id,
    applicationRevision: approvalCase.applicationRevision, fromStatus: 'pending', toStatus: 'pending',
    actorUserId: actor.id, actorKind: 'approver', requestId: body.requestId,
    snapshot: { action: 'needs_reupload', reuploadPayload: payload, documents: body.documents }, createdAt: at });
  (store.auditLog ||= []).push({ id: createId('aud'), at, actorId: actor.id, actorRole,
    action: 'rider.needs_reupload', entityType: 'approval_case', entityId: approvalCase.id,
    detail: { requestId: body.requestId, documentKinds: body.documents.map(d => d.kind), version: approvalCase.version } });
  notifyRiderReview(store, approvalCase, 'needs_reupload', { createId, at });
  return { replayed: false };
}
