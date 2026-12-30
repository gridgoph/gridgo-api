/**
 * Platform release switch, minimum scan fee, and role-safe order projection
 * for Scan and Copy (paper-original print orders, tracker item 66.0).
 *
 * Defaults off: absent on an older database means `{ enabled: false, minimumScanFeeMinor: 500 }`.
 * While off, client Scan and Copy routes return 404 and existing Express, regular
 * and Add products flows remain untouched.
 *
 * Kept import-free so operational settings can load it without a cycle.
 */

// The client has its own notice with the same event type. Only the
// supplier warning is detached from the held job in public projections.
export const copyCustodyWarning = Object.freeze({
  type: 'scan_copy_paper_unavailable',
  title: 'Pause this copy',
  body: 'Stop printing and keep the original safe. Contact Operations.',
});
export const isCopyCustodyNotice = notice =>
  notice.type === copyCustodyWarning.type && notice.appRole === 'supplier';

export const DEFAULT_MINIMUM_SCAN_FEE_MINOR = 500;
export const MAX_SCAN_FEE_MINOR = 100_000_000;

export const scanCopySettings = (settings) => ({
  enabled: false,
  minimumScanFeeMinor: DEFAULT_MINIMUM_SCAN_FEE_MINOR,
  ...(settings?.scanAndCopy && typeof settings.scanAndCopy === 'object' && !Array.isArray(settings.scanAndCopy)
    ? settings.scanAndCopy
    : {}),
});

export const scanCopyEnabled = (settings) => scanCopySettings(settings).enabled === true;

export const minimumScanFeeMinorOf = (settings) => scanCopySettings(settings).minimumScanFeeMinor;

/** True when a counter size/sheet correction is awaiting client approval or top-up payment. */
export const scanCopyPendingCorrection = (order) => {
  const status = order?.scanCopy?.pendingCorrection?.status;
  return status === 'pending_client' || status === 'awaiting_payment';
};

/** True when this refund request is the mandatory 3-day no-drop-off auto-cancel full refund. */
export const isScanCopyNoDropOffRefund = (order, request) =>
  Boolean(order?.orderType === 'scan_copy' && request && order.scanCopy?.noDropOff?.refundRequestId === request.id);

export function validateScanCopySettings(settings) {
  const value = settings?.scanAndCopy;
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['enabled', 'minimumScanFeeMinor'].includes(key))) {
    throw Object.assign(new Error('invalid_scan_copy_settings'), { status: 400, code: 'invalid_scan_copy_settings' });
  }
  if (Object.hasOwn(value, 'enabled') && typeof value.enabled !== 'boolean') {
    throw Object.assign(new Error('invalid_scan_copy_settings'), { status: 400, code: 'invalid_scan_copy_settings' });
  }
  if (Object.hasOwn(value, 'minimumScanFeeMinor')
    && (!Number.isSafeInteger(value.minimumScanFeeMinor) || value.minimumScanFeeMinor < 0 || value.minimumScanFeeMinor > MAX_SCAN_FEE_MINOR)) {
    throw Object.assign(new Error('invalid_scan_copy_settings'), { status: 400, code: 'invalid_scan_copy_settings' });
  }
}

export function scanCopyStepsFor(order) {
  const sc = order?.scanCopy;
  if (!sc) return [];
  const paid = order.payments?.initial?.status === 'confirmed';
  const droppedOff = Boolean(sc.originalReceivedAt);
  const ready = Boolean(sc.readyAt) || ['ready_for_dispatch', 'rider_assigned', 'picked_up', 'out_for_delivery', 'awaiting_collection', 'delivered', 'issue_window_open', 'completed', 'payout_released'].includes(order.state);
  const returned = Boolean(sc.originalReturnedAt);
  const cancelled = order.state === 'cancelled';

  const statusOf = (done, active) => (done ? 'done' : cancelled ? 'cancelled' : active && sc.status !== 'ops_review' ? 'current' : 'pending');
  return [
    { key: 'paid', label: 'Paid', status: statusOf(paid, !paid) },
    { key: 'drop_off', label: 'Drop off your original', status: statusOf(droppedOff, paid && !droppedOff) },
    { key: 'scanning_and_printing', label: 'Scanning and printing', status: statusOf(ready, droppedOff && !ready) },
    { key: 'ready', label: order.fulfillmentMode === 'delivery' ? 'Ready for delivery' : 'Ready for pickup', status: statusOf(returned, ready && !returned) },
    { key: 'original_returned', label: 'Original returned to you', status: statusOf(returned, false) },
  ];
}

function projectCorrection(correction, role) {
  if (!correction) return null;
  const ops = role === 'ops_admin' || role === 'super_admin';
  const base = {
    id: correction.id,
    status: correction.status,
    version: correction.version,
    reason: correction.reason,
    fromSize: correction.fromSize,
    fromSizeLabel: correction.fromSizeLabel,
    fromSheets: correction.fromSheets,
    toSize: correction.toSize,
    toSizeLabel: correction.toSizeLabel,
    toSheets: correction.toSheets,
    oldTotalMinor: correction.oldTotalMinor,
    newTotalMinor: correction.newTotalMinor,
    differenceMinor: correction.differenceMinor,
    direction: correction.direction,
    changeRequestId: correction.changeRequestId ?? null,
    refundRequestId: correction.refundRequestId ?? null,
    refundStatus: correction.refundStatus ?? null,
    proposedAt: correction.proposedAt,
    answeredAt: correction.answeredAt ?? null,
    appliedAt: correction.appliedAt ?? null,
  };
  if (ops || role === 'supplier') {
    base.fromScanFeePerSheetMinor = correction.fromScanFeePerSheetMinor;
    base.toScanFeePerSheetMinor = correction.toScanFeePerSheetMinor;
    base.fromSupplierSubtotalMinor = correction.fromSupplierSubtotalMinor;
    base.toSupplierSubtotalMinor = correction.toSupplierSubtotalMinor;
  }
  if (ops) {
    base.fromServiceFeeMinor = correction.fromServiceFeeMinor;
    base.toServiceFeeMinor = correction.toServiceFeeMinor;
    base.proposedBy = correction.proposedBy ?? null;
    base.answeredBy = correction.answeredBy ?? null;
  }
  return base;
}

/**
 * Role-aware projection of `order.scanCopy` for `publicOrderFor`.
 * - Owning client: receives 4-digit dropOffCode once paid, shop contact/hours/directions,
 *   fee-inclusive client totals (never shop payout or fee breakdown), steps, correction,
 *   and return status.
 * - Assigned supplier: receives PAPER ORIGINAL ticket label, spec, shop pricing breakdown,
 *   received/return/scan-deletion flags, NEVER the unverified dropOffCode.
 * - Assigned delivery rider: receives PAPER ORIGINAL + same-package return reminder only.
 * - Operations / Super Admin: full record including dropOffCode and pricing breakdown.
 */
export function publicScanCopyFor(order, user, store = null) {
  const sc = order?.scanCopy;
  if (!sc) return undefined;
  const role = user?.role;
  const ops = role === 'ops_admin' || role === 'super_admin';
  const owningClient = role === 'client' && user?.id === order.clientId;
  const assignedSupplier = role === 'supplier' && user?.id === order.supplierId;
  const assignedRider = role === 'rider' && user?.id === order.riderId && order.fulfillmentMode === 'delivery';

  if (!ops && !owningClient && !assignedSupplier && !assignedRider) return undefined;

  if (assignedRider) {
    return {
      isPaperOriginal: true,
      ticketLabel: 'PAPER ORIGINAL',
      originalSize: sc.originalSize,
      originalSizeLabel: sc.originalSizeLabel,
      sheets: sc.sheets,
      returnInSamePackage: true,
      originalReturned: Boolean(sc.originalReturnedAt),
      originalReturnedAt: sc.originalReturnedAt ?? null,
      originalReturnMethod: sc.originalReturnMethod ?? null,
    };
  }

  const profile = store?.supplierProfiles?.find((row) => row.userId === order.supplierId) || null;
  const shop = {
    supplierId: order.supplierId,
    name: sc.shopName || profile?.shopName || 'Print shop',
    address: sc.shopAddress || profile?.shop?.label || order.pickup?.label || '',
    location: order.pickup ? { lat: order.pickup.lat, lng: order.pickup.lng, label: order.pickup.label || sc.shopAddress || '' } : null,
    hoursLabel: sc.shopHoursLabel ?? null,
    openUntil: sc.shopOpenUntil ?? null,
  };

  const pricing = {
    sheets: sc.sheets,
    copies: sc.copies,
    totalPrints: sc.totalPrints,
    clientTotalMinor: sc.effectiveTotalMinor ?? order.totalMinor,
    deliveryFeeMinor: order.deliveryFeeMinor ?? 0,
  };
  if (ops || assignedSupplier) {
    pricing.scanFeePerSheetMinor = sc.scanFeePerSheetMinor;
    pricing.scanTotalMinor = sc.scanTotalMinor;
    pricing.printUnitPriceMinor = sc.printUnitPriceMinor;
    pricing.printTotalMinor = sc.printTotalMinor;
    pricing.supplierSubtotalMinor = sc.effectiveSupplierSubtotalMinor ?? sc.supplierSubtotalMinor;
  }
  if (ops) {
    pricing.gridgoFeeMinor = sc.effectiveServiceFeeMinor ?? order.serviceFeeMinor ?? 0;
  }

  const result = {
    isPaperOriginal: true,
    badge: 'DROP-OFF',
    ticketLabel: 'PAPER ORIGINAL',
    status: sc.status,
    originalSize: sc.originalSize,
    originalSizeLabel: sc.originalSizeLabel,
    customWidthMm: sc.customWidthMm ?? null,
    sheets: sc.sheets,
    copies: sc.copies,
    totalPrints: sc.totalPrints,
    printPaper: sc.printPaper,
    ...(sc.paperPreview ? { trueScale: sc.trueScale, ...(sc.layout ? { layout: sc.layout } : {}) } : {}),
    colour: sc.colour,
    sides: sc.sides,
    planType: sc.planType ?? null,
    timingMode: sc.timingMode || 'asap',
    scheduledDate: sc.scheduledDate ?? null,
    walletProvider: sc.walletProvider ?? null,
    paidAt: sc.paidAt ?? null,
    dropOffDeadlineAt: sc.dropOffDeadlineAt ?? null,
    originalVerifiedAt: sc.originalVerifiedAt ?? null,
    originalReceivedAt: sc.originalReceivedAt ?? null,
    readyAt: sc.readyAt ?? null,
    readyBy: sc.readyBy ?? order.promiseBy ?? null,
    originalReturned: Boolean(sc.originalReturnedAt),
    originalReturnedAt: sc.originalReturnedAt ?? null,
    originalReturnMethod: sc.originalReturnMethod ?? null,
    returnInSamePackage: order.fulfillmentMode === 'delivery',
    scanDeletedAt: sc.scanDeletedAt ?? null,
    shopConfirmedScanDeletedAt: sc.shopConfirmedScanDeletedAt ?? null,
    pricing,
    pendingCorrection: projectCorrection(sc.pendingCorrection, role),
    corrections: (sc.corrections || []).map((row) => projectCorrection(row, role)),
    steps: scanCopyStepsFor(order),
  };

  if (ops || owningClient) {
    result.shop = shop;
    result.dropOffCode = sc.dropOffCode ?? null;
    result.noDropOff = sc.noDropOff ? {
      deadlineAt: sc.noDropOff.deadlineAt ?? sc.dropOffDeadlineAt ?? null,
      reminder1SentAt: sc.noDropOff.reminder1SentAt ?? null,
      reminder2SentAt: sc.noDropOff.reminder2SentAt ?? null,
      autoCancelledAt: sc.noDropOff.autoCancelledAt ?? null,
      refundRequestId: sc.noDropOff.refundRequestId ?? null,
    } : null;
    result.unclaimed = sc.unclaimed ? {
      readyAt: sc.unclaimed.readyAt ?? null,
      keepUntilAt: sc.unclaimed.keepUntilAt ?? null,
      reminder7SentAt: sc.unclaimed.reminder7SentAt ?? null,
      reminder21SentAt: sc.unclaimed.reminder21SentAt ?? null,
      retentionEndedNotifiedAt: sc.unclaimed.retentionEndedNotifiedAt ?? null,
    } : null;
  }

  if (ops || assignedSupplier) {
    result.dropOffCodeVerified = Boolean(sc.originalReceivedAt || sc.originalVerifiedAt);
    result.originalReceivedBy = sc.originalReceivedBy ?? null;
    result.originalReturnedBy = sc.originalReturnedBy ?? null;
    result.supplierServiceId = sc.supplierServiceId ?? null;
    result.catalogItemId = sc.catalogItemId ?? null;
  }

  return result;
}

/** Check Admin per-service Scan & Copy switch on `add_products_services`. */
export function adminAllowsSubcategory(store, subcategoryCode) {
  const rows = (store.addProductsServices || []).filter((service) => service.active !== false && service.subcategoryCode === subcategoryCode);
  if (!rows.length) {
    // If no Add products services are seeded for this subcategory (e.g., minimal fixture),
    // require at least no explicitly disabled row; if services exist at all, require explicit enable.
    const allServices = (store.addProductsServices || []).filter((service) => service.active !== false);
    return allServices.length === 0;
  }
  return rows.some((service) => service.scanAndCopyEnabled === true);
}
