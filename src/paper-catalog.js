// Regular products use their normal catalogue price. Freeze only the paper
// requirements for a subsequent assignment, never a shop's current switches.
import { paperProduct, paperRestriction, paperSizes, paperTrial } from './paper-eligibility.js';
import { isActualSizeLayout, isPrintLayout, optionPaperSize, parsePaperSize } from './print-layout.js';
import { catalogGroupsForItem, requestedWidthFeet } from './supplier-catalog.js';
import { documentRequestSupported } from './document-capabilities.js';

const sizeOf = value => parsePaperSize(typeof value === 'string' ? value.replace(/\s+by\s+/i, 'x') : value);
const duplex = value => /\b(?:two|duplex|double|back)\b/i.test(String(value || '').replaceAll('_', ' '));
const dimensions = size => [size.widthMilli, size.heightMilli].sort((a, b) => a - b);

function paperFacts(type, size) {
  if (!size) return {};
  const [width, height] = dimensions(size);
  const paper = paperSizes[type].find(code => {
    const [w, h] = dimensions(parsePaperSize(code));
    return Math.abs(width - w) <= 1000 && Math.abs(height - h) <= 1000;
  });
  return { paper: paper ?? (type === 'documents' && size.pageSize === 'Legal' ? 'long' : null),
    ...(type === 'plans' ? { widthMm: width / 1000 } : {}) };
}

// A legacy listing can lack a layout declaration. Where the shop has
// declared one, a fitted job and an actual-size job are distinct capabilities.
export function supportsPlanLayout(item, print) {
  if (print.productType !== 'plans' || !item.printLayouts?.length) return true;
  if (print.layout) return item.printLayouts.includes(print.layout);
  if (print.trueScale == null) return true;
  return print.trueScale ? item.printLayouts.some(isActualSizeLayout) : item.printLayouts.includes('fit_to_paper');
}

// Only frozen preview facts activate the extra check. A shop may have
// several equivalents with different prices and placements.
export function supportsPlanLine(order, line, item) {
  if (!order.catalogPaper) return true;
  if (line.expressPrint) {
    const print = line.expressPrint;
    if (!print.dated || !print.paperPreview || print.productType !== 'plans') return true;
    return paperProduct(item) === 'plans' && item.printLayouts?.includes(line.printLayout?.code || print.layout);
  }
  if (paperProduct(item) !== 'plans') return true;
  return order.catalogPaper.every(print => {
    if (print.productType !== 'plans' || print.dated) return true;
    if (print.sourceLineId) return print.sourceLineId !== line.id || supportsPlanLayout(item, print);
    // Earlier preview carts did not record line IDs in their paper facts.
    if (print.sourceCatalogItemId && print.sourceCatalogItemId !== line.sourceCatalogItemId) return true;
    return supportsPlanLayout(item, line.printLayout?.code ? { ...print, layout: line.printLayout.code } : print);
  });
}

export function supportsCatalogPaper(store, supplierId, print) {
  if (paperRestriction(store, supplierId, print, { allowUnknownSize: true })) return false;
  const max = store.paperPreferences?.[supplierId]?.printerWidthInches;
  // Paper sizes are parsed in thousandths of a millimetre. Do not round
  // the bed to whole millimetres (36 inches is exactly 914.4 mm).
  return !(print.productType === 'plans' && max && Math.round(print.widthMm * 1000) > max * 25400);
}

// Dated prints use the regular order workflow. Keep only the requirements
// from the server's prepared line, without copying page prices or file data.
export function datedPaperFacts(line) {
  const { productType = 'documents', paper, colour, sides, planType, paperStock, pagePricing } = line.expressPrint;
  const tiers = new Set(pagePricing?.pages.map(page => page.tier));
  return { dated: true, productType, paper, colour, sides, layout: line.printLayout,
    ...(planType && { planType }), ...(paperStock && { paperStock }),
    ...(tiers.size && { pagePricing: { pages: Array.from(tiers, tier => ({ tier })) } }) };
}

// null means this request uses only the released checks. In particular, a
// JSON property named paperPreview cannot enroll a cart or forge an order.
export function catalogPaperCheck(store, item, request = {}) {
  if (!paperTrial(store) || !item || request.expressPrint) return null;
  const productType = paperProduct(item);
  if (!productType) return null;
  const spec = request.structuredSpec || {};
  const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false });
  const ids = new Set(Array.isArray(request.optionIds) ? request.optionIds : []);
  const sizes = [spec.paper, spec.size, spec.paperSize, spec.dimensions].map(sizeOf).filter(Boolean);
  const print = { productType };
  if (duplex(spec.sides) || spec.duplex === true) print.sides = 'two';
  if (productType === 'plans') {
    // Remember the listing responsible for a declared placement. An
    // unrelated Plans listing must not override its later restrictions.
    Object.assign(print, { sourceCatalogItemId: item.id, sourceSupplierId: item.supplierId });
    if (request.id) print.sourceLineId = request.id;
    const layouts = [request.printLayout, spec.printLayout, spec.layout].filter(isPrintLayout);
    if (typeof spec.trueScale === 'boolean') print.trueScale = spec.trueScale;
    for (const layout of layouts) {
      const actual = isActualSizeLayout(layout);
      if ((print.layout && print.layout !== layout) || (print.trueScale != null && print.trueScale !== actual))
        return { supported: false, facts: [] };
      Object.assign(print, { layout, trueScale: actual });
    }
  }
  const alternatives = [];
  for (const group of groups) {
    const offered = [];
    let selected = false;
    for (const option of group.options) {
      // Shops can name unbound size groups freely, for example "Format".
      const size = optionPaperSize(option) || (!option.specBinding || /size|dimension|paper/i.test(group.name) ||
        item.templateData?.addProductsExpress ? sizeOf(option.label) : null);
      if (size) offered.push(size);
      if (!ids.has(option.id)) continue;
      selected = true;
      if (size) sizes.push(size);
      if (/sides|duplex/i.test(group.name) && duplex(option.label)) print.sides = 'two';
    }
    // Do not discard an incomplete legacy listing just because a label is
    // unknown. An entirely known, mandatory size group needs a viable choice.
    if (!selected && group.required && offered.length && offered.length === group.options.length) alternatives.push(offered);
  }
  const fits = facts => supportsCatalogPaper(store, item.supplierId, facts) &&
    (productType !== 'documents' || !facts.paper || documentRequestSupported(store, item,
      { structuredSpec: { paper: facts.paper, sides: facts.sides } }));
  const facts = sizes.map(size => ({ ...print, ...paperFacts(productType, size) }));
  if (productType === 'plans') {
    // Check each supplied width independently. A small typed value must
    // never mask a wider measured job or a governed size selection.
    const widths = [
      requestedWidthFeet({ widthFeet: request.widthFeet }),
      requestedWidthFeet({ widthFeet: spec.widthFeet }),
      requestedWidthFeet({ measurement: request.measurement }, item),
      requestedWidthFeet({ measurement: spec }, item),
    ].filter(Boolean);
    if (widths.length) facts.push({ ...print, widthMm: Math.max(...widths) * 304.8 });
  }
  if (!facts.length) facts.push(print);
  const supported = supportsPlanLayout(item, print) && facts.every(fits) && alternatives.every(group =>
    group.some(size => fits({ ...print, ...paperFacts(productType, size) })));
  return { supported, facts };
}
