import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { at, legacyPlanRequest, paperFixture, request } from './fixtures/paper-prices.js';
import { directoryRestriction } from '../src/paper-express.js';
import { expressPriceSettings } from '../src/express.js';
import { listingOffersPaper } from '../src/express-ask-price.js';

test('trial table discovery needs the paper and ink on the same service and keeps a Light-only option', () => {
  const store = paperFixture({ documentPrices: { 'light.a3': 800 } });
  const service = store.supplierServices.find(s => s.id === 'documents');
  const item = store.catalogItems.find(i => i.supplierServiceId === service.id);
  const reason = () => directoryRestriction(store, 'supplier', 'documents', 'a3', at);
  service.documentCapabilities = { papers: ['a4'], colours: ['colour'], duplex: false };
  assert.equal(listingOffersPaper(store, item, expressPriceSettings('documents', 'a3'), 'a3'), true);
  assert.equal(reason(), 'price_missing');
  service.documentCapabilities = { papers: ['a3'], colours: ['bw'], duplex: false };
  assert.equal(reason(), 'price_missing');
  service.documentCapabilities.colours.push('colour');
  assert.equal(reason(), null);
});

test('directory, Ask, file quote and signed-in QR agree on a saved A3 price with A4-only equipment',
  { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE');
    const store = paperFixture({ documentPrices: { 'bw.a3': 600 } });
    store.settings.expressAskPriceVisible = true;
    store.supplierServices.find(s => s.id === 'documents').documentCapabilities =
      { papers: ['a4'], colours: ['bw'], duplex: false };
    await db.transaction(() => saveStore(db, store));
    await db.query("INSERT INTO design_preview_accounts(user_id,enabled) VALUES ('client',true),('supplier',true)");
    const api = await apiForTest(t, domainClockEnv(at));
    const trial = { headers: { 'X-GRIDGO-Paper-Preview': '1' } };
    const read = async (path, options) => {
      const response = await api('client', 'GET', path, null, options);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    const code = (await api('supplier', 'GET', '/me/shop-code')).body.shopCode.code;
    const sign = async options => (await read('/shop-codes/' + code, options)).shop.services.map(s => s.serviceKey);
    assert.ok((await sign()).includes('document_printing'));
    assert.ok(!(await sign(trial)).includes('document_printing'));
    for (const path of ['/express/shops/locations?paper=a3', '/express/shops?lat=7.06&lng=125.6&paper=a3&acceptFirst=true']) {
      assert.ok(!(await read(path, trial)).shops.some(shop => shop.supplierId === 'supplier'));
    }
    const input = request({ ...legacyPlanRequest.files[0], fileId: 'pages', paper: 'a3' });
    const quote = await api('client', 'POST', '/express/shops', input, trial);
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.deepEqual(quote.body.shops, []);
    const ask = await api('client', 'POST', '/express/ask-price', { ...input, supplierId: 'supplier', looksRight: true }, trial);
    assert.equal(ask.status, 409);
    assert.equal(ask.body.error, 'paper_unavailable');
  });
