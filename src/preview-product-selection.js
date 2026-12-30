import { maskChatContacts } from './chat-contact-masking.js';

const PRODUCT_SELECTION_MODES = new Set(['each', 'table', 'pack', 'area', 'length', 'unit', 'job', 'ask']);
const VULGAR_FRACTION_RE = /[¼½¾⅐-⅞↉]/g;
const HAS_VULGAR_FRACTION = /[¼½¾⅐-⅞↉]/;
const PUA_BASE = 0xE000;
const PUA_LIMIT = 0xF8FF - PUA_BASE;
const PUA_RE = /[\uE000-\uF8FF]/g;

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

export function maskPreviewText(value, maskContacts) {
  if (!maskContacts || typeof value !== 'string' || !value) return value;
  if (!HAS_VULGAR_FRACTION.test(value)) {
    const masked = maskChatContacts(value);
    return masked.contactAttempt ? masked.text : value;
  }
  // Guard each vulgar fraction with a distinct non-word PUA slot so NFKC cannot
  // turn 3½ into 31⁄2 (breaking adjacent phone boundaries or email spans).
  if (PUA_RE.test(value)) {
    PUA_RE.lastIndex = 0;
    const masked = maskChatContacts(value.replace(VULGAR_FRACTION_RE, ' '));
    return masked.contactAttempt ? masked.text : value;
  }
  const fractions = [];
  const guarded = value.replace(VULGAR_FRACTION_RE, (char) => {
    if (fractions.length >= PUA_LIMIT) return ' ';
    const slot = String.fromCharCode(PUA_BASE + fractions.length);
    fractions.push(char);
    return slot;
  });
  const first = maskChatContacts(guarded);
  // Second pass catches contacts obfuscated by using vulgar fractions as separators (e.g. 0917½000½0000).
  const second = maskChatContacts(first.text.replace(PUA_RE, ' '));
  if (!first.contactAttempt && !second.contactAttempt) return value;
  if (second.contactAttempt) return second.text;
  return first.text.replace(PUA_RE, (slot) => fractions[slot.charCodeAt(0) - PUA_BASE] ?? '');
}
