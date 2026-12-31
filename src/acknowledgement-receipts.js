import { clientInvoice } from './invoice-projection.js';
import { basketForOrder } from './baskets.js';
import { riderCanWork, privilegedAdminMemberships, queueOrderInvalidate } from './notifications.js';
import { paymentSettled } from './operational-model.js';
import { lineProductSelection, receiptItemDescription } from './preview-product-selection.js';
import { textDocumentPdf } from './text-document-pdf.js';
import { assignmentTime } from './rider-tracking.js';

export const ACKNOWLEDGEMENT_NOTE = 'This temporary receipt acknowledges initial receipt pending final processing. It does not replace an Official Receipt or final invoice.';
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const money = value => {
  if (!Number.isSafeInteger(value)) fail('acknowledgement_amount_unavailable');
  return value;
};
const sum = values => money(Number(values.reduce((total, value) => total + BigInt(money(value)), 0n)));
const staff = user => ['ops_admin', 'super_admin'].includes(user?.role);
const digitalMethods = new Set(['qr_manual', 'gcash', 'maya', 'bank_transfer', 'qr_ph']);

/** The door handover is over: delivery evidence is recorded or the handover code was used. */
function handoverFinished(order) {
  return Boolean(order.deliveryEvidence?.recordedAt || order.handover?.consumedAt);
}

/** Receipt-only billing exception: recorded arrival in the current, unfinished door handover. */
export function activeAcknowledgementHandover(order, user) {
  const assignedAt = assignmentTime(order);
  const progress = order.riderProgress;
  return user?.role === 'rider' && order.riderId === user.id && order.fulfillmentMode === 'delivery'
    && ['picked_up', 'out_for_delivery'].includes(order.state)
    && !handoverFinished(order)
    && progress?.riderId === user.id && progress.assignedAt === assignedAt
    && Number.isFinite(Date.parse(progress.events?.arrived))
    && (!assignedAt || Date.parse(progress.events.arrived) >= Date.parse(assignedAt));
}

/** No catalog/settings lookups: only the checkout snapshot and recorded payments. */
export function acknowledgementSnapshot(store, order, at) {
  const basket = basketForOrder(store, order.id);
  const invoice = (store.orderInvoices || []).find(row => row.orderId === (basket?.receiptOrderId || order.id))?.snapshot;
  let source = basket ? invoice?.groups?.find(group => group.orderId === order.id) : invoice;
  let quotedLines;
  if (basket && !source) fail('acknowledgement_amount_unavailable');
  if (!source) {
    // Older orders may predate the invoice table but retain immutable line snapshots.
    const lines = (store.orderLineItems || []).filter(line => line.orderId === order.id);
    if (!lines.length) {
      // A legacy quoted order has one aggregate product price, no stored unit rate.
      // Preserve that fact instead of inventing a price by dividing/rounding it.
      if (!order.title || !Number.isSafeInteger(order.quantity) || order.quantity < 1) fail('acknowledgement_amount_unavailable');
      quotedLines = [{ id: order.id, description: order.title, quantity: order.quantity, unitPriceMinor: null,
        subtotalMinor: sum([order.supplierSubtotalMinor, order.grossServiceFeeMinor ?? order.serviceFeeMinor]) }];
    }
    source = { itemSubtotalMinor: order.supplierSubtotalMinor, serviceFeeMinor: order.serviceFeeMinor,
      grossServiceFeeMinor: order.grossServiceFeeMinor, serviceFeeRateBps: order.serviceFeeRateBps,
      serviceFeeSchedule: order.serviceFeeSchedule, deliveryFeeMinor: order.deliveryFeeMinor, totalMinor: order.totalMinor,
      lines: lines.map(line => ({ id: line.id, itemName: line.itemNameSnapshot, quantity: line.quantity,
        unitPriceMinor: line.effectiveUnitPriceMinor, amountMinor: line.lineSubtotalMinor })) };
  }
  if (source.totalMinor !== order.totalMinor || source.deliveryFeeMinor !== order.deliveryFeeMinor) fail('acknowledgement_amount_mismatch');
  if (!quotedLines && !source.lines?.length) fail('acknowledgement_amount_unavailable');
  const orderLines = new Map((store.orderLineItems || []).filter(line => line.orderId === order.id).map(line => [line.id, line]));
  const projected = quotedLines ? null : clientInvoice(source, { hideSupplierAmounts: true });
  const lines = quotedLines ?? projected.lines.map(line => {
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0 || !line.itemName) fail('acknowledgement_amount_unavailable');
    // A preview product's stored unit price is the price of the whole job. Read the stored line, never current enrolment.
    const stored = orderLines.get(line.id);
    const wholeJobPrice = line.quantity > 1 && lineProductSelection(stored) !== null;
    return { id: line.id, description: receiptItemDescription(stored, line.itemName, line.quantity), quantity: line.quantity,
      unitPriceMinor: wholeJobPrice ? null : money(line.clientUnitPriceMinor), subtotalMinor: money(line.clientAmountMinor) };
  });
  const redelivery=order.cashProgress?.redelivery?.paidAt ? order.cashProgress.redelivery : null;
  const deliveryFeeMinor = sum([order.deliveryFeeMinor,redelivery?.feeMinor||0]);
  const organizationDiscountMinor = money(order.organizationDiscountMinor ?? 0);
  const voucherDiscountMinor = money(order.voucherDiscountMinor ?? 0);
  const memberPerkMinor = money(order.memberPerkMinor ?? 0);
  const grandTotalMinor = sum([order.totalMinor,redelivery?.feeMinor||0]);
  const roundingAdjustmentMinor = sum([grandTotalMinor, -deliveryFeeMinor, organizationDiscountMinor, voucherDiscountMinor, memberPerkMinor,
    ...lines.map(line => -line.subtotalMinor)]);
  if (Math.abs(roundingAdjustmentMinor) > lines.length) fail('acknowledgement_amount_mismatch');
  const issuedTo = store.users.find(user => user.id === order.clientId)?.name;
  if (!issuedTo) fail('acknowledgement_customer_unavailable');
  const payments = Object.entries(order.payments || {}).filter(([, p]) => p.amountMinor > 0).map(([code, recorded]) => {
    const payment = basket && basket.payment.method!=='cash' && code === 'initial' ? { ...recorded, ...basket.payment, amountMinor: recorded.amountMinor } : recorded;
    if (!paymentSettled(payment)) fail('acknowledgement_payment_pending');
    const repaid=order.cashProgress?.repaymentConfirmedAt && code==='initial';
    const method = repaid ? 'qr_manual' : payment.method ?? null;
    const type = method === 'cash' ? 'cash' : digitalMethods.has(method) ? 'digital' : 'unknown';
    return { code, type, method, reference: repaid ? order.cashProgress.repayment.reference : payment.reference ?? null, amountMinor: money(payment.amountMinor),
      amountReceivedMinor: type === 'cash' && payment.amountReceivedMinor != null ? money(payment.amountReceivedMinor) : null,
      changeMinor: type === 'cash' && payment.changeMinor != null ? money(payment.changeMinor) : null };
  });
  if (redelivery?.feeMinor) payments.push({code:'redelivery',type:'digital',method:'qr_manual',reference:redelivery.payment.reference,
    amountMinor:redelivery.feeMinor,amountReceivedMinor:null,changeMinor:null});
  if (sum(payments.map(p => p.amountMinor)) !== grandTotalMinor) fail('acknowledgement_amount_mismatch');
  return { version: 1, orderId: order.id, orderNumber: order.id, issuedAt: at, issuedTo, currency: 'PHP',
    lines, deliveryFeeMinor, organizationDiscountMinor, voucherDiscountMinor,
    ...(memberPerkMinor ? { memberPerkMinor, memberPerkLabel: order.memberPerk.label } : {}), roundingAdjustmentMinor,
    grandTotalMinor, payments, note: ACKNOWLEDGEMENT_NOTE };
}

export async function readAcknowledgement(database, orderId) {
  return (await database.query('SELECT snapshot FROM acknowledgement_receipts WHERE order_id=$1', [orderId])).rows[0]?.snapshot ?? null;
}

/** Caller holds the domain transaction, so snapshot, number, audit and inbox commit together. */
export async function issueAcknowledgement({ database, store, order, user, now, id, audit }) {
  if (!database.inWriteTransaction()) throw new Error('Acknowledgement issuance requires a write transaction');
  const existing = await readAcknowledgement(database, order.id);
  if (existing) return { receipt: existing, created: false };
  if (order.fulfillmentMode !== 'delivery' || !order.riderId || !['picked_up', 'out_for_delivery'].includes(order.state)) {
    fail('acknowledgement_not_available');
  }
  const at = now();
  const snapshot = acknowledgementSnapshot(store, order, at);
  const sequence = (await database.query(`UPDATE acknowledgement_receipt_counter
    SET last_number=last_number+1 WHERE singleton RETURNING last_number`)).rows[0].last_number;
  const receipt = { ...snapshot, arNumber: `AR-${String(sequence).padStart(10, '0')}` };
  await database.query(`INSERT INTO acknowledgement_receipts(order_id,ar_sequence,issued_at,grand_total_minor,rounding_adjustment_minor,snapshot)
    VALUES($1,$2,$3,$4,$5,$6)`, [order.id, sequence, at, receipt.grandTotalMinor, receipt.roundingAdjustmentMinor, receipt]);
  audit(store, { actor: user, action: 'acknowledgement_receipt.issued', entityType: 'order', entityId: order.id,
    orderId: order.id, detail: { arNumber: receipt.arNumber } });
  for (const recipient of [{ userId: order.clientId, role: 'client' }, ...privilegedAdminMemberships(store)]) {
    store.notifications.push({ id: id('ntf'), userId: recipient.userId, appRole: recipient.role, orderId: order.id,
      type: 'acknowledgement_receipt_ready', title: 'Acknowledgement receipt ready',
      body: 'Your delivery acknowledgement receipt is available on the order.', at, read: false });
  }
  queueOrderInvalidate(store, order, ['orders', 'dispatch', 'notifications']);
  return { receipt, created: true };
}

const pesos = amount => {
  const value = BigInt(amount);
  const absolute = value < 0n ? -value : value;
  return `PHP ${value < 0n ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
};
/**
 * The downloadable copy says how this receipt is signed. A digital signature is named
 * on it; an unsigned receipt on a handover still at the door is signed on the rider's
 * phone, so it carries no paper lines. Only a handover finished without a digital
 * signature (an older rider build) keeps the paper lines that copy was signed on.
 */
export function acknowledgementPdf(receipt, signature = null, { handedOver = false } = {}) {
  const lines = ['GRIDGO ACKNOWLEDGEMENT RECEIPT', '', `AR number: ${receipt.arNumber}`,
    `Order number: ${receipt.orderNumber}`, `Date issued: ${receipt.issuedAt}`, `Issued to: ${receipt.issuedTo}`, '',
    'Item description / quantity / unit price / subtotal'];
  for (const line of receipt.lines) {
    lines.push(line.description, `  Quantity: ${line.quantity}   Unit price: ${line.unitPriceMinor == null ? 'not recorded' : pesos(line.unitPriceMinor)}   Subtotal: ${pesos(line.subtotalMinor)}`);
  }
  lines.push('', 'Unit prices are indicative; use the item subtotals for this receipt.',
    `Delivery fee: ${pesos(receipt.deliveryFeeMinor)}`);
  if (receipt.organizationDiscountMinor) lines.push(`Organization discount: ${pesos(-receipt.organizationDiscountMinor)}`);
  if (receipt.memberPerkMinor) lines.push(`${receipt.memberPerkLabel} perk: ${pesos(-receipt.memberPerkMinor)}`);
  if (receipt.voucherDiscountMinor) lines.push(`Voucher discount: ${pesos(-receipt.voucherDiscountMinor)}`);
  if (receipt.roundingAdjustmentMinor) lines.push(`Rounding adjustment: ${pesos(receipt.roundingAdjustmentMinor)}`);
  lines.push(`Grand total: ${pesos(receipt.grandTotalMinor)}`, '', 'Recorded payments (no amount to collect at the door)');
  const methodLabels = { qr_manual: 'Digital payment (manual QR)', gcash: 'GCash', maya: 'Maya',
    bank_transfer: 'Bank transfer', qr_ph: 'QR Ph', cash: 'Cash' };
  for (const payment of receipt.payments) {
    lines.push(`${methodLabels[payment.method] ?? payment.method ?? 'Payment method not recorded'}: ${pesos(payment.amountMinor)}`,
      `  Reference: ${payment.reference ?? 'not recorded'}`);
    if (payment.type === 'cash') lines.push(`  Amount received: ${payment.amountReceivedMinor == null ? 'not recorded' : pesos(payment.amountReceivedMinor)}`,
      `  Change: ${payment.changeMinor == null ? 'not recorded' : pesos(payment.changeMinor)}`);
  }
  if (signature) lines.push('', `Received by: ${signature.signerName}`, `Signed at: ${signature.signedAt}`,
    `Digital signature evidence: ${signature.fileId}`);
  lines.push('', GRIDGO_INVOICE_NOTE, '');
  if (signature) lines.push('The digital signature image is available privately from the order.');
  else if (handedOver) {
    lines.push('Collected by (paper signature): __________________________',
      'Received by (paper signature): __________________________', '',
      'Signatures remain on the paper copy; this download does not certify a signature.');
  } else lines.push('Not signed yet. The person receiving the order signs it on the rider\'s phone at the door.');
  lines.push('', receipt.note);
  return textDocumentPdf(lines, 'GRIDGO Acknowledgement Receipt', { winAnsi: true });
}

export async function routeAcknowledgement(args) {
  const { req, url, store, user, database } = args;
  const match = /^\/orders\/([^/]+)\/acknowledgement-receipt(\/download)?$/.exec(url.pathname);
  if (!match) return null;
  if (!user) fail('unauthorized', 401);
  const order = store.orders.find(row => row.id === match[1]);
  if (!order) fail('order_not_found', 404);
  const rider = activeAcknowledgementHandover(order, user) && riderCanWork(store, user.id);
  const owner = user.role === 'client' && order.clientId === user.id;
  if (!staff(user) && !owner && !rider) fail('forbidden', 403);
  if (req.method === 'POST' && !match[2]) {
    if (!rider && !staff(user)) fail('forbidden', 403);
    const { receipt, created } = await issueAcknowledgement({ ...args, order });
    return { status: created ? 201 : 200, body: { receipt, signature: order.acknowledgementSignature ?? null, invoiceNote: GRIDGO_INVOICE_NOTE }, mutated: created };
  }
  if (req.method !== 'GET') fail('not_found', 404);
  if (match[2] && !owner && !staff(user)) fail('forbidden', 403);
  const receipt = await readAcknowledgement(database, order.id);
  if (!receipt) fail('acknowledgement_receipt_not_found', 404);
  if (match[2]) return { status: 200, pdf: acknowledgementPdf(receipt, order.acknowledgementSignature, { handedOver: handoverFinished(order) }), filename: `${receipt.arNumber}.pdf` };
  return { status: 200, body: { receipt, signature: order.acknowledgementSignature ?? null, invoiceNote: GRIDGO_INVOICE_NOTE } };
}

export const GRIDGO_INVOICE_NOTE = 'The official invoice comes from GRIDGO.';
/** Signature is separate immutable handover evidence; the numbered receipt snapshot never changes. */
export function recordAcknowledgementSignature({ store, order, user, receipt, signature, at, id, audit, digitalRequired = false }) {
  if (signature === undefined && !digitalRequired) return;
  if (!signature || typeof signature !== 'object' || Array.isArray(signature)) fail('acknowledgement_signature_required', 400);
  const signerName = typeof signature.signerName === 'string' ? signature.signerName.trim() : '';
  if (signerName.length < 2 || signerName.length > 120) fail('acknowledgement_signer_name_required', 400);
  if (signature.arNumber !== receipt.arNumber) fail('acknowledgement_receipt_mismatch', 400);
  const file = store.files.find(f => f.fileId === signature.fileId && f.ownerId === user.id
    && f.purpose === 'acknowledgement_signature' && f.state === 'ready' && f.detectedContentType === 'image/png'
    && (f.references || []).some(ref => ref.type === 'order' && ref.id === order.id
      && ref.riderId === user.id && ref.assignedAt === assignmentTime(order)));
  if (!file) fail('invalid_acknowledgement_signature', 400);
  if (order.acknowledgementSignature) fail('acknowledgement_signature_immutable');
  order.acknowledgementSignature = { fileId: file.fileId, signerName, signedAt: at,
    riderId: user.id, arNumber: receipt.arNumber };
  audit(store, { actor: user, action: 'acknowledgement_receipt.signed', entityType: 'order', entityId: order.id,
    orderId: order.id, detail: order.acknowledgementSignature });
  for (const recipient of [{ userId: order.clientId, role: 'client' }, ...privilegedAdminMemberships(store)]) {
    store.notifications.push({ id: id('ntf'), userId: recipient.userId, appRole: recipient.role, orderId: order.id,
      type: 'acknowledgement_receipt_signed', title: 'Signed acknowledgement receipt ready',
      body: 'The signed delivery acknowledgement is available on the order. The official invoice comes from GRIDGO.', at, read: false });
  }
  queueOrderInvalidate(store, order, ['orders', 'notifications']);
}
