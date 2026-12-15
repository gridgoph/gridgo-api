import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { saveParityApi, saveRows } from './fixtures/save-parity.js';

test('Express draft through receipt confirmation matches complete HTTP and persisted money, audit and inbox rows',
  { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    const run = async full => {
      await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
      const store = fixture();
      store.settings.shopMoney.launchedAt = AT;
      Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
      for (const service of store.supplierServices) service.categoryCode = 'document_publication';
      for (const item of store.catalogItems) Object.assign(item, { subcategoryCode: 'document_printing',
        express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor: 300 });
      for (const [fileId, ownerId, purpose, type] of [['other.pdf','other','artwork','application/pdf'],
        ['print.pdf','client','artwork','application/pdf'], ['proof.jpg','client','payment_proof','image/jpeg']]) {
        store.files.push({ fileId, ownerId, purpose, state: 'ready', objectKey: 'private/' + fileId, declaredContentType: type,
          detectedContentType: type, originalFilename: fileId, size: 100, createdAt: AT, detected: { pageCount: 12 },
          artworkCheck: { status: 'passed' }, references: [] });
      }
      store.notifications.push({ id: 'prior', userId: 'other', type: 'general', at: AT, read: false });
      await db.transaction(() => saveStore(db, store));
      const api = await saveParityApi(t, full, { clockAt: Date.parse('2026-12-16T02:00:00Z'), disableColour: true });
      const answers = [];
      async function post(who, path, body, expected = 200) {
        const { status, body: result } = await api(who, 'POST', path, body);
        assert.equal(status, expected, JSON.stringify(result).slice(0, 300));
        answers.push(result);
        return result;
      }
      const draft = await post('client', '/express/drafts', { acceptFirst: true, supplierId: 'supplier',
        location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup', files: [{ fileId: 'print.pdf',
          copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] }, 201);
      const { order } = await post('client', '/me/carts/' + draft.cartId + '/checkout',
        { looksRight: true, expressConfirmation: draft.confirmation }, 201);
      const path = '/orders/' + order.id;
      await post('supplier', path + '/express/accept', {});
      await post('client', path + '/express/pay/start', {});
      await post('client', path + '/express/pay', { method: 'qr_ph', reference: 'PARITY-1', proofFileId: 'proof.jpg' });
      await post('ops', path + '/payments/initial/confirm', {});
      return { answers, rows: await saveRows(db) };
    };
    const complete = await run(true);
    assert.deepEqual(await run(false), complete);
  });
