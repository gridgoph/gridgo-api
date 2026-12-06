/**
 * The PATCH the released shop app's full editor sends (gridgo-supplier
 * lib/listingDraft.ts `listingSavePatch` over `draftFrom`, origin/main
 * f29c241), built from the shop's own item as `/me/catalog-items/:id` returns
 * it. It echoes every money, unit and minimum field on any save, a rename
 * included. `edits` are what the shop changed on screen.
 */
const needsMeasure = (unit) => unit === "per_sqft" || unit === "per_linear_ft" || unit === "per_sqm" || unit === "per_linear_m";
const measurementKind = (unit) => (unit === "per_sqft" || unit === "per_sqm" ? "area" : unit === "per_linear_ft" || unit === "per_linear_m" ? "length" : null);

export function releasedEditorPatch(listing, edits = {}, { onTheBoard } = {}) {
  const working = {
    name: listing.name, description: listing.description ?? "", basePriceMinor: listing.basePriceMinor,
    pricingUnit: listing.pricingUnit, packageQty: listing.packageQty ?? null, measureUnit: listing.measureUnit ?? null,
    minimumWidthMilli: listing.minimumWidthMilli ?? null, minimumHeightMilli: listing.minimumHeightMilli ?? null,
    minimumLengthMilli: listing.minimumLengthMilli ?? null, printerMaxWidthFeet: listing.printerMaxWidthFeet ?? null,
    printLayouts: listing.printLayouts ?? [], minimumOrderQuantity: listing.minimumOrderQuantity ?? null,
    priceTiers: listing.priceTiers ?? [], speedTiers: listing.speedTiers ?? [], subcategoryCode: listing.subcategoryCode,
    pricedByColour: listing.colourSupported ? listing.pricedByColour === true : null, oneColour: listing.oneColour === true,
    ...edits,
  };
  const asksQuantity = working.pricingUnit !== "whole_job";
  const kind = measurementKind(working.pricingUnit);
  const patch = {
    name: working.name.trim(),
    description: working.description.trim(),
    basePriceMinor: working.basePriceMinor,
    pricingUnit: working.pricingUnit,
    packageQty: working.pricingUnit === "per_package" ? working.packageQty ?? 100 : null,
    measureUnit: needsMeasure(working.pricingUnit) ? working.measureUnit ?? "ft" : null,
    minimumWidthMilli: kind === "area" ? working.minimumWidthMilli : null,
    minimumHeightMilli: kind === "area" ? working.minimumHeightMilli : null,
    minimumLengthMilli: kind === "length" ? working.minimumLengthMilli : null,
    printerMaxWidthFeet: working.subcategoryCode === "tarpaulins_outdoor_banners" ? working.printerMaxWidthFeet : null,
    printLayouts: working.printLayouts,
    minimumOrderQuantity: asksQuantity ? working.minimumOrderQuantity : null,
    priceTiers: asksQuantity ? working.priceTiers : [],
    speedTiers: working.speedTiers,
    subcategoryCode: working.subcategoryCode,
    ...(working.pricedByColour == null ? {} : { pricedByColour: working.pricedByColour && working.pricingUnit === "per_page", oneColour: working.oneColour }),
    ...(onTheBoard == null ? {} : { active: onTheBoard }),
  };
  return patch;
}
