import { maskChatContacts } from './chat-contact-masking.js';

const PRODUCT_SELECTION_MODES = new Set(['each', 'table', 'pack', 'area', 'length', 'unit', 'job', 'ask']);
const VULGAR_FRACTIONS = new Map([
  ['1\u20444', '¼'], ['1\u20442', '½'], ['3\u20444', '¾'],
  ['1\u20447', '⅐'], ['1\u20449', '⅑'], ['1\u204410', '⅒'],
  ['1\u20443', '⅓'], ['2\u20443', '⅔'],
  ['1\u20445', '⅕'], ['2\u20445', '⅖'], ['3\u20445', '⅗'], ['4\u20445', '⅘'],
  ['1\u20446', '⅙'], ['5\u20446', '⅚'],
  ['1\u20448', '⅛'], ['3\u20448', '⅜'], ['5\u20448', '⅝'], ['7\u20448', '⅞'],
  ['0\u20443', '↉'],
]);
const VULGAR_FRACTION_NFKC = /1\u204410|[0-7]\u2044[2-9]/g;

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
  const masked = maskChatContacts(value);
  if (!masked.contactAttempt) return value;
  return /[¼½¾⅐-⅞↉]/.test(value)
    ? masked.text.replace(VULGAR_FRACTION_NFKC, (match) => VULGAR_FRACTIONS.get(match) ?? match)
    : masked.text;
}
