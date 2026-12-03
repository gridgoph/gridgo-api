export const EXPRESS_REPLACEMENT_LIMIT = 2;
export const EXPRESS_REPLACEMENT_WINDOW_MS = 60_000;
export const EXPRESS_ARTWORK_REDIRECT_TTL_SECONDS = 10;
export const EXPRESS_ARTWORK_DIRECT_URL_DRAIN_MS = 900_000;
export const EXPRESS_SHOP_ARTWORK_ROUTE = /^\/orders\/([^/]+)\/express\/artwork\/([^/]+)\/(download|preview)$/;
export const expressReplacementDefaults = Object.freeze({
  expressFileReplacementEnabled: false,
  expressFileReplacementScopedReadsEnabled: false,
  expressFileReplacementAcknowledgementRequired: false,
});

export const replacementHistory = order => order.expressOrder?.fileReplacements ?? [];
export const pendingReplacement = order => replacementHistory(order).find(row => row.shopAnswer === 'pending');
export const replacementCount = order => (order.expressOrder?.previousReplacementCount ?? 0) + replacementHistory(order).length;

const LOCKED = new Set(['production', 'supplier_self_qc', 'ready_for_dispatch', 'rider_assigned',
  'picked_up', 'out_for_delivery', 'awaiting_collection', 'delivered', 'issue_window_open', 'completed', 'payout_released']);

export function replacementLocked(order) {
  return LOCKED.has(order.state) || (order.timeline || []).some(event => LOCKED.has(event.state));
}

export function expressScopedArtworkActive(settings, order) {
  return order.orderType === 'express' && (settings.expressFileReplacementScopedReadsEnabled === true
    || settings.expressFileReplacementEnabled === true || replacementCount(order) > 0);
}

export function expressScopedArtworkReads(order) {
  if (!order?.expressOrder || order.groupOrder || order.basketId || order.removedAt || order.state === 'cancelled'
    || replacementLocked(order)) return [];
  const prints = expressProductionPrints(order, { includePending: true });
  const fileIds = [...new Set(prints.map(print => print.fileId).filter(Boolean))];
  return fileIds.map(fileId => {
    const path = `/orders/${encodeURIComponent(order.id)}/express/artwork/${encodeURIComponent(fileId)}`;
    return { fileId, downloadPath: `${path}/download`, previewPath: `${path}/preview` };
  });
}

export const replacementError = Object.freeze({
  declined: 'express_file_replacement_declined_keep_original',
  timed_out: 'express_file_replacement_expired_keep_original',
});

export function replacementSummary(row) {
  return {
    id: row.id, lineItemId: row.lineItemId, at: row.at, product: row.product,
    oldUnitCount: row.oldUnitCount, newUnitCount: row.newUnitCount, differencePaidMinor: 0,
    shopAnswer: row.shopAnswer, answeredAt: row.answeredAt ?? null, answerBy: row.answerBy ?? null,
    ...(replacementError[row.shopAnswer] ? { error: replacementError[row.shopAnswer] } : {}),
  };
}

function visibleReplacements(order, includePending) {
  return replacementHistory(order).filter(row => row.shopAnswer === 'accepted' || (includePending && row.shopAnswer === 'pending'))
    .reduce((latest, row) => latest.set(row.lineItemId, row), new Map());
}

export function expressProductionLines(order, lines, { includePending = false } = {}) {
  const replacements = visibleReplacements(order, includePending);
  if (!replacements.size) return lines;
  return lines.map(line => {
    const row = replacements.get(line.id);
    if (!row) return line;
    const { print, production } = row;
    return { ...line, ...production, artworkFileId: print.fileId, documentPages: print.pages,
      artworkAttachments: [{ kind: 'file', fileId: print.fileId }], artworkLinks: [],
      expressOriginalFileId: print.sourceFileId ?? null };
  });
}

export function expressProductionPrints(order, { includePending = false } = {}) {
  const prints = [...(order.expressOrder?.printSettings ?? [])];
  for (const row of visibleReplacements(order, includePending).values()) prints[row.index] = row.print;
  return prints;
}

export function replacementArtworkAllowed(order, fileId) {
  const history = replacementHistory(order);
  if (!history.length) return null;
  const candidates = new Set(history.flatMap(row => row.print ? [row.print.fileId, row.print.sourceFileId] : []));
  const effective = expressProductionPrints(order, { includePending: true });
  if (effective.some(print => print.fileId === fileId)) return true;
  if (candidates.has(fileId) || (order.expressOrder.printSettings || [])
    .some(print => print.fileId === fileId || print.sourceFileId === fileId)) return false;
  return null;
}
