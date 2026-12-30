import { reviewTiming } from './operating-hours.js';
// Checkout and supplier visibility share this gate. File bytes stay in MinIO;
// only the upload's structural verdict and the Operations decision are stored.
export function supplierArtworkReleased(order) {
  if (!order || order.expressOrder?.fileReplacementRefund) return false;
  // A price-adjusted move has a supplier ID before the job is released.
  const recovery = order.shopRecovery;
  const paper = order.catalogPaper || order.expressOrder?.paperPreview || order.scanCopy?.paperPreview;
  const paymentHeld = recovery?.status === 'awaiting_payment' ||
    (recovery?.topUp && recovery.status !== 'accepted');
  if (recovery?.holdReason === 'paper_unavailable' || (paper && paymentHeld)) return false;
  // An accept-first offer the shop refused, or that was withdrawn, leaves its
  // queue and files; the request continues on another attempt.
  if (order.expressOrder?.acceptFlow === 2 && !['pending', 'discussing', 'accepted'].includes(order.shopAcceptance?.status)) return false;
  if (order.fileCheck) return order.fileCheck.status === 'passed';
  // Existing in-flight work remains visible. Legacy intake has not passed QA.
  return !['draft', 'submitted', 'needs_qa', 'client_correction', 'proof_approval', 'initial_payment_review'].includes(order.state)
    || (order.timeline || []).some(entry => ['approved_for_matching', 'supplier_assigned'].includes(entry.state));
}

export function fileCheckProjection(order, at = new Date().toISOString()) {
  if (!order.fileCheck) return null;
  const check = { ...order.fileCheck, checklist: order.fileCheck.checklist ?? null };
  check.waitingSeconds = check.status === 'pending'
    ? Math.max(0, Math.floor((Date.parse(at) - Date.parse(check.requestedAt)) / 1000)) : 0;
  return check;
}

/** Existing portal ticks, versioned so later wording cannot invent old results. */
export const QA_CHECK_IDS = ['artwork', 'spec', 'quantity', 'address'];

export function qaChecklistSnapshot(checks, passing) {
  // Old dashboard builds may still send only the overall decision during rollout.
  if (checks === undefined) return null;
  if (!checks || typeof checks !== 'object' || Array.isArray(checks)
      || Object.keys(checks).length !== QA_CHECK_IDS.length
      || QA_CHECK_IDS.some(id => typeof checks[id] !== 'boolean' || (passing && !checks[id]))) {
    const error = new Error('Send all four QA checks as booleans; approval requires all four checked.');
    error.status = 400;
    error.code = 'invalid_qa_checklist';
    throw error;
  }
  return { version: 1, checks: Object.fromEntries(QA_CHECK_IDS.map(id => [id, checks[id]])) };
}

export function recordFileCheckTransition(order, from, next, actor, at, note, checks, settings = null, reasonCode = null) {
  const passing = from === 'needs_qa' && ['supplier_assigned', 'approved_for_matching', 'proof_approval'].includes(next);
  const rejecting = from === 'needs_qa' && next === 'client_correction';
  if (passing || rejecting) {
    const checklist = qaChecklistSnapshot(checks, passing);
    if (!order.fileCheck && !checklist && !reasonCode) return;
    order.fileCheck = {
      ...(order.fileCheck || { requestedAt: at }),
      status: passing ? 'passed' : 'failed', reviewedAt: at, reviewedBy: actor.id,
      reason: passing ? null : note.trim(), checklist,
      ...(reasonCode ? { reasonCode } : {}),
    };
  } else if (['submitted', 'needs_qa'].includes(next) && ((order.fileCheck && from === 'client_correction')
    || (order.operatingClock && !order.fileCheck))) {
    order.fileCheck = { status: 'pending', requestedAt: at, reviewedAt: null, reviewedBy: null, reason: null, checklist: null };
    if (order.operatingClock) order.reviewSchedule = reviewTiming(settings, at);
    delete order.reviewDelayed;
  } else if ((order.fileCheck || reasonCode) && next === 'cancelled' && order.fileCheck?.status !== 'passed') {
    order.fileCheck = { ...(order.fileCheck || { requestedAt: at }), status: 'cancelled',
      ...(reasonCode ? { reasonCode, reason: note.trim(), reviewedBy: actor.id, reviewedAt: at } : {}) };
  }
}
