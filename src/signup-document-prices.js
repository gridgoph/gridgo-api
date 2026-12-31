import { documentColourCode, PHOTO_PAPER_SERVICE } from './document-capabilities.js';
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

// Setup and scoped preview reads need the same historical pair. $2 is
// the implicit schedule when an earlier settings snapshot omitted rates.
// No later change leaves the pair null, so the current settings still apply.
export const signupRatesSql = `CASE WHEN data ? 'documentCapabilities'
      AND data #>> '{documentCapabilities,pricesMinor}' IS NULL THEN (
        SELECT COALESCE(NULLIF(a.data #> '{before,expressRates}', 'null'::jsonb),
          NULLIF(a.data #> '{detail,previous,expressRates}', 'null'::jsonb), $2::jsonb)
        FROM audit_log a WHERE a.action='settings.operational_update' AND a.at>supplier_services.created_at
        ORDER BY a.at, a.id LIMIT 1
      ) END AS signup_rates`;

// Scoped reads select the first settings change after signup in SQL.
// Catalogue writes have the full audit log. Use the same historical pair
// before recording a base edit, even when platform rates have since changed.
function signupRates(store, item) {
  if (store.signupRates?.has(item.supplierServiceId))
    return store.signupRates.get(item.supplierServiceId) ?? expressRates(store.settings);
  let first;
  for (const event of store.auditLog ?? []) {
    if (event.action !== 'settings.operational_update' || event.at <= item.createdAt) continue;
    if (!first || event.at < first.at || (event.at === first.at && event.id < first.id)) first = event;
  }
  if (!first) return expressRates(store.settings);
  return first.before?.expressRates ?? first.detail?.previous?.expressRates ?? expressRates();
}

// The approved snapshot or the pre-edit groups can still identify the original
// variant when a rename or deletion would otherwise lose it. Never inherit a
// tier or option price from that snapshot: those can be removed independently.
export function savedShopBasePrice(store, item, capability, before = store) {
  if (!capability || !Number.isSafeInteger(item.basePriceMinor) || item.basePriceMinor <= 0) return false;
  const approved = item.approvedSnapshot?.item?.basePriceMinor;
  if (item.shopBasePriceSet || (Number.isSafeInteger(approved) && approved !== item.basePriceMinor)) return true;

  const original = catalogGroupsForItem(item.approvedSnapshot ?? before, item.id)
    .filter(group => group.createdAt === item.createdAt);
  // Photo paper was the only per-page variant with a single Service spec.
  // An earlier edit may have renamed either the group or its option. The
  // finishing amount alone survives deletion and cannot identify a listing.
  if (capability.finishing?.photo_paper && original.length === 1) {
    const [group] = original;
    const options = group.options.filter(option => option.createdAt === item.createdAt);
    if (options.some(option => option.label === PHOTO_PAPER_SERVICE && option.updatedAt === option.createdAt)) return true;
    // A single option edit also bumps the group version. In that case
    // the original group name is still reliable, even if the label changed.
    if (group.name === 'Service' && (group.version === 1 || (group.version === 2 &&
      options.some(option => option.updatedAt > option.createdAt)))) return true;
  }
  const groups = original.filter(group => group.kind !== 'addon' && group.version === 1);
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
