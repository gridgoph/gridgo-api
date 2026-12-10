import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { expressConfirmation } from '../src/order-match-routes.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { defaultTaxonomy } from '../src/taxonomy.js';

const skip = !process.env.DATABASE_URL;
const canva = { formatCode: 'canva_link', url: 'https://www.canva.com/design/DAGabc123/view', label: 'Cover' };
const drive = { formatCode: 'google_drive', url: 'https://drive.google.com/file/d/abc123/view' };

test('GET /settings reports Express design links, and a linked draft keeps its links and confirmation through PostgreSQL', { skip }, async t => {
  const database = createDatabase(process.env);
  t.after(() => database.close());
  await resetDatabase(database, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.expressDeliveryMinimumMinor = 0;
  for (const key of ['orders', 'orderJobs', 'orderLineItems', 'orderLineItemOptions', 'orderInvoices']) store[key] = [];
  store.taxonomy = defaultTaxonomy();
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) Object.assign(item, { subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'] });
  store.files.push({ fileId: 'express_art', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'client/express.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'express.pdf', size: 100, createdAt: AT, detected: { pageCount: 4 }, artworkCheck: { status: 'passed' }, references: [] });
  await database.transaction(() => saveStore(database, store));
  const api = await parityApiForTest(t, false, Date.parse(AT));

  for (const user of ['client', 'supplier', 'admin']) {
    const read = await api(user, 'GET', '/settings');
    assert.equal(read.status, 200);
    assert.equal(read.body.settings.expressDesignLinks, true, user);
  }

  const file = { fileId: 'express_art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const draft = files => api('client', 'POST', '/express/drafts', { supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup', files });
  const plain = await draft([file]);
  const linked = await draft([{ ...file, artworkLinks: [canva, drive] }]);
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  assert.equal(linked.status, 201, JSON.stringify(linked.body));
  assert.equal(linked.body.quote.totalMinor, plain.body.quote.totalMinor);
  assert.notEqual(linked.body.confirmation, plain.body.confirmation);

  // Checkout recomputes the confirmation from the stored draft: it must match.
  const loaded = await loadStore(database);
  for (const [result, links] of [[plain, undefined], [linked, [canva, drive]]]) {
    const cart = loaded.carts.find(row => row.id === result.body.cartId);
    const lines = loaded.cartLines.filter(row => row.cartId === cart.id);
    assert.deepEqual(lines[0].artworkLinks, links);
    assert.equal(expressConfirmation(cart, lines), result.body.confirmation);
  }
  const bad = await draft([{ ...file, artworkLinks: [{ formatCode: 'dropbox', url: 'https://www.canva.com/design/x/view' }] }]);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid_artwork_links');
});
