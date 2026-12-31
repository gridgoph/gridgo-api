import { isProductCart } from './quote-listings.js';

// Agreed by quote, so paid online at any quantity. The server writes the
// selection on a product cart's line and locks it, so this needs no quote rows.
export const askProductCart = (cart, lines) => isProductCart(cart.id)
  && lines.some(line => line.structuredSpec?.productSelection?.mode === 'ask');

export function refuseDeliveryCash() {
  throw Object.assign(new Error('Cash on delivery is currently unavailable. Choose QR payment to continue.'),
    { status: 409, code: 'cash_disabled' });
}

// Derive the discount from the existing client price. Never rerun fee or
// voucher rules, which may have changed since the job was agreed.
export function payBreakdown({ printingMinor, gridgoFeeMinor, deliveryFeeMinor = 0, totalMinor,
  dueMinor, methods, cashReason = null, counterAt = 'pickup' }) {
  const values = [printingMinor, gridgoFeeMinor, deliveryFeeMinor, totalMinor, dueMinor];
  const discountMinor = values.every(Number.isSafeInteger)
    ? Number(BigInt(printingMinor) + BigInt(gridgoFeeMinor) + BigInt(deliveryFeeMinor) - BigInt(totalMinor)) : NaN;
  if (![...values, discountMinor].every(n => Number.isSafeInteger(n) && n >= 0) || dueMinor > totalMinor) {
    throw Object.assign(new Error('Invalid Pay amount.'), { status: 409, code: 'invalid_money' });
  }
  return { printingMinor, gridgoFeeMinor, deliveryFeeMinor, discountMinor, totalMinor, dueMinor,
    methods, cashReason: methods.includes('cash') ? null : cashReason, cashOnDelivery: 'soon',
    counterAt: methods.includes('cash') ? counterAt : null };
}
