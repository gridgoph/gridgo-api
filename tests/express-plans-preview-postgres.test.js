import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase} from '../src/database.js';
import {saveStore} from '../src/postgres-store.js';
import {resetDatabase} from './fixtures/reset-database.js';
import {fixture, AT} from './fixtures/reschedule.js';
import {apiForTest} from './fixtures/reschedule-http.js';
import {planPdf, previewPdf} from './helpers/preview-fixtures.mjs';

const sheets = [
  ['20x30', 2160, 1440], ['24x36', 1728, 2592], ['30x40', 2160, 2880, 90],
  ['a2', 1190.55, 1683.78], ['a1', 1683.78, 2383.94], ['a0', 2383.94, 3370.39],
  // 36x42 is wider than A0 (CEO Q6): the renderer's plan bound covers it.
  ['36x42', 2592, 3024],
];

test('Express prepares real PDF pages at all supported plan sizes', {skip:!process.env.DATABASE_URL}, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  const sources = [['doc', previewPdf(), 2], ...sheets.map(([paper, width, height, rotation]) =>
    [paper, planPdf(width, height, {rotation}), 1])];
  const rasterWidth = 3600, rasterHeight = 2600;
  const jpeg = execFileSync('convert', ['-size', `${rasterWidth}x${rasterHeight}`, '-seed', '512',
    'xc:#aca381', '-attenuate', '3', '+noise', 'Gaussian', '-sampling-factor', '4:4:4',
    '-quality', '90', 'jpeg:-'], {maxBuffer:16*1024*1024});
  sources.push(['raster', planPdf(2160, 1440, {raster:{width:rasterWidth, height:rasterHeight, bytes:jpeg}}), 1]);
  const objects = new Map();
  for (const [paper, bytes, pageCount] of sources) {
    const objectKey = `private/${paper}.pdf`;
    objects.set(objectKey, bytes);
    store.files.push({fileId:paper, objectKey, ownerId:'client', purpose:'artwork', state:'ready',
      declaredContentType:'application/pdf', detectedContentType:'application/pdf', originalFilename:`${paper}.pdf`,
      size:bytes.length, detected:{pageCount}, artworkCheck:{status:'passed'}, createdAt:AT, references:[]});
  }
  // 36x42 is an Express Plans paper only while Add products is on.
  store.settings.addProducts = {...store.settings.addProducts, enabled:true};
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, {}, {storageHandler:async (req,res) => {
    const [, bucket, ...parts] = new URL(req.url, 'http://storage').pathname.split('/');
    const key = parts.join('/');
    if (!key && bucket) { res.writeHead(200).end(); return; }
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200, {ETag:'"fixture"'}).end();
      return;
    }
    const bytes = objects.get(key);
    if (!bytes) { res.writeHead(404).end(); return; }
    res.writeHead(200, {'Content-Length':bytes.length, ETag:'"fixture"'}).end(req.method === 'HEAD' ? undefined : bytes);
  }});

  async function prepare(fileId, paper, orientation, productType = 'plans') {
    const input = {fileId, paper, orientation, sides:'one', layout:'fit_to_paper',
      ...(productType === 'plans' ? {planType:'whiteprint', colour:'colour'} : {colourMode:'auto'})};
    const request = {productType, files:[input]};
    let result;
    const start = performance.now();
    do {
      result = await api('client', 'POST', '/express/preview', request);
      if (result.status !== 202) break;
      await delay(100);
    } while (performance.now() - start < 30_000);
    t.diagnostic(`${paper} ${orientation}: ${Math.round(performance.now() - start)} ms`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const prepared = result.body.files[0];
    assert.equal(prepared.status, 'ready', JSON.stringify(prepared.fallback));
    assert.equal(prepared.print.orientation, orientation);
    assert.ok(prepared.outputFileId);
    return prepared;
  }

  await t.test('Documents control', async () => {
    assert.equal((await prepare('doc', 'a4', 'portrait', 'documents')).pages.length, 2);
  });
  for (const [paper, width, height, rotation] of sheets) await t.test(paper, async () => {
    const prepared = await prepare(paper, paper, 'auto');
    assert.equal(prepared.pages.length, 1);
    const [page] = prepared.pages;
    assert.equal(page.widthMilli > page.heightMilli, rotation === 90 || width > height);
    assert.ok(page.strongColourBps > 0);
    assert.equal(page.printColour, 'colour');
    const preview = await api('client', 'GET', page.preview.downloadUrlPath);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const png = Buffer.from(await (await fetch(preview.body.url)).arrayBuffer());
    assert.equal(png.readUInt32BE(16) > png.readUInt32BE(20), page.widthMilli > page.heightMilli);
    if (paper === 'a0') {
      const pdf = objects.get(`artwork/express/${prepared.outputFileId}.pdf`);
      const listed = execFileSync('pdfimages', ['-list', '-'], {input:pdf, encoding:'utf8'});
      const strips = listed.trim().split('\n').slice(2).map(row => row.trim().split(/\s+/));
      assert.ok(strips.length > 1);
      assert.ok(strips.every(row => row[12] === '300' && row[13] === '300'), listed);
      assert.equal(strips.reduce((rows, strip) => rows + Number(strip[4]), 0), 14044);
    }
  });
  await t.test('a dense embedded raster prepares within the PDF byte cap', async () => {
    const prepared = await prepare('raster', '20x30', 'auto');
    const preview = await api('client', 'GET', prepared.pages[0].preview.downloadUrlPath);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const pdf = objects.get(`artwork/express/${prepared.outputFileId}.pdf`);
    assert.ok(pdf.includes(Buffer.from('/DCTDecode')));
    assert.ok(pdf.length < 64*1024*1024);
    assert.ok(prepared.pages[0].preview.downloadUrlPath);
  });
  await t.test('explicit orientation overrides the PDF shape', async () => {
    for (const [paper, orientation] of [['20x30', 'portrait'], ['a1', 'landscape']]) {
      const prepared = await prepare(paper, paper, orientation);
      const preview = await api('client', 'GET', prepared.pages[0].preview.downloadUrlPath);
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      const png = Buffer.from(await (await fetch(preview.body.url)).arrayBuffer());
      assert.equal(png.readUInt32BE(16) > png.readUInt32BE(20), orientation === 'landscape');
    }
  });
});
