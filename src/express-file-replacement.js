import { assertPaperAcceptance, canPrintPaperOrder } from './paper-express.js';
import { artworkGuidanceSnapshot } from './artwork-guidance.js';
import { catalogGroupsForItem } from './supplier-catalog.js';
import { createHash } from 'node:crypto';
import { appendAudit } from './audit.js';
import { closeAttempt, draftBody, openRefundedReplacementChoices, openUnpricedReplacementChoices, replacementDecision, resendExpressReplacement } from './express-accept-first.js';
import { documentPagesFor } from './document-pages.js';
import { extraPrice } from './express-chat-extras.js';
import { expressPaymentInProgress, loweredLineBasis, PAYMENT_IN_PROGRESS_MESSAGE } from './express-price-discussion.js';
import { EXPRESS_PAY_WINDOW_MS, expressPaymentOptions, homePrinterLimitMinor, isAcceptFirst } from './express-checkout-rules.js';
import { createExpressSnapshot, expressFail as fail, expressLinePrice, publicExpress } from './express-orders.js';
import { expressPriceSettings, expressProductForOrder, expressProductSettings } from './express.js';
import { expressPreviewState, isExpressPrintV2 } from './express-shop-pricing.js';
import { acknowledgeReplacementRule, EXPRESS_REPLACEMENT_LIMIT, EXPRESS_REPLACEMENT_WINDOW_MS, expressProductionPrints, pendingReplacement,
  paidReplacementTotals, replacementAwaitingPayment, replacementCount, replacementError, replacementHistory, replacementLocked, replacementPaidBasis, replacementSummary,
  replacementWorkHold } from './express-replacement-policy.js';
import { privilegedAdminMemberships, queueShopOrderInvalidate } from './notifications.js';
import { createExpressDraft, expressRouting, withClientCatalog } from './order-match-routes.js';
import { assertCheckoutPrintLayout, parsePaperSize, printLayoutCheck, PRINT_LAYOUTS } from './print-layout.js';
import { ACTIVE_REFUND_STATUSES, assertRefundWorkAllowed } from './refund-policy.js';
import { requestExpressReplacementRefund } from './refunds.js';
import { supplierCanWork } from './supplier-verification.js';
import { changesFor, supplementTotals } from './order-change-policy.js';
import { deliveryPinPaymentPending } from './delivery-pin-policy.js';
import { isReviewData, markReviewPayment } from './review-data.js';

const staff = user => ['ops_admin', 'super_admin'].includes(user?.role);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const keepOriginal = "Can't replace this file yet. Keep the original file.";
const countUnits = print => (print.pages?.printed ?? 0) * print.copies;
const missingPrice = error => ['paper_unavailable', 'express_listing_unavailable', 'express_listing_configuration_required',
  'document_capability_unavailable', 'express_file_replacement_no_shop_price', 'express_shop_unavailable'].includes(error.code);
const rerouteFileFields = ['fileId', 'copies', 'colour', 'paper', 'sides', 'layout', 'note', 'acceptedWarnings', 'pageRange',
  'printVersion', 'previewKey', 'colourMode', 'colourPages', 'orientation', 'planType'];
function rerouteFile(order, file, print) {
  const request = Object.fromEntries(rerouteFileFields.filter(key => Object.hasOwn(file, key)).map(key => [key, file[key]]));
  // A priced replacement has an exact listing label. When the shop could
  // not price the request, only the client's own selection is available.
  const stock = print?.paperStock ?? file.paperStock;
  if (order.expressOrder.paperPreview === true && stock) request.paperStock = stock;
  return request;
}

function event(store, order, row, ctx, action, auditOrderId = order.id) {
  const { at, id, actor } = ctx;
  const summary = replacementSummary(row);
  appendAudit(store, { actor, action: `express.file_replacement_${action}`, entityType: 'order',
    entityId: auditOrderId, orderId: auditOrderId, detail: { ...summary,
      ...(row.successorOrderId ? { successorOrderId: row.successorOrderId } : {}) } }, { at, id });
  const refund = order.expressOrder?.fileReplacementRefund;
  const title = action === 'sent' ? 'File replaced' : action === 'accepted' ? 'Replacement file accepted'
    : refund || action === 'no_shop_price' ? 'Replacement file could not be accepted' : 'Keep the original file';
  const body = action === 'sent' ? "Don't print the old file. Open the order to review the new file."
    : action === 'accepted' ? 'The shop accepted the new file.'
      : refund ? 'Do not print this order. Operations will reconcile the payment before another shop is asked.'
        : action === 'no_shop_price' ? 'This shop has no price for the new file. The client can choose another printer.' : keepOriginal;
  const roles = [{ userId: order.clientId, role: 'client' }, { userId: order.supplierId, role: 'supplier' },
    ...(store.shopMemberships || []).filter(member => member.shopId === order.supplierId && member.status === 'active')
      .map(member => ({ userId: member.userId, role: 'supplier' })), ...privilegedAdminMemberships(store)];
  const seen = new Set();
  for (const recipient of roles) {
    const key = `${recipient.userId}:${recipient.role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    store.notifications.push({ id: id('ntf'), userId: recipient.userId, appRole: recipient.role, at, orderId: order.id,
      type: `express_file_replacement_${action}`, title, body, read: false,
      ...(recipient.role === 'supplier' ? { shopId: order.supplierId,
        ...(action === 'sent' ? { expiresAt: row.answerBy } : {}) } : {}) });
  }
  order.updatedAt = at;
  queueShopOrderInvalidate(store, order, ['orders', 'jobs', 'notifications']);
}

function filePrint(store, user, order, file, ctx) {
  const input = { ...draftBody(order), files: [file], supplierId: order.supplierId };
  const draftStore = { ...store, carts: [], cartLines: [], foundingTesters: [] };
  try {
    return withClientCatalog(draftStore, user, () => {
      createExpressDraft(draftStore, user, input, ctx.id, ctx.at, null, null, { quoteOnly: true });
      const [line] = draftStore.cartLines;
      const item = draftStore.catalogItems.find(item => item.id === line.catalogItemId);
      assertCheckoutPrintLayout(item, line, fail);
      const original = store.files.find(row => row.fileId === line.artworkFileId);
      if (original.artworkCheck?.status !== 'passed') fail(409, 'artwork_file_check_failed');
      const [print] = createExpressSnapshot(draftStore.carts[0], [line], ctx.at).printSettings;
      if (print.outputAlreadyApplied) {
        const output = store.files.find(row => row.fileId === print.fileId);
        if (output?.ownerId !== user.id || output.state !== 'ready' || output.purpose !== 'artwork' || !output.objectKey
          || output.savedFileDeletionRequestedAt || output.expressRendering?.key !== line.expressPrint.analysisKey) fail(409, 'express_preview_required');
      }
      const pricing = expressLinePrice(line);
      const product = expressProductSettings(expressProductForOrder(order).type, print.paper);
      const production = {
        quantity: item.pricingUnit === 'per_unit' ? pricing.billableMilliUnits / 1000 : line.quantity,
        measurement: line.measurement, structuredSpecSnapshot: line.structuredSpec,
        artworkGuidance: artworkGuidanceSnapshot(draftStore, item, line, [print.fileId], ctx.at),
        replacementOptions: catalogGroupsForItem(draftStore, item.id).flatMap(group => group.options
          .filter(option => line.optionIds.includes(option.id)).map(option => ({ groupName: group.name, label: option.label }))),
        printLayout: print.outputAlreadyApplied ? { code: 'actual_size_centered', check: { prepared: true, outputAlreadyApplied: true } }
          : { code: line.printLayout, check: printLayoutCheck(draftStore, item, { optionIds: line.optionIds, fileIds: [original.fileId], layout: line.printLayout }) },
      };
      return { print, product: { ...product, unitCount: pricing.billableMilliUnits / 1000 }, production,
        printingMinor: pricing.lineSubtotalMinor };
    });
  } catch (error) {
    if (['express_listing_unavailable', 'express_listing_configuration_required', 'document_capability_unavailable'].includes(error.code)) {
      fail(409, 'express_file_replacement_no_shop_price', keepOriginal);
    }
    throw error;
  }
}

function complete(store, order, row, shopAnswer, ctx) {
  row.shopAnswer = shopAnswer;
  row.answeredAt = ctx.at;
  delete order.expressOrder.fileReplacementAnswerBy;
  if (shopAnswer !== 'accepted' && row.paidAttempt) {
    const basis = replacementPaidBasis(order);
    const refund = { replacementId: row.id, status: 'owed',
      printingFeeMinor: basis.principalMinor + basis.grossFeeMinor - basis.coverMinor,
      comparisonTotalMinor: basis.totalMinor };
    order.shopAcceptance.status = 'withdrawn';
    order.expressOrder.routing ||= { ...expressRouting({}, row.product.type), triedSupplierIds: [order.supplierId] };
    order.expressOrder.refundRequired = true;
    order.expressOrder.fileReplacementRefund = refund;
    order.expressOrder.reroute = { status: 'replacement_refund_pending', at: ctx.at };
    row.refundRequired = true;
    if (isReviewData(order)) {
      refund.simulated = true;
      refund.amountMinor = order.payments.initial.amountMinor + paidReplacementTotals(order).totalMinor;
      closeAttempt(store, order, ctx, { reason: 'Shop could not take the replacement. Simulated refund awaiting reconciliation.',
        by: ctx.actor?.id });
    } else {
      requestExpressReplacementRefund(store, order, refund, ctx);
    }
  }
  event(store, order, row, ctx, shopAnswer);
}

function unpricedReplacement(store, order, row, file, body, ctx, { preview, paid }) {
  const source = store.files.find(record => record.fileId === file.fileId && record.ownerId === order.clientId);
  if (source?.state !== 'ready' || source.purpose !== 'artwork' || !source.objectKey || source.savedFileDeletionRequestedAt) {
    fail(404, 'file_not_found');
  }
  if (source.artworkCheck?.status !== 'passed') fail(409, 'artwork_file_check_failed');
  const type = expressProductForOrder(order).type;
  if (isExpressPrintV2(file)) expressPreviewState(store, source, file, type);
  else {
    const product = expressPriceSettings(type, file.paper);
    if (!product || (product.papers ? !product.papers.includes(file.paper) : !parsePaperSize(file.paper))
      || !['bw', 'colour'].includes(file.colour) || !['one', 'two'].includes(file.sides)
      || !PRINT_LAYOUTS.includes(file.layout)) fail(400, 'invalid_express_print');
  }
  if (!Array.isArray(file.acceptedWarnings) || file.acceptedWarnings.length > 20
    || file.acceptedWarnings.some(warning => !['paper_size_mismatch', 'rgb_colour'].includes(warning))
    || file.optionIds != null) fail(400, 'invalid_express_print');
  const pages = documentPagesFor(store, { pricingUnit: 'per_page' }, { artworkFileId: source.fileId }, file.pageRange, { required: true });
  if (!Number.isSafeInteger(file.copies) || file.copies < 1 || !Number.isSafeInteger(pages.printed * file.copies)) fail(400, 'invalid_quantity');
  const newUnitCount = pages.printed * file.copies;
  const product = { ...expressProductSettings(type, file.paper), unitCount: newUnitCount };
  if (preview) return { status: 200, body: { preview: { orderId: order.id, lineItemId: row.lineItemId,
    mode: paid ? 'paid_reaccept' : 'resend', quoteStatus: 'no_shop_price', product, oldUnitCount: row.oldUnitCount, newUnitCount, canSend: false } } };
  if (body.confirmNoShopPrice !== true) fail(409, 'express_file_replacement_no_shop_price', 'Confirm that you want to find another printer.');
  Object.assign(row, { requestFile: rerouteFile(order, file), product, newUnitCount });
  (source.references ||= []).push({ type: 'order', id: order.id, field: `express_replacement:${row.id}` });
  (order.expressOrder.fileReplacements ||= []).push(row);
  if (!paid) openUnpricedReplacementChoices(store, order, row, ctx);
  complete(store, order, row, 'no_shop_price', ctx);
  return response(order, ctx.actor);
}

function paymentOptions(store, order, user, amountMinor, at) {
  const payBy = new Date(Date.parse(at) + EXPRESS_PAY_WINDOW_MS).toISOString();
  const options = expressPaymentOptions(store, { ...order, payments: { initial: { amountMinor } },
    expressOrder: { payBy } }, user, at);
  const method = options.methods.find(row => row.method === 'qr_ph');
  return { ...options, defaultMethod: method.available ? method.method : null, methods: [{ ...method, shopStartsOnReceipt: false }] };
}

function openPayment(store, order, row, quote, basis, options, ctx) {
  if (changesFor(store, order).length >= 50) fail(409, 'change_request_limit');
  const amountMinor = options.amountMinor;
  const originalPrincipalMinor = basis.principalMinor;
  const originalServiceFeeMinor = basis.feeMinor;
  const principalMinor = quote.supplierSubtotalMinor - originalPrincipalMinor;
  const feeMinor = quote.serviceFeeMinor - originalServiceFeeMinor;
  const grossFeeMinor = quote.grossServiceFeeMinor - basis.grossFeeMinor;
  if (principalMinor <= 0 || principalMinor + feeMinor !== amountMinor) fail(409, 'express_file_replacement_payment_unavailable');
  const collected = supplementTotals(store, order);
  if (!Number.isSafeInteger(order.totalMinor + collected.totalMinor + amountMinor)
    || !Number.isSafeInteger(order.supplierSubtotalMinor + collected.principalMinor + principalMinor)) fail(400, 'invalid_money');
  const changeId = ctx.id('change');
  const terms = { id: row.id, payBy: options.payBy, originalServiceFeeMinor,
    organizationDiscountRateBps: order.organizationDiscountRateBps || 0, memberPerkMinor: order.memberPerkMinor || 0 };
  const change = { id: changeId, orderId: order.id, supplierId: order.supplierId, lineItemId: row.lineItemId,
    status: 'pending_payment', version: 1, extraPrincipalMinor: principalMinor, feeMinor, totalMinor: amountMinor, createdAt: ctx.at,
    data: { expressReplacement: terms, originalPrincipalMinor, feeSchedule: quote.serviceFeeSchedule,
      reason: 'Express replacement file price difference.' } };
  // Review proofs follow the same change workflow, entirely on the order snapshot.
  if (isReviewData(order)) row.reviewChange = change;
  else store.orderChanges.push(change);
  row.shopAnswer = 'awaiting_payment';
  row.payment = markReviewPayment(order, { changeId, amountMinor, principalMinor, feeMinor, grossFeeMinor, status: 'pending_payment', version: 1,
    payBy: options.payBy, paymentOptions: options });
  order.expressOrder.fileReplacementAnswerBy = options.payBy;
  appendAudit(store, { actor: ctx.actor, action: 'express.file_replacement_payment_opened', entityType: 'order',
    entityId: order.id, orderId: order.id, detail: { replacementId: row.id, changeId, amountMinor, payBy: options.payBy } }, ctx);
  order.updatedAt = ctx.at;
  invalidateWorkHold(store, order);
}

/** The top-up work hold changed: refetch pings reach every active member signed in to the assigned shop. */
function invalidateWorkHold(store, order) {
  queueShopOrderInvalidate(store, order, ['orders', 'jobs']);
}

export function updateReplacementPayment(store, order, change, ctx) {
  const row = replacementAwaitingPayment(order);
  if (!row || row.payment.changeId !== change.id) fail(409, 'express_file_replacement_not_pending');
  Object.assign(row.payment, { status: change.status, version: change.version });
  if (change.status === 'applied') {
    row.payment.confirmedAt = ctx.at;
    if (isReviewData(order)) row.payment.confirmationSource = change.data.payment.confirmationSource;
    // The receipt is verified. Keep it in the paid basis even if the shop
    // lost a required option since the quote. Only a compatible job gets
    // a shop invitation, artwork access and an answer clock.
    if (order.expressOrder.paperPreview && !canPrintPaperOrder(store, order, order.supplierId, ctx.at, {
      replacement: { index: row.index, print: row.print },
    })) {
      complete(store, order, row, 'no_shop_price', ctx);
    } else {
      row.shopAnswer = 'pending';
      sendToShop(store, order, row, ctx);
    }
  } else if (change.status === 'pending_confirmation') {
    delete order.expressOrder.fileReplacementAnswerBy;
  } else if (change.status === 'pending_payment') {
    order.expressOrder.fileReplacementAnswerBy = row.payment.payBy;
  }
  invalidateWorkHold(store, order);
}

function sendToShop(store, order, row, ctx) {
  row.sentAt = ctx.at;
  row.answerBy = new Date(Date.parse(ctx.at) + EXPRESS_REPLACEMENT_WINDOW_MS).toISOString();
  order.expressOrder.fileReplacementAnswerBy = row.answerBy;
  event(store, order, row, ctx, 'sent');
}

function closeReplacementPayment(store, order, row, answer, ctx) {
  const change = changesFor(store, order).find(change => change.id === row.payment.changeId);
  if (change?.status !== 'pending_payment') fail(409, 'change_payment_unavailable');
  change.status = 'closed';
  change.version += 1;
  change.data.closedAt = ctx.at;
  change.data.closureReason = answer === 'payment_expired' ? 'The QR payment window expired.' : 'The client closed the QR payment window.';
  row.shopAnswer = answer;
  row.answeredAt = ctx.at;
  Object.assign(row.payment, { status: 'closed', version: change.version });
  delete order.expressOrder.fileReplacementAnswerBy;
  appendAudit(store, { actor: ctx.actor, action: `express.file_replacement_${answer}`, entityType: 'order',
    entityId: order.id, orderId: order.id, detail: { replacementId: row.id, changeId: change.id } }, ctx);
  order.updatedAt = ctx.at;
  invalidateWorkHold(store, order);
}

export function sweepExpressReplacement(store, order, ctx) {
  const payment = replacementAwaitingPayment(order);
  if (payment?.payment.status === 'pending_payment' && Date.parse(ctx.at) >= Date.parse(payment.payment.payBy)) {
    closeReplacementPayment(store, order, payment, 'payment_expired', ctx);
    return true;
  }
  const row = pendingReplacement(order);
  if (!row || Date.parse(ctx.at) < Date.parse(row.answerBy)) return false;
  complete(store, order, row, 'timed_out', ctx);
  return true;
}

function response(order, actor, { previous, error, mutated = true } = {}) {
  return { status: error ? 409 : 200, mutated, body: { ...(error ? { error, message: keepOriginal } : {}),
    orderId: order.id, state: order.state, expressOrder: publicExpress(order, actor),
    ...(previous ? { previousOrderId: previous.id } : {}) } };
}

function reconcileReviewRefund(store, order, body, ctx) {
  const refund = order.expressOrder.fileReplacementRefund;
  if (!isReviewData(order) || !refund?.simulated || refund.replacementId !== body.id || refund.amountMinor !== body.amountMinor) {
    fail(409, 'express_file_replacement_reconciliation_mismatch');
  }
  if (refund.status === 'paid') return response(order, ctx.actor, { mutated: false });
  openRefundedReplacementChoices(store, order, ctx);
  appendAudit(store, { actor: ctx.actor, action: 'express.file_replacement_refund_reconciled', entityType: 'order',
    entityId: order.id, orderId: order.id, detail: { replacementId: body.id, amountMinor: refund.amountMinor, simulated: true } }, ctx);
  return response(order, ctx.actor);
}

function respond(store, order, body, ctx) {
  const row = replacementHistory(order).find(row => row.id === body.id);
  if (!row || !['accept', 'decline'].includes(body.decision) || row.successorOrderId
    || !['pending', 'accepted', 'declined', 'timed_out'].includes(row.shopAnswer)) fail(409, 'express_file_replacement_not_pending');
  if (row.shopAnswer === 'pending') {
    if (sweepExpressReplacement(store, order, ctx)) return response(order, ctx.actor, { error: row.refundRequired ? null : replacementError.timed_out });
    if (replacementLocked(order)) fail(409, 'express_file_replacement_locked');
    if (body.decision === 'accept') assertPaperAcceptance(store,order,ctx.at,{includePending:true});
    complete(store, order, row, body.decision === 'accept' ? 'accepted' : 'declined', ctx);
    return response(order, ctx.actor, { error: row.refundRequired ? null : replacementError[row.shopAnswer] });
  }
  if (row.shopAnswer === 'accepted' && body.decision !== 'accept') fail(409, 'express_file_replacement_not_pending');
  return response(order, ctx.actor, { error: row.refundRequired ? null : replacementError[row.shopAnswer], mutated: false });
}

function create(store, order, body, req, ctx, { preview = false } = {}) {
  if (!isObject(body.file) || typeof body.lineItemId !== 'string'
    || Object.keys(body).some(key => !['lineItemId', 'file', 'approval', 'expectedTotalMinor', 'confirmNoShopPrice', 'fileReplacementAcknowledged'].includes(key))
    || (body.fileReplacementAcknowledged !== undefined && typeof body.fileReplacementAcknowledged !== 'boolean')
    || (body.confirmNoShopPrice !== undefined && typeof body.confirmNoShopPrice !== 'boolean')
    || (body.expectedTotalMinor !== undefined && (!Number.isSafeInteger(body.expectedTotalMinor) || body.expectedTotalMinor < 0))) {
    fail(400, 'invalid_express_file_replacement');
  }
  const e = order.expressOrder;
  const key = req.headers?.['idempotency-key'];
  if (!preview && (typeof key !== 'string' || !key.trim() || key.length > 200)) fail(400, 'invalid_idempotency_key');
  const keyHash = preview ? null : createHash('sha256').update(key).digest('hex');
  const fingerprint = preview ? null : createHash('sha256').update(JSON.stringify(body,
    (_key, value) => isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex');
  const replay = keyHash && replacementHistory(order).find(row => row.keyHash === keyHash);
  if (replay) {
    if (replay.fingerprint !== fingerprint) fail(409, 'idempotency_key_conflict');
    const successor = replay.successorOrderId && store.orders.find(row => row.id === replay.successorOrderId && !row.removedAt);
    if (replay.successorOrderId && !successor) fail(409, 'express_file_replacement_not_available');
    return response(successor || order, ctx.actor,
      { previous: successor ? order : null, error: replay.refundRequired ? null : replacementError[replay.shopAnswer], mutated: false });
  }
  if (store.settings.expressFileReplacementEnabled !== true) fail(404, 'express_file_replacement_disabled');
  if (replacementLocked(order)) fail(409, 'express_file_replacement_locked');
  if (replacementCount(order) >= EXPRESS_REPLACEMENT_LIMIT) fail(409, 'express_file_replacement_limit');
  if (replacementWorkHold(order)) fail(409, 'express_file_replacement_pending');
  if (order.groupOrder || order.basketId || e.reroute?.status === 'moved') fail(409, 'express_file_replacement_not_available');
  const firstOffer = order.state === 'supplier_assigned' && ['pending', 'discussing'].includes(order.shopAcceptance?.status);
  const beforeFirstPayment = order.state === 'awaiting_initial_payment' && order.shopAcceptance?.status === 'accepted'
    && Date.parse(ctx.at) < Date.parse(e.payBy);
  const unpaid = isAcceptFirst(order) && (firstOffer || beforeFirstPayment) && order.payments?.initial?.status === 'not_submitted';
  const paid = order.state === 'payment_authorized' && order.shopAcceptance?.status === 'accepted'
    && order.payments?.initial?.status === 'confirmed' && order.payments?.final_online?.status === 'not_required'
    && (order.payments.initial.method === 'qr_manual' || order.payments.initial.amountMinor === 0);
  if (body.approval !== undefined && !unpaid) fail(400, 'invalid_express_file_replacement');
  if (!unpaid && !paid) fail(409, 'express_file_replacement_not_available', keepOriginal);
  // A transfer may already be on its way for the started amount: never cancel this attempt under it.
  if (unpaid && expressPaymentInProgress(order)) fail(409, 'express_payment_in_progress', PAYMENT_IN_PROGRESS_MESSAGE);
  assertRefundWorkAllowed(store, order);
  if (paid && (store.refundRequests || []).some(request => request.orderId === order.id && ACTIVE_REFUND_STATUSES.includes(request.status))) {
    fail(409, 'refund_fulfillment_stopped');
  }
  if (paid && changesFor(store, order).some(change => ['pending', 'pending_payment', 'pending_confirmation'].includes(change.status))) {
    fail(409, 'change_request_already_open');
  }
  if (paid && deliveryPinPaymentPending(order)) fail(409, 'delivery_pin_payment_pending');
  const lines = store.orderLineItems.filter(line => line.orderId === order.id)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const index = lines.findIndex(line => line.id === body.lineItemId);
  const prints = expressProductionPrints(order);
  const oldPrint = prints[index];
  if (!oldPrint) fail(404, 'express_file_replacement_line_not_found');
  if (prints.some(print => [print.fileId, print.sourceFileId].includes(body.file.fileId))) fail(409, 'express_file_replacement_new_file_required');
  const file = { ...body.file, note: oldPrint.note || '' };
  delete file.catalogItemId;
  if (e.paperPreview === true && file.paperStock != null) {
    if (typeof file.paperStock !== 'string' || !file.paperStock.trim() || file.paperStock.trim().length > 100)
      fail(400, 'invalid_express_print');
    file.paperStock = file.paperStock.trim();
  }
  const row = { id: ctx.id('exreplace'), keyHash, fingerprint, index, lineItemId: body.lineItemId, at: ctx.at,
    oldUnitCount: countUnits(oldPrint), shopAnswer: 'pending', paidAttempt: paid };
  if (unpaid && (preview || body.confirmNoShopPrice === true)) {
    // Unpriced proposals can withdraw the original shop without a checkout.
    replacementDecision(store, order, index, file, ctx.at);
  }
  if (unpaid && !preview && body.confirmNoShopPrice !== true) {
    let next;
    try {
      next = resendExpressReplacement(store, order, { index, file, approval: body.approval }, ctx);
    } catch (error) {
      if (missingPrice(error)) return unpricedReplacement(store, order, row, file, body, ctx, { preview, paid });
      throw error;
    }
    const print = next.expressOrder.printSettings[index];
    const product = expressProductSettings(e.routing.productType, print.paper);
    Object.assign(row, { product: { ...product, unitCount: countUnits(print) }, newUnitCount: countUnits(print),
      shopAnswer: 'resent', successorOrderId: next.id, answerBy: next.shopAcceptance.deadlineAt });
    (e.fileReplacements ||= []).push(row);
    event(store, next, row, ctx, 'sent', order.id);
    return response(next, ctx.actor, { previous: order });
  }
  if (unpaid && e.askPrice) {
    if (!preview) fail(409, 'express_file_replacement_quote_changed', 'Preview the replacement price again.');
    return { status: 200, body: { preview: { orderId: order.id, lineItemId: row.lineItemId,
      oldUnitCount: row.oldUnitCount, mode: 'resend', quoteStatus: 'awaiting_shop' } } };
  }
  let proposed;
  try {
    proposed = filePrint(store, ctx.actor, order, file, ctx);
    // Resend already rebuilds the entire draft. Preview, confirmation and
    // paid sends must also qualify every effective line before quoting money.
    if (e.paperPreview) assertPaperAcceptance(store, order, ctx.at, { replacement: { index, print: proposed.print } });
  } catch (error) {
    if (missingPrice(error)) return unpricedReplacement(store, order, row, file, body, ctx, { preview, paid });
    throw error;
  }
  const repricedLines = new Map(replacementHistory(order).filter(row => row.shopAnswer === 'accepted')
    .map(row => [row.lineItemId, row.printingMinor]));
  repricedLines.set(row.lineItemId, proposed.printingMinor);
  const originalInputs = draftBody(order).files;
  // An untouched line keeps its share of an accepted lower price, never the original listed amount.
  const loweredLines = loweredLineBasis(order, lines);
  const printingMinor = lines.reduce((sum, line, position) => {
    const acceptedPrice = repricedLines.get(line.id);
    if (acceptedPrice != null) return sum + BigInt(acceptedPrice);
    if (loweredLines) return sum + BigInt(loweredLines.get(line.id));
    if (line.lineSubtotalMinor > 0 || !e.askPrice) return sum + BigInt(line.lineSubtotalMinor);
    return sum + BigInt(filePrint(store, ctx.actor, order, originalInputs[position], ctx).printingMinor);
  }, 0n);
  if (printingMinor > BigInt(Number.MAX_SAFE_INTEGER)) fail(400, 'invalid_money');
  const serviceFeeSchedule = order.serviceFeeSchedule ?? { version: 1, rateBps: order.serviceFeeRateBps };
  const money = extraPrice({ ...order, serviceFeeSchedule }, e.shopExtras?.items ?? [], Number(printingMinor));
  const basis = paid ? replacementPaidBasis(order) : null;
  const quotedTotalMinor = money.totalMinor - (basis?.coverMinor ?? 0);
  const increaseMinor = paid ? Math.max(0, quotedTotalMinor - basis.totalMinor) : 0;
  const options = increaseMinor ? paymentOptions(store, order, ctx.actor, increaseMinor, ctx.at) : null;
  const homeLimit = order.homePrinter?.supplierId === order.supplierId ? homePrinterLimitMinor(store.settings) : null;
  const blocked = increaseMinor > 0 && (!options.defaultMethod || money.supplierSubtotalMinor <= basis.principalMinor
    || (homeLimit != null && quotedTotalMinor > homeLimit));
  if (preview) return { status: 200, body: { preview: {
    orderId: order.id, lineItemId: row.lineItemId, mode: unpaid ? 'resend' : 'paid_reaccept', quoteStatus: 'priced',
    product: proposed.product, oldUnitCount: row.oldUnitCount, newUnitCount: proposed.product.unitCount,
    ...(paid ? { paidTotalMinor: basis.totalMinor, quotedTotalMinor, differenceMinor: increaseMinor } : {}),
    canSend: !blocked,
    ...(increaseMinor ? { requiresPayment: true } : {}),
    ...(blocked ? { error: 'express_file_replacement_payment_unavailable' } : {}),
  } } };
  if (blocked) fail(409, 'express_file_replacement_payment_unavailable', keepOriginal);
  if (body.confirmNoShopPrice === true) fail(409, 'express_file_replacement_quote_changed', 'Preview the replacement price again.');
  if ((increaseMinor || body.expectedTotalMinor !== undefined) && body.expectedTotalMinor !== quotedTotalMinor) {
    fail(409, 'express_file_replacement_quote_changed', 'Preview the replacement price again.');
  }
  if (increaseMinor) {
    acknowledgeReplacementRule(store.settings, order, body.fileReplacementAcknowledged, ctx.at);
  }
  Object.assign(row, proposed, { newUnitCount: proposed.product.unitCount, requestFile: rerouteFile(order, file, proposed.print) });
  for (const fileId of [row.print.fileId, row.print.sourceFileId].filter(Boolean)) {
    const linked = store.files.find(file => file.fileId === fileId);
    (linked.references ||= []).push({ type: 'order', id: order.id, field: `express_replacement:${row.id}` });
  }
  (e.fileReplacements ||= []).push(row);
  if (increaseMinor) openPayment(store, order, row, money, basis, options, ctx);
  else sendToShop(store, order, row, ctx);
  return response(order, ctx.actor);
}

export async function routeExpressFileReplacement({ req, url, store, user, readBody, now, id }) {
  if (req.method === 'GET' && url.pathname === '/ops/express/file-replacements') {
    if (!staff(user) || !store.userRoleMemberships.some(row => row.userId === user.id && row.role === user.role)) fail(403, 'forbidden');
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) fail(400, 'invalid_express_replacement_page');
    const orders = new Map(store.orders.filter(order => !order.removedAt).map(order => [order.id, order]));
    const logs = [...orders.values()].flatMap(order => replacementHistory(order)
      .filter(row => !['awaiting_payment', 'payment_cancelled', 'payment_expired'].includes(row.shopAnswer)).map(row => {
      const successor = orders.get(row.successorOrderId);
      const firstAnswer = successor?.expressOrder?.events?.find(event => ['accepted', 'declined', 'timed_out'].includes(event.state));
      const answer = successor?.shopAcceptance;
      return { ...replacementSummary(row), orderId: order.id, orderNumber: order.orderNumber ?? order.id,
        ...(successor ? { successorOrderId: successor.id, shopAnswer: firstAnswer?.state ?? answer?.status ?? row.shopAnswer,
          answeredAt: firstAnswer?.at ?? answer?.acceptedAt ?? null } : {}) };
    })).sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    return { status: 200, body: { fileReplacements: logs.slice(offset, offset + limit),
      nextOffset: logs.length > offset + limit ? offset + limit : null } };
  }
  const match = /^\/orders\/([^/]+)\/express\/file-replacement(?:\/(respond|preview|cancel-payment|reconcile))?$/.exec(url.pathname);
  if (!match || req.method !== 'POST') return null;
  const order = store.orders.find(row => row.id === match[1] && row.orderType === 'express' && row.expressOrder && !row.removedAt);
  if (!order) fail(404, 'order_not_found');
  const responding = match[2] === 'respond';
  const reconciling = match[2] === 'reconcile';
  const authorized = reconciling ? staff(user) : responding ? user?.role === 'supplier' && user.id === order.supplierId
    : user?.role === 'client' && user.id === order.clientId;
  if (!authorized) fail(403, 'forbidden');
  if (responding && !supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
  const body = await readBody(req);
  if (!isObject(body)) fail(400, 'invalid_express_file_replacement');
  const ctx = { at: now(), id, actor: user };
  if (reconciling) return reconcileReviewRefund(store, order, body, ctx);
  if (match[2] === 'cancel-payment') {
    const row = replacementHistory(order).find(row => row.id === body.id);
    if (!row) fail(409, 'express_file_replacement_not_pending');
    if (['payment_cancelled', 'payment_expired'].includes(row.shopAnswer)) return response(order, user, { mutated: false });
    if (row.shopAnswer !== 'awaiting_payment') fail(409, 'change_payment_unavailable');
    closeReplacementPayment(store, order, row, Date.parse(ctx.at) >= Date.parse(row.payment.payBy) ? 'payment_expired' : 'payment_cancelled', ctx);
    return response(order, user);
  }
  return responding ? respond(store, order, body, ctx) : create(store, order, body, req, ctx, { preview: match[2] === 'preview' });
}
