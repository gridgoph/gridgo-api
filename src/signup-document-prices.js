import { documentColourCode } from './document-capabilities.js';
import { expressRates } from './express-orders.js';
import { catalogGroupsForItem } from './supplier-catalog.js';

// Legacy signup created fixed size/colour variants alongside the service.
// Only those variants started at platform prices, with zero option modifiers.
// A3 always required a shop price, as did later ordinary catalogue listings.
export function legacySignupCapability(store, item) {
  if (item.subcategoryCode !== 'document_printing') return null;
  const service = store.supplierServices?.find(row => row.id === item.supplierServiceId);
  const capability = service?.documentCapabilities;
  if (!capability || capability.pricesMinor || item.templateData?.expressAskPrice
    || item.createdAt !== service.createdAt) return null;
  return capability;
}

// Setup reads already select the first settings change after signup in SQL.
// Catalogue writes have the full audit log. Use the same historical pair
// before recording a base edit, even when platform rates have since changed.
function signupRates(store, item) {
  if (store.signupRates) return store.signupRates.get(item.supplierServiceId) ?? expressRates(store.settings);
  let first;
  for (const event of store.auditLog ?? []) {
    if (event.action !== 'settings.operational_update' || event.at <= item.createdAt) continue;
    if (!first || event.at < first.at || (event.at === first.at && event.id < first.id)) first = event;
  }
  return first?.before?.expressRates ?? first?.detail?.previous?.expressRates ?? expressRates(store.settings);
}

// The approved snapshot or the pre-edit groups can still identify the original
// variant when a rename or deletion would otherwise lose it. Never inherit a
// tier or option price from that snapshot: those can be removed independently.
export function savedShopBasePrice(store, item, capability, before = store) {
  if (!capability || !Number.isSafeInteger(item.basePriceMinor) || item.basePriceMinor <= 0) return false;
  const approved = item.approvedSnapshot?.item?.basePriceMinor;
  if (item.shopBasePriceSet || (Number.isSafeInteger(approved) && approved !== item.basePriceMinor)) return true;

  const groups = catalogGroupsForItem(item.approvedSnapshot ?? before, item.id)
    .filter(group => group.kind !== 'addon' && group.version === 1 && group.createdAt === item.createdAt);
  if (capability.papers.includes('a3') && (capability.papers.length === 1 ||
    groups.some(group => group.options.some(option => /\ba3\b/i.test(option.specBinding?.value || option.label))))) return true;
  const colour = groups.find(group => group.name === 'Colour' && group.options.length === 1);
  const code = documentColourCode(colour?.options[0].label);
  const colours = capability.colours.includes(code) ? [code] : capability.colours;
  const rates = signupRates(store, item);
  return !colours.some(code => item.basePriceMinor === (code === 'bw' ? rates.bwMinor : rates.colourMinor));
}

export function rememberShopBasePrice(store, item, before) {
  if (savedShopBasePrice(store, item, legacySignupCapability(store, item), before)) item.shopBasePriceSet = true;
}
