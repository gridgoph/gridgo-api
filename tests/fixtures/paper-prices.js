import assert from 'node:assert/strict';
import { actors, fixture, AT, id, audit } from './reschedule.js';
import { defaultProductTemplates } from '../../src/product-template-data.js';
import { defaultTaxonomy } from '../../src/taxonomy.js';
import { defaultAcceptedFileFormats } from '../../src/reference-data.js';
import { defaultCategoryAddProducts, defaultAddProductsServices } from '../../src/add-products.js';
import { saveAddProductsTable } from '../../src/add-products-save.js';
import { createSignupDocuments } from '../../src/document-capabilities.js';
import { expressPrintRequest } from '../../src/express-print.js';
import { analysisKey } from '../../src/colour-analysis.js';

export const at = '2026-10-05T03:00:00.000Z';
export const location = { lat: 7.06, lng: 125.6 };
export const args = { user: actors.supplier, now: () => at, id, audit };
export const document = {
  fileId: 'pages',
  copies: 1,
  paper: 'a4',
  colourMode: 'auto',
  orientation: 'auto',
  sides: 'one',
  layout: 'fit_to_paper',
  acceptedWarnings: [],
};
export const plan = {
  fileId: 'plan',
  copies: 1,
  paper: 'a0',
  colour: 'bw',
  planType: 'whiteprint',
  printVersion: 2,
  orientation: 'auto',
  sides: 'one',
  layout: 'fit_to_paper',
  acceptedWarnings: [],
};
export const request = (file) => ({
  acceptFirst: true,
  location,
  fulfillmentMode: 'pickup',
  productType: file.planType ? 'plans' : 'documents',
  files: [file],
});

export function preparePaperFile(store, inputs, coverage) {
  const fileId = inputs[0].fileId;
  const file = {
    fileId,
    ownerId: 'client',
    purpose: 'artwork',
    state: 'ready',
    objectKey: 'private/' + fileId + '.pdf',
    declaredContentType: 'application/pdf',
    detectedContentType: 'application/pdf',
    originalFilename: fileId + '.pdf',
    size: 100,
    createdAt: AT,
    detected: { pageCount: coverage.length },
    artworkCheck: { status: 'passed' },
    references: [],
    colourAnalyses: [],
  };
  for (const input of inputs) {
    const req = expressPrintRequest(store.settings, input, request(input).productType);
    const key = analysisKey(req),
      outputFileId = 'out_' + key;
    file.colourAnalyses.push({
      key,
      request: req,
      status: 'ready',
      outputFileId,
      requestedAt: AT,
      completedAt: AT,
      pages: coverage.map((strongColourBps, i) => ({
        page: i + 1,
        strongColourBps,
        printColour: strongColourBps ? 'colour' : 'bw',
      })),
    });
    const { colourAnalyses, artworkCheck, ...output } = file;
    store.files.push({
      ...output,
      fileId: outputFileId,
      objectKey: 'artwork/express/' + key + '.pdf',
      expressRendering: { key },
    });
  }
  store.files.push(file);
}

export function paperFixture({ sharedColour = false, documentPrices } = {}) {
  const s = fixture();
  Object.assign(s, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [] });
  s.taxonomy = defaultTaxonomy();
  for (const category of s.taxonomy.categories)
    Object.assign(category, defaultCategoryAddProducts()[category.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.productTemplates = defaultProductTemplates();
  s.addProductsServices = defaultAddProductsServices();
  s.settings.addProducts = { enabled: true, autoApprove: false };
  s.settings.designPreview = { enabled: true };
  s.settings.scanAndCopy = { enabled: true, minimumScanFeeMinor: 500 };
  s.paperPreferences = {};
  for (const [type, categoryCode, addProductsServiceId, prices] of [
    [
      'documents',
      'document_publication',
      'ap_document_printing',
      documentPrices ?? { 'bw.a4': 300, 'light.a4': 800, 'full.a4': 1500 },
    ],
    [
      'plans',
      'specialized_prototyping',
      'ap_plans',
      { 'whiteprint_bw.a1_24x36': 3000, 'whiteprint_bw.30x40': 4000, 'whiteprint_bw.a0': 5500 },
    ],
  ]) {
    s.supplierServices.push({ ...s.supplierServices[0], id: type, categoryCode });
    s.supplierServiceFileFormats.push({ supplierServiceId: type, formatCode: 'pdf' });
    const service = s.addProductsServices.find((line) => line.id === addProductsServiceId);
    service.scanAndCopyEnabled = true;
    if (sharedColour && type === 'documents') {
      service.table.rows = service.table.rows.filter((row) => row.key !== 'full');
      service.table.rows.find((row) => row.key === 'light').express.tiers = ['light', 'full'];
      delete prices['full.a4'];
    }
    const item = saveAddProductsTable(
      s,
      'supplier',
      {
        addProductsServiceId,
        supplierServiceId: type,
        readyTime: 60,
        prices: Object.entries(prices).map(([optionKey, priceMinor]) => ({ optionKey, priceMinor })),
      },
      args,
    );
    Object.assign(item, { reviewStatus: 'approved', reviewedAt: AT, reviewedBy: 'ops' });
    item.templateData.priceCheck.required = false;
  }
  preparePaperFile(s, [document, { ...document, sides: 'two' }], [0, 1000, 6000]);
  preparePaperFile(
    s,
    [
      plan,
      { ...plan, paper: 'a1' },
      { ...plan, paper: '30x40' },
      { ...plan, paper: 'a1', layout: 'actual_size_centered' },
    ],
    [0],
  );
  s.auditLog = [];
  s.notifications = [];
  return s;
}

// Fixed variants generated at signup, before shops entered a price matrix.
export function signupPaperListings(store) {
  store.catalogItems.find(row => row.supplierServiceId === 'documents').active = false;
  const [service] = createSignupDocuments(store, 'supplier', {
    papers: ['a4'], colours: ['bw', 'colour'], duplex: true, finishing: {},
  }, { id, at: AT });
  service.state = 'live';
  const items = store.catalogItems.filter(row => row.supplierServiceId === service.id);
  for (const item of items) {
    Object.assign(item, { reviewStatus: 'approved', reviewedAt: AT, reviewedBy: 'ops' });
    const fileId = id('photo');
    store.files.push({ ...store.files.find(f => f.fileId === 'photo_supplier'), fileId, objectKey: 'private/' + fileId });
    store.catalogItemPhotos.push({ catalogItemId: item.id, fileId, sortOrder: 0, createdAt: AT });
  }
  return items;
}

// Replace the fixture's table with a reviewed, option-priced catalogue listing.
export function legacyPaperListing(store, type) {
  const item = store.catalogItems.find((row) => row.supplierServiceId === type);
  const { groupId } = item.templateData;
  delete item.templateData;
  item.unitName = null;
  const fileId = 'photo_' + type;
  const photo = store.files.find((file) => file.fileId === 'photo_supplier');
  store.files.push({ ...photo, fileId, objectKey: 'private/' + fileId, references: [] });
  store.catalogItemPhotos.push({ catalogItemId: item.id, fileId, sortOrder: 0, createdAt: at });
  const size = store.catalogOptionGroups.find((row) => row.id === groupId);
  size.name = 'Size';
  store.catalogOptions = store.catalogOptions.filter((row) => row.optionGroupId !== groupId);
  function option(group, label, priceModifierMinor, sortOrder) {
    store.catalogOptions.push({
      id: id('cop'),
      optionGroupId: group.id,
      label,
      priceModifierMinor,
      active: true,
      sortOrder,
      createdAt: at,
      updatedAt: at,
    });
  }
  if (type === 'plans') {
    option(size, 'A1', 0, 0);
    item.expressPricing = { plans: { whiteprint: { a1: { bw: 7500 } } } };
  } else {
    delete item.expressPricing;
    option(size, 'A4', 0, 0);
    option(size, 'Long', 200, 1);
    const colour = { ...size, id: id('cog'), name: 'Colour', sortOrder: 1 };
    store.catalogOptionGroups.push(colour);
    option(colour, 'B&W', 0, 0);
    option(colour, 'Colour', 700, 1);
  }
  return item;
}

// Both option sizes match the released platform rates on first conversion.
export function compatibleLegacyDocuments(store) {
  const item = legacyPaperListing(store, 'documents');
  store.catalogOptions.find(row => row.label === 'Long').priceModifierMinor = 0;
  store.catalogOptions.find(row => row.label === 'Colour').priceModifierMinor = 200;
  return item;
}

export function splitLegacyColours(store) {
  const item = legacyPaperListing(store, 'documents');
  const bw = store.catalogOptions.find((row) => row.label === 'B&W');
  const sibling = { ...item, id: id('sci'), basePriceMinor: 500, templateData: { expressAskPrice: true } };
  const group = {
    ...store.catalogOptionGroups.find((row) => row.id === bw.optionGroupId),
    id: id('cog'),
    catalogItemId: sibling.id,
  };
  store.catalogItems.push(sibling);
  store.catalogOptionGroups.push(group);
  bw.optionGroupId = group.id;
  return { item, sibling };
}

export const legacyPlanRequest = {
  ...request(plan),
  supplierId: 'supplier',
  files: [
    {
      fileId: 'plan',
      paper: 'a1',
      colour: 'bw',
      copies: 1,
      sides: 'one',
      layout: 'fit_to_paper',
      acceptedWarnings: [],
    },
  ],
};

// Check the actual trigger so a bad fixture or an unrelated SQL failure
// cannot satisfy the immutability assertion.
export function assertFrozenLayout(db, orderId) {
  return assert.rejects(db.query(`UPDATE order_line_items
    SET print_layout = CASE WHEN print_layout IS NULL
      THEN '{"version":1,"code":"fit_to_paper"}'::jsonb ELSE NULL END
    WHERE order_id=$1`, [orderId]), {
    code: '23514', constraint: 'order_line_print_layout_immutable_check',
    message: 'order print layout snapshots are immutable',
  });
}
