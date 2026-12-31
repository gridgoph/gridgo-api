import { maskChatContacts } from './chat-contact-masking.js';

const PRODUCT_SELECTION_MODES = new Set(['each', 'table', 'pack', 'area', 'length', 'unit', 'job', 'ask']);
const VULGAR_FRACTION_RE = /[¼½¾⅐-⅞↉]/g;
const HAS_VULGAR_FRACTION = /[¼½¾⅐-⅞↉]/;
const PUA_START = 0xE000;
const PUA_END = 0xF8FF;
const MASK_TOKEN = '[contact hidden]';
const countMasks = (text) => text.split(MASK_TOKEN).length - 1;

export function publicProductSelection(selection) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return null;
  if (typeof selection.name !== 'string' || !selection.name.trim()
    || !PRODUCT_SELECTION_MODES.has(selection.mode)
    || !Number.isSafeInteger(selection.quantity) || selection.quantity < 1
    || !Array.isArray(selection.choices)) return null;
  if (typeof selection.productId !== 'string' || !selection.productId.startsWith('prod_')
    || !Number.isSafeInteger(selection.version) || selection.version < 1) return null;
  const choices = selection.choices
    .filter((choice) => choice && typeof choice === 'object' && !Array.isArray(choice)
      && typeof choice.group === 'string' && choice.group.trim()
      && typeof choice.name === 'string' && choice.name.trim())
    .map((choice) => ({
      ...(typeof choice.id === 'string' && choice.id.trim() ? { id: choice.id.trim() } : {}),
      group: choice.group.trim(),
      name: choice.name.trim(),
    }));
  return {
    productId: selection.productId.trim(),
    version: selection.version,
    name: selection.name.trim(),
    ...(typeof selection.description === 'string' ? { description: selection.description } : {}),
    mode: selection.mode,
    quantity: selection.quantity,
    choices,
    ...(selection.rush === true ? { rush: true } : {}),
    ...(typeof selection.cellId === 'string' && selection.cellId.trim() ? { cellId: selection.cellId.trim() } : {}),
    ...(typeof selection.size === 'string' && selection.size.trim() ? { size: selection.size.trim() } : {}),
    ...(typeof selection.material === 'string' && selection.material.trim() ? { material: selection.material.trim() } : {}),
    ...(Number.isSafeInteger(selection.widthMilli) && selection.widthMilli >= 1 ? { widthMilli: selection.widthMilli } : {}),
    ...(Number.isSafeInteger(selection.heightMilli) && selection.heightMilli >= 1 ? { heightMilli: selection.heightMilli } : {}),
    ...(Number.isSafeInteger(selection.lengthMilli) && selection.lengthMilli >= 1 ? { lengthMilli: selection.lengthMilli } : {}),
    ...(Number.isSafeInteger(selection.packQty) && selection.packQty >= 2 ? { packQty: selection.packQty } : {}),
    ...(typeof selection.unit === 'string' && selection.unit.trim() ? { unit: selection.unit.trim() } : {}),
  };
}

/** The validated selection of a confirmed preview product line; null for every other line. */
export function lineProductSelection(line) {
  const spec = line?.structuredSpecSnapshot;
  if (line?.pricingUnitSnapshot !== 'whole_job'
    || typeof spec?.quoteRequestId !== 'string' || !spec.quoteRequestId.startsWith('qreq_')) return null;
  return publicProductSelection(spec.productSelection);
}

/**
 * A receipt's item name and pack count do not say how many pieces a pack holds.
 * Add the size from the frozen selection of a confirmed preview pack line, only
 * when its count is the quantity printed beside it. Otherwise keep the name.
 */
export function receiptItemDescription(line, name, quantity) {
  if (typeof name !== 'string' || !name.trim()) return name;
  const selection = lineProductSelection(line);
  return selection?.mode === 'pack' && selection.quantity === quantity
    && Number.isSafeInteger(selection.packQty) && Number.isSafeInteger(quantity * selection.packQty)
    ? `${name} (pack of ${selection.packQty})` : name;
}

export function maskPreviewText(value, maskContacts) {
  if (!maskContacts || typeof value !== 'string' || !value) return value;
  if (!HAS_VULGAR_FRACTION.test(value)) {
    const masked = maskChatContacts(value);
    return masked.contactAttempt ? masked.text : value;
  }
  // Allocate distinct PUA slots not present in value (preserving existing PUA
  // characters such as Word bullets U+F0B7) so NFKC cannot expand vulgar
  // fractions into digits that alter adjacent contact boundaries.
  const used = new Set(value);
  const slotToFraction = new Map();
  let nextCode = PUA_START;
  const allocateSlot = () => {
    while (nextCode <= PUA_END && used.has(String.fromCharCode(nextCode))) nextCode++;
    if (nextCode > PUA_END) return null;
    const slot = String.fromCharCode(nextCode++);
    used.add(slot);
    return slot;
  };
  const guarded = value.replace(VULGAR_FRACTION_RE, (char) => {
    const slot = allocateSlot();
    if (!slot) return ' ';
    slotToFraction.set(slot, char);
    return slot;
  });
  const replaceSlots = (text, mapFn) => {
    let out = '';
    for (const ch of text) out += slotToFraction.has(ch) ? mapFn(ch) : ch;
    return out;
  };
  const first = maskChatContacts(guarded);
  // Second pass catches contacts obfuscated by vulgar fractions (e.g. 0917½000½0000).
  const second = maskChatContacts(replaceSlots(first.text, () => ' '));
  if (!first.contactAttempt && !second.contactAttempt) return value;
  if (!second.contactAttempt) return replaceSlots(first.text, (slot) => slotToFraction.get(slot));
  // Keep every fraction slot outside the matched contact ranges.
  const targetMasks = countMasks(second.text);
  const remaining = [...slotToFraction.keys()].filter((slot) => first.text.includes(slot));
  const kept = new Set();
  for (const slot of remaining) {
    const probe = replaceSlots(first.text, (ch) => (ch === slot || kept.has(ch) ? ch : ' '));
    const result = maskChatContacts(probe);
    if (countMasks(result.text) === targetMasks && result.text.includes(slot)) kept.add(slot);
  }
  const finalInput = replaceSlots(first.text, (ch) => (kept.has(ch) ? ch : ' '));
  const finalMasked = maskChatContacts(finalInput);
  return replaceSlots(finalMasked.text, (slot) => slotToFraction.get(slot));
}
