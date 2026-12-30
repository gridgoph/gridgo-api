const refuse = (code, message) => { throw Object.assign(new Error(message), { status: 409, code }); };

/**
 * One QR receipt proves one payment: its file and reference are never reused on another order.
 * Express Pay and every regular payment route share this check. `orderIds` are the orders this
 * payment is for: one order, or every order of a basket paid by the same transfer.
 * The caller holds the domain write lock, so two submissions are compared one after the other.
 * The refusal never says whose order it was.
 */
export function assertPaymentProofUnused(store, { orderIds, reference, proof = null }) {
  const own = new Set(orderIds);
  if ((proof?.references || []).some(ref => ref.type === 'order' && !own.has(ref.id))) {
    refuse('payment_proof_already_used', 'That receipt was already used on another order.');
  }
  const wanted = reference.trim().toLowerCase();
  const same = value => typeof value === 'string' && value.trim().toLowerCase() === wanted;
  if ((store.orders || []).some(row => !own.has(row.id) && (Object.values(row.payments || {}).some(p => p?.method === 'qr_manual' && same(p.reference))
    || same(row.expressOrder?.lateReceipt?.reference)))) {
    refuse('payment_reference_already_used', 'That reference was already used on another order.');
  }
}
