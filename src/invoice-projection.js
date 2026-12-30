import { groupLevelFee } from './service-fee.js';
import { publicColourQuote } from './colour-projection.js';
import { splitVoucherMinor } from './voucher-money.js';
import { clientVoucher } from './voucher-projection.js';
import { clientPerk } from './member-perk-projection.js';
import { clientMoneyMinor } from './supplier-catalog.js';
import { shareMinor } from './express-price-discussion.js';

/** Add client display amounts using only the immutable receipt's fee snapshot. */
/**
 * An agreed or lowered Express price changes the invoice total but keeps the original line
 * snapshots. Payable line amounts follow the charged printing price, split in proportion; the
 * original amounts stay as listedUnitPriceMinor / listedAmountMinor.
 */
function adjustedLines(invoice) {
  const adjustment = invoice.priceAdjustment;
  const lines = invoice.lines || [];
  if (!adjustment || !['discussion', 'shop_lowered'].includes(adjustment.source) || !lines.length
    || !Number.isSafeInteger(adjustment.newPrintingMinor) || !Number.isSafeInteger(adjustment.oldPrintingMinor) || adjustment.oldPrintingMinor <= 0) return;
  const amounts = lines.map(line => line.amountMinor);
  if (!amounts.every(Number.isSafeInteger) || amounts.reduce((sum, amount) => sum + amount, 0) !== adjustment.oldPrintingMinor) return;
  const shares = shareMinor(adjustment.newPrintingMinor, amounts);
  const scale = value => Number((2n * BigInt(value) * BigInt(adjustment.newPrintingMinor) + BigInt(adjustment.oldPrintingMinor))
    / (2n * BigInt(adjustment.oldPrintingMinor)));
  invoice.lines = lines.map((line, index) => ({ ...line, listedUnitPriceMinor: line.unitPriceMinor, listedAmountMinor: line.amountMinor,
    unitPriceMinor: Number.isSafeInteger(line.unitPriceMinor) ? scale(line.unitPriceMinor) : line.unitPriceMinor, amountMinor: shares[index] }));
}

export function clientInvoice(snapshot, { exposeWorking = false, hideSupplierAmounts = snapshot.organizationDiscountRateBps > 0 || groupLevelFee(snapshot.serviceFeeSchedule) || snapshot.groups?.some(group => groupLevelFee(group.serviceFeeSchedule)) } = {}) {
  if (snapshot.previewProduct && !exposeWorking) hideSupplierAmounts = true;
  const invoice = structuredClone(snapshot);
  adjustedLines(invoice);
  const priceSection = (section) => {
    section.clientItemSubtotalMinor = section.itemSubtotalMinor + (section.grossServiceFeeMinor ?? section.serviceFeeMinor);
    if (!Number.isSafeInteger(section.clientItemSubtotalMinor)) throw new RangeError('Invoice amount exceeds safe integer range');
    const pricing = { settings: { serviceFeeRateBps: section.serviceFeeRateBps ?? invoice.serviceFeeRateBps,
      serviceFeeSchedule: section.serviceFeeSchedule } };
    const shares = groupLevelFee(section.serviceFeeSchedule)
      ? splitVoucherMinor(section.grossServiceFeeMinor ?? section.serviceFeeMinor, (section.lines || []).map(line => line.amountMinor)) : null;
    section.lines = (section.lines || []).map((source, index) => {
      const line = { ...source };
      if(invoice.groupOrderId) {delete line.artworkFileId;delete line.artworkLinks;delete line.artworkAttachments;delete line.artworkPreviewFileId;}
      // The Express rule is a minimum per order, never per unit: the unit stays the shop's price.
      line.clientUnitPriceMinor = section.serviceFeeSchedule?.version === 3 ? line.unitPriceMinor : clientMoneyMinor(pricing, line.unitPriceMinor);
      line.clientAmountMinor = shares ? line.amountMinor + shares[index] : clientMoneyMinor(pricing, line.amountMinor);
      if (source.colourPricing) line.colourPricing = publicColourQuote(source.colourPricing,exposeWorking ? "ops_admin" : "client",line.clientAmountMinor);
      if (hideSupplierAmounts || (!exposeWorking && source.colourPricing?.pricedByColour)) {
        delete line.unitPriceMinor;
        delete line.amountMinor;
        delete line.listedUnitPriceMinor;
        delete line.listedAmountMinor;
      }
      return line;
    });
    for (const group of section.groups || []) priceSection(group);
    if (section.groups?.length) section.lines = section.groups.flatMap(group => group.lines);
    if (!exposeWorking) {
      delete section.serviceFeeSchedule; delete section.serviceFeeWorking;
      for (const field of ['voucherSupplierMinor', 'gridgoSupplierTopupMinor', 'gridgoRiderTopupMinor']) delete section[field];
      if (section.voucher) section.voucher = clientVoucher(section.voucher);
      if (section.memberPerk) section.memberPerk = clientPerk(section.memberPerk);
    }
    if (hideSupplierAmounts) {
      delete section.itemSubtotalMinor;
      delete section.serviceFeeMinor;
      delete section.grossServiceFeeMinor;
      delete section.organizationDiscountRateBps;
      delete section.serviceFeeRateBps;
    }
  };
  priceSection(invoice);
  return invoice;
}
