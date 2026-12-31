// Big order requests for a shop's own approved product (docs/BIG_ORDERS_API.md).
// The product, its version, options and shop come from the approved row on
// every step. Nothing here maps it to a category service or another listing.
import { approvalSnapshotSha256 as hash } from './approval-proof.js';
import { assertArtworkAttachmentLimit, writeArtworkAttachments } from './artwork-attachments.js';
import { validateArtworkLinks } from './artwork-links.js';
import { productDecision } from './big-orders.js';
import { publicAcceptedFormats } from './file-formats.js';
import { fail, ownedArtwork, positive } from './order-flow-catalog.js';
import { configuredProduct, withUnitRate } from './preview-product-pricing.js';
import { agreedProductCart, productFacts } from './quote-requests.js';
import { specialInstructions } from './special-instructions.js';

const record = v => v && typeof v === 'object' && !Array.isArray(v);
const choiceKeys = ['productId', 'expectedVersion', 'quantity', 'optionIds', 'cellId', 'widthMilli', 'heightMilli', 'lengthMilli', 'rush'];
const bodyKeys = ['target', 'product', 'fileIds', 'artworkLinks', 'need', 'date', 'specialInstructions'];

/**
 * The client's choice in one stable form. An unknown field is refused, never
 * dropped: a price, limit or category spec sent here would not be used.
 */
export function productRequestInput(body) {
  if (Object.keys(body).some(key => !bodyKeys.includes(key))) fail('invalid_request', 400);
  const raw = body.product;
  if (!record(raw) || Object.keys(raw).some(key => !choiceKeys.includes(key)) || typeof raw.productId !== 'string' || !raw.productId.trim()
      || raw.productId.length > 120 || !positive(raw.expectedVersion) || !positive(raw.quantity)
      || !Array.isArray(raw.optionIds) || raw.optionIds.some(value => typeof value !== 'string')
      || (raw.rush != null && typeof raw.rush !== 'boolean')) fail('invalid_product', 400);
  const { fileIds } = body;
  if (!Array.isArray(fileIds) || !fileIds.length || fileIds.some(value => typeof value !== 'string')
      || new Set(fileIds).size !== fileIds.length) fail('invalid_order_job', 400);
  const product = { productId: raw.productId, expectedVersion: raw.expectedVersion, quantity: raw.quantity, optionIds: [...raw.optionIds].sort() };
  for (const key of ['cellId', 'widthMilli', 'heightMilli', 'lengthMilli']) if (raw[key] != null) product[key] = raw[key];
  if (raw.rush) product.rush = true;
  return { product, fileIds: [...fileIds], artworkLinks: body.artworkLinks ?? [] };
}

/**
 * The same product version, choices, count, artwork and instructions. Anything
 * else is a different job. The caller compares the need, as for a category job.
 */
export const sameProductRequest = (a, b) => {
  const key = ({ product, fileIds, artworkLinks, specialInstructions: notes = '' }) =>
    hash([product, [...fileIds].sort(), artworkLinks.map(link => link.url).sort(), notes]);
  return Boolean(a.product) && key(a) === key(b);
};

/** Recheck the choice against the approved product. `row` is null once a client can no longer order it. */
export function prepareProductJob(store, client, input, row, at, policy) {
  if (!row || row.version !== input.product.expectedVersion || row.supplierId === client.id) fail('product_stale');
  const form = row.approved;
  const configured = configuredProduct(form, input.product);
  // An Ask product has no approved price to agree on. Its brief has its own path.
  if (configured.priceMinor == null) fail('product_price_required');
  const { selection } = configured;
  const formats = publicAcceptedFormats(store).filter(format => form.formatCodes.includes(format.code));
  const links = validateArtworkLinks(input.artworkLinks, formats);
  assertArtworkAttachmentLimit([...input.fileIds, ...links]);
  const files = input.fileIds.map(fileId => {
    const { file, formatCode } = ownedArtwork(store, client, fileId, formats);
    const { originalFilename, detectedContentType, size, state } = file;
    return { formatCode, file: { fileId, originalFilename, detectedContentType, size, state, detected: { pageCount: file.detected?.pageCount } } };
  });
  const units = selection.mode === 'pack' ? selection.quantity * selection.packQty : selection.quantity;
  const facts = productFacts(row, configured);
  const print = { serviceId: 'product_' + row.id, name: form.name, symbol: null, description: form.description, status: 'open', express: null,
    readyLine: '', rates: [], formats, controls: [], quantityStep: selection.packQty ?? 1, quantityUnit: 'pcs', perPage: false };
  const notes = specialInstructions(input.specialInstructions);
  return {
    print, categoryCode: form.categoryCode, units, client, at, facts,
    limit: policy ? productDecision(policy, form.subcategoryCode, selection, at) : null,
    listings: [{ item: { supplierId: row.supplierId }, profile: store.supplierProfiles.find(p => p.userId === row.supplierId), options: new Map(), acceptedCodes: form.formatCodes }],
    job: { service: print, files, links, specs: {}, quantity: units, productSelection: facts.selection, ...(notes ? { specialInstructions: notes } : {}) },
    product: {
      id: row.id, version: row.version,
      // Priced on scratch tables. Checkout keeps the listing and its request.
      draft(view, requestFulfillment, unitMinor, id) {
        if (unitMinor != null && !positive(unitMinor)) fail('invalid_shop_price', 400);
        const scratch = { ...view, carts: [], cartLines: [], quoteRequests: [], catalogItems: [...view.catalogItems],
          catalogItemFileFormats: [...view.catalogItemFileFormats] };
        const agreed = agreedProductCart(scratch, client, { row, requestFulfillment, fileIds: input.fileIds, notes, clientAmount: null,
          configured: unitMinor == null ? configured : configuredProduct(withUnitRate(form, unitMinor), input.product) }, { id, at });
        writeArtworkAttachments(agreed.line, { artworkAttachments: [
          ...input.fileIds.map(fileId => ({ kind: 'file', fileId })), ...links.map(link => ({ ...link, kind: 'link' })),
        ] }, formats);
        return { store: scratch, agreed };
      },
    },
  };
}
