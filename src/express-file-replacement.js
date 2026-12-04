import { artworkGuidanceSnapshot } from './artwork-guidance.js';
import { catalogGroupsForItem } from './supplier-catalog.js';
import { createHash } from 'node:crypto';
import { appendAudit } from './audit.js';
import { draftBody, resendExpressReplacement } from './express-accept-first.js';
import { extraPrice } from './express-chat-extras.js';
import { isAcceptFirst } from './express-checkout-rules.js';
import { createExpressSnapshot, expressFail as fail, expressLinePrice, publicExpress } from './express-orders.js';
import { expressProductForOrder, expressProductSettings } from './express.js';
import { EXPRESS_REPLACEMENT_LIMIT, EXPRESS_REPLACEMENT_WINDOW_MS, expressProductionPrints, pendingReplacement,
  replacementCount, replacementError, replacementHistory, replacementLocked, replacementSummary } from './express-replacement-policy.js';
import { privilegedAdminMemberships, queueOrderInvalidate } from './notifications.js';
import { createExpressDraft, withClientCatalog } from './order-match-routes.js';
import { assertCheckoutPrintLayout, printLayoutCheck } from './print-layout.js';
import { assertRefundWorkAllowed } from './refund-policy.js';
import { supplierCanWork } from './supplier-verification.js';

const staff = user => ['ops_admin', 'super_admin'].includes(user?.role);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const keepOriginal = "Can't replace this file yet. Keep the original file.";
const countUnits = print => (print.pages?.printed ?? 0) * print.copies;

function event(store, order, row, ctx, action, auditOrderId = order.id) {
  const { at, id, actor } = ctx;
  const summary = replacementSummary(row);
  appendAudit(store, { actor, action: `express.file_replacement_${action}`, entityType: 'order',
    entityId: auditOrderId, orderId: auditOrderId, detail: { ...summary,
      ...(row.successorOrderId ? { successorOrderId: row.successorOrderId } : {}) } }, { at, id });
  const title = action === 'sent' ? 'File replaced' : action === 'accepted' ? 'Replacement file accepted' : 'Keep the original file';
  const body = action === 'sent' ? "Don't print the old file. Open the order to review the new file."
    : action === 'accepted' ? 'The shop accepted the new file.' : keepOriginal;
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
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'notifications']);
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
  event(store, order, row, ctx, shopAnswer);
}

export function sweepExpressReplacement(store, order, ctx) {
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

function respond(store, order, body, ctx) {
  const row = replacementHistory(order).find(row => row.id === body.id);
  if (!row || !['accept', 'decline'].includes(body.decision) || row.successorOrderId) fail(409, 'express_file_replacement_not_pending');
  if (row.shopAnswer === 'pending') {
    if (sweepExpressReplacement(store, order, ctx)) return response(order, ctx.actor, { error: replacementError.timed_out });
    if (replacementLocked(order)) fail(409, 'express_file_replacement_locked');
    complete(store, order, row, body.decision === 'accept' ? 'accepted' : 'declined', ctx);
    return response(order, ctx.actor, { error: replacementError[row.shopAnswer] });
  }
  if (row.shopAnswer === 'accepted' && body.decision !== 'accept') fail(409, 'express_file_replacement_not_pending');
  return response(order, ctx.actor, { error: replacementError[row.shopAnswer], mutated: false });
}

function create(store, order, body, req, ctx, { preview = false } = {}) {
  if (!isObject(body.file) || typeof body.lineItemId !== 'string' || Object.keys(body).some(key => !['lineItemId', 'file', 'approval'].includes(key))) {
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
      { previous: successor ? order : null, error: replacementError[replay.shopAnswer], mutated: false });
  }
  if (store.settings.expressFileReplacementEnabled !== true) fail(404, 'express_file_replacement_disabled');
  if (replacementLocked(order)) fail(409, 'express_file_replacement_locked');
  if (replacementCount(order) >= EXPRESS_REPLACEMENT_LIMIT) fail(409, 'express_file_replacement_limit');
  if (pendingReplacement(order)) fail(409, 'express_file_replacement_pending');
  if (order.groupOrder || order.basketId || e.reroute?.status === 'moved') fail(409, 'express_file_replacement_not_available');
  const unpaid = isAcceptFirst(order) && order.state === 'supplier_assigned'
    && ['pending', 'discussing'].includes(order.shopAcceptance?.status) && order.payments?.initial?.status === 'not_submitted';
  const paid = order.state === 'payment_authorized' && order.shopAcceptance?.status === 'accepted'
    && order.payments?.initial?.status === 'confirmed' && order.payments?.final_online?.status === 'not_required';
  if (body.approval !== undefined && !unpaid) fail(400, 'invalid_express_file_replacement');
  if (!unpaid && !paid) fail(409, 'express_file_replacement_not_available', keepOriginal);
  assertRefundWorkAllowed(store, order);
  const lines = store.orderLineItems.filter(line => line.orderId === order.id)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const index = lines.findIndex(line => line.id === body.lineItemId);
  const prints = expressProductionPrints(order);
  const oldPrint = prints[index];
  if (!oldPrint) fail(404, 'express_file_replacement_line_not_found');
  if (prints.some(print => [print.fileId, print.sourceFileId].includes(body.file.fileId))) fail(409, 'express_file_replacement_new_file_required');
  const file = { ...body.file, note: oldPrint.note || '' };
  delete file.catalogItemId;
  const row = { id: ctx.id('exreplace'), keyHash, fingerprint, index, lineItemId: body.lineItemId, at: ctx.at,
    oldUnitCount: countUnits(oldPrint), shopAnswer: 'pending' };
  if (unpaid && !preview) {
    let next;
    try {
      next = resendExpressReplacement(store, order, { index, file, approval: body.approval }, ctx);
    } catch (error) {
      if (['express_listing_unavailable', 'express_listing_configuration_required', 'document_capability_unavailable'].includes(error.code)) {
        fail(409, 'express_file_replacement_no_shop_price', keepOriginal);
      }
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
  if (unpaid && e.askPrice) return { status: 200, body: { preview: { orderId: order.id, lineItemId: row.lineItemId,
    oldUnitCount: row.oldUnitCount, mode: 'resend', quoteStatus: 'awaiting_shop' } } };
  const proposed = filePrint(store, ctx.actor, order, file, ctx);
  const repricedLines = new Map(replacementHistory(order).filter(row => row.shopAnswer === 'accepted')
    .map(row => [row.lineItemId, row.printingMinor]));
  repricedLines.set(row.lineItemId, proposed.printingMinor);
  const originalInputs = draftBody(order).files;
  const printingMinor = lines.reduce((sum, line, position) => {
    const acceptedPrice = repricedLines.get(line.id);
    if (acceptedPrice != null) return sum + BigInt(acceptedPrice);
    if (line.lineSubtotalMinor > 0 || !e.askPrice) return sum + BigInt(line.lineSubtotalMinor);
    return sum + BigInt(filePrint(store, ctx.actor, order, originalInputs[position], ctx).printingMinor);
  }, 0n);
  if (printingMinor > BigInt(Number.MAX_SAFE_INTEGER)) fail(400, 'invalid_money');
  const money = extraPrice(order, e.shopExtras?.items ?? [], Number(printingMinor));
  const increaseMinor = paid ? Math.max(0, money.totalMinor - order.totalMinor) : 0;
  if (preview) return { status: 200, body: { preview: {
    orderId: order.id, lineItemId: row.lineItemId, mode: unpaid ? 'resend' : 'paid_reaccept', quoteStatus: 'priced',
    product: proposed.product, oldUnitCount: row.oldUnitCount, newUnitCount: proposed.product.unitCount,
    ...(paid ? { paidTotalMinor: order.totalMinor, quotedTotalMinor: money.totalMinor, differenceMinor: increaseMinor } : {}),
    canSend: increaseMinor === 0,
    ...(increaseMinor ? { error: 'express_file_replacement_payment_unavailable' } : {}),
  } } };
  if (increaseMinor) fail(409, 'express_file_replacement_payment_unavailable', keepOriginal);
  Object.assign(row, proposed, { newUnitCount: proposed.product.unitCount,
    answerBy: new Date(Date.parse(ctx.at) + EXPRESS_REPLACEMENT_WINDOW_MS).toISOString() });
  for (const fileId of [row.print.fileId, row.print.sourceFileId].filter(Boolean)) {
    const linked = store.files.find(file => file.fileId === fileId);
    (linked.references ||= []).push({ type: 'order', id: order.id, field: `express_replacement:${row.id}` });
  }
  (e.fileReplacements ||= []).push(row);
  e.fileReplacementAnswerBy = row.answerBy;
  event(store, order, row, ctx, 'sent');
  return response(order, ctx.actor);
}

export async function routeExpressFileReplacement({ req, url, store, user, readBody, now, id }) {
  if (req.method === 'GET' && url.pathname === '/ops/express/file-replacements') {
    if (!staff(user) || !store.userRoleMemberships.some(row => row.userId === user.id && row.role === user.role)) fail(403, 'forbidden');
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) fail(400, 'invalid_express_replacement_page');
    const orders = new Map(store.orders.filter(order => !order.removedAt).map(order => [order.id, order]));
    const logs = [...orders.values()].flatMap(order => replacementHistory(order).map(row => {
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
  const match = /^\/orders\/([^/]+)\/express\/file-replacement(?:\/(respond|preview))?$/.exec(url.pathname);
  if (!match || req.method !== 'POST') return null;
  const order = store.orders.find(row => row.id === match[1] && row.orderType === 'express' && row.expressOrder && !row.removedAt);
  if (!order) fail(404, 'order_not_found');
  const responding = match[2] === 'respond';
  const authorized = responding ? user?.role === 'supplier' && user.id === order.supplierId
    : user?.role === 'client' && user.id === order.clientId;
  if (!authorized) fail(403, 'forbidden');
  if (responding && !supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
  const body = await readBody(req);
  if (!isObject(body)) fail(400, 'invalid_express_file_replacement');
  const ctx = { at: now(), id, actor: user };
  return responding ? respond(store, order, body, ctx) : create(store, order, body, req, ctx, { preview: match[2] === 'preview' });
}
