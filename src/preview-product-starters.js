// Editable examples for the owner picker only. Never consult these values
// when pricing a cart, reviewing a saved product or projecting a client rate.
const each = (first, bulk, minimum = 1, breakAt = 20) => ({
  mode: 'each', tiers: [{minQty: minimum, priceMinor: first}, {minQty: breakAt, priceMinor: bulk}],
});
const pack = (priceMinor, packQty) => ({mode: 'pack', priceMinor, packQty});
const area = priceMinor => ({mode: 'area', priceMinor, minWidthMilli: 2000, minHeightMilli: 4000, printerMaxWidthFeet: 6});
const table = (sizes, materials, rates) => ({
  mode: 'table',
  cells: rates.map((priceMinor, i) => ({
    id: 'cell-' + i, size: sizes[Math.floor(i / 2)], material: materials[i % 2], priceMinor,
  })),
});
function group(name, values, kind = 'spec') {
  return {name, kind, options: values.map(value => {
    const [name, extraMinor] = Array.isArray(value) ? value : [value, 0];
    return {name, active: true, extraMinor};
  })};
}
function sample(name, description, pricing, groups, days = 1) {
  groups.forEach((g, i) => g.options.forEach((o, j) => { o.id = 'choice-' + i + '-' + j; }));
  return {name, description, pricing, groups, productionTime: {mode: 'days', minDays: days, maxDays: days}};
}

const examples = new Map([
  ['custom_apparel', sample('Shirts', 'Cotton, front print', each(14500, 13000), [
    group('Size', ['S', 'M', 'L', 'XL', ['2XL', 2000]]),
    group('Colour', ['White', 'Black', 'Navy']),
    group('Print placement', [['Back print', 5000]], 'addon'),
  ])],
  ['tarpaulins_outdoor_banners', sample('Tarpaulins', '13 oz vinyl with eyelets', area(1500), [
    group('Edges', ['Eyelets', ['Pole pockets', 300]]),
  ])],
  ['business_cards', sample('Business cards', 'Matte card, one side', each(800, 700, 100, 500), [
    group('Paper', ['Matte', ['Gloss', 100]]),
    group('Finish', [['Rounded corners', 100], ['Lamination', 200]], 'addon'),
  ])],
  ['flyers', sample('Flyers', 'A5, full colour', each(300, 200), [group('Sides', ['Front only', ['Both sides', 200]])])],
  ['drinkware', sample('Mugs', 'White ceramic, 11 oz', each(12000, 10800), [
    group('Inner colour', ['White', ['Blue', 1500], ['Red', 1500]]),
  ])],
  ['stickers_packaging_labels', sample('Stickers', 'Waterproof, 2 inches', pack(15000, 50), [
    group('Cut', ['Round', 'Square', ['Custom shape', 3000]]),
  ])],
  ['posters_standees', sample('Posters', 'Full colour', table(['A3','A2'], ['Matte','Gloss'], [3500,4000,7000]),
    [group('Finish', ['Plain', ['Laminated', 2000]])])],
  ['three_d_printing_scale_models', sample('3D models', 'PLA, single colour', {mode: 'ask'},
    [group('Material', ['PLA','Resin'])], 3)],
  ['business_store_signages', sample('Signs', 'Outdoor vinyl', area(8500), [group('Finish', ['Matte', ['Gloss', 400]])])],
  ['brochures', sample('Brochures', 'Tri-fold, two sides', table(['A5','A4'], ['Matte','Gloss'], [800,1300,1600]),
    [group('Fold', ['Tri-fold','Half fold'])])],
  ['binding_hardbound', sample('Books', 'Hardbound, gold title', each(35000,31500),
    [group('Cover', ['Black','Blue',['Gold foil',5000]])])],
  ['id_photos', sample('ID photos', 'Four 1 x 1 and four 2 x 2 photos', pack(8000,8), [group('Background', ['White','Blue'])])],
  ['lanyards_id_accessories', sample('Lanyards', 'One inch, with hook', each(4500,4000),
    [group('Clip', ['Hook',['Buckle',800]])])],
  ['corporate_giveaways', sample('Giveaways', 'Printed pens', pack(50000,10), [group('Ink', ['Black','Blue'])])],
  ['certificates_diplomas', sample('Certificates', 'Full colour', table(['A4','Letter'], ['Card','Parchment'], [2500,3000,5000]),
    [group('Border', ['Plain',['Gold',1000]])])],
  ['plaques_trophies', sample('Trophies', 'Acrylic with engraving', each(42000,37800),
    [group('Base', ['Black',['Wood',9000]])])],
  ['medals_ribbons', sample('Medals', 'Metal with ribbon', each(10000,9000),
    [group('Ribbon', ['Red','Blue',['Printed',2500]])])],
  ['packaging_box_production', sample('Boxes', 'Kraft, folded', pack(45000,10),
    [group('Stock', ['Kraft',['White',4000]])], 3)],
]);

export function productStarter(code, formats = []) {
  const starter = examples.get(code);
  if (!starter) return undefined;
  const active = new Map(formats.filter(f => f.active !== false).map(f => [f.code, f]));
  const model = code === 'three_d_printing_scale_models';
  const formatCodes = model
    ? (active.get('other_link')?.inputKind === 'url' ? ['stl','obj','other_link'] : [])
    : ['pdf','jpeg','png'];
  return {...structuredClone(starter), formatCodes: formatCodes.filter(c => active.has(c))};
}
