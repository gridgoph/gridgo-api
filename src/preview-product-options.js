import { paperProduct } from './paper-eligibility.js';
import { displayProductionDayMinutes } from './production-days.js';
import { productStarter } from './preview-product-starters.js';

// Scanning is a capability on a service line. It has no taxonomy row.
export function paperDestination(code) {
  if (['scan_copy', 'scan_and_copy', 'scanCopy'].includes(code)) return 'scanCopy';
  return paperProduct({subcategoryCode: code});
}

export function editorServices(store, supplierId) {
  const {categoryAliases, categories} = store.taxonomy;
  return store.supplierServices.filter(s => s.supplierId === supplierId).map(s => {
    // Preserve the publication rules for existing lines stored under retired codes.
    const categoryCode = categoryAliases?.find(a => a.code === s.categoryCode)?.categoryCode ?? s.categoryCode;
    const expressAskPriceOnly = Boolean(s.expressAskPriceOnly);
    const usable = !expressAskPriceOnly && s.state !== 'withdrawn'
      && categories.some(c => c.code === categoryCode && c.active !== false);
    return {id: s.id, categoryCode, state: s.state, expressAskPriceOnly, usable};
  });
}

const links = [
  ['document_printing', 'Documents', 'document_publication', ['Pages', 'Paper printing']],
  ['blueprint_cad_plotting', 'Plans', 'specialized_prototyping', ['Blueprint', 'CAD plotting']],
  ['scan_copy', 'Scan and copy', 'document_publication', ['Photocopy', 'Paper originals']],
];
const examplesFor = new Map([['custom_apparel', 'Shirts'], ['drinkware', 'Mugs']]);

// Unlike the regular picker, this never samples another shop's listings or photos.
export function editorOptions(store, supplierId) {
  const dayMinutes = displayProductionDayMinutes(store, supplierId);
  const services = editorServices(store, supplierId).map(service =>
    dayMinutes == null ? service : { ...service, dayMinutes });
  const categories = store.taxonomy.categories.filter(c => c.active !== false).map(({code, name}) => ({
    code, name, supplierServiceIds: services.filter(s => s.usable && s.categoryCode === code).map(s => s.id),
  }));
  const productTypes = [];
  for (const sub of store.taxonomy.subcategories) {
    const {code, name, categoryCode} = sub;
    const category = categories.find(c => c.code === categoryCode);
    if (!category || sub.active === false || paperDestination(code)) continue;
    const examples = new Set(sub.examples ?? []);
    if (examplesFor.has(code)) examples.add(examplesFor.get(code));
    const starter = productStarter(code, store.acceptedFileFormats);
    productTypes.push({code, name, categoryCode, examples: [...examples], imageUrl: sub.imageUrl || null,
      ...(starter && {starter}),
      paperDestination: null, usable: category.supplierServiceIds.length > 0, supplierServiceIds: category.supplierServiceIds});
  }
  for (const [code, name, categoryCode, terms] of links) {
    const sub = store.taxonomy.subcategories.find(s => s.code === code);
    const examples = new Set([...terms, ...(sub ? [sub.name, ...(sub.examples ?? [])] : [])]);
    productTypes.push({code, name, categoryCode, examples: [...examples], imageUrl: sub?.imageUrl || null,
      paperDestination: paperDestination(code), usable: false, supplierServiceIds: []});
  }
  return {categories, productTypes, services};
}
