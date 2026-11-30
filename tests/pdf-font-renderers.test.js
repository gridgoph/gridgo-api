import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {renderArtworkPreview} from '../src/artwork-preview-renderer.js';
import {renderExpressPrint} from '../src/express-print-renderer.js';
import {expressPrintRequest} from '../src/express-print.js';
import {readPpm} from '../src/colour-renderer.js';

const fixtures = fileURLToPath(new URL('./fixtures/pdf-fonts/', import.meta.url));

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-font-test-'));
  t.after(() => fs.rm(directory, {recursive: true, force: true}));
  return directory;
}

async function rasterPdf(source, directory, page, env = process.env) {
  const prefix = path.join(directory, 'raster');
  execFileSync('pdftoppm', ['-f', String(page), '-l', String(page), '-singlefile',
    '-scale-to', '1000', source, prefix], {env});
  return readPpm(await fs.readFile(`${prefix}.ppm`));
}

function nonwhitePixels(raster, top, bottom) {
  let count = 0;
  for (let y = Math.floor(raster.height * top); y < Math.floor(raster.height * bottom); y++) {
    for (let x = 0; x < raster.width; x++) {
      const i = (y * raster.width + x) * 3;
      if (Math.min(...raster.pixels.subarray(i, i + 3)) < 200) count++;
    }
  }
  return count;
}

function assertText(raster, label, t) {
  // These disjoint bands contain only the heading and page label, never squares.
  const heading = nonwhitePixels(raster, 0.04, 0.09);
  const pageLabel = nonwhitePixels(raster, 0.12, 0.16);
  t.diagnostic(`${label}: heading=${heading}, pageLabel=${pageLabel} nonwhite pixels`);
  assert.ok(heading > 500, `${label}: missing heading text (${heading} pixels)`);
  assert.ok(pageLabel > 500, `${label}: missing page-label text (${pageLabel} pixels)`);
}

for (const fixture of ['standard.pdf', 'embedded.pdf']) {
  test(`${fixture}: text survives Poppler, artwork previews and prepared print pages`, async t => {
    const directory = await workspace(t);
    const source = path.join(fixtures, fixture);
    await t.test('source text', async t => {
      for (const page of [1, 2, 3]) {
        assertText(await rasterPdf(source, directory, page), `${fixture} source page ${page}`, t);
      }
    });
    await t.test('artwork preview text', async t => {
      for (const page of [1, 2, 3]) {
        const png = path.join(directory, 'preview.png');
        await fs.writeFile(png, await renderArtworkPreview(source, 'application/pdf', {page}));
        const preview = readPpm(execFileSync('convert', [png, '-depth', '8', 'ppm:-'],
          {maxBuffer: 12 * 1024 * 1024}), 2000);
        assertText(preview, `${fixture} preview page ${page}`, t);
      }
    });
    await t.test('prepared print text', async t => {
      const request = expressPrintRequest({}, {paper: 'a4', orientation: 'portrait',
        layout: 'fit_to_paper', sides: 'one', colourMode: 'auto'}, 'documents');
      const result = await renderExpressPrint(source, {detectedContentType: 'application/pdf'}, request);
      assert.deepEqual(result.pages.map(item => item.page), [1, 2, 3]);
      const printed = path.join(directory, 'printed.pdf');
      await fs.writeFile(printed, result.bytes);
      for (const page of [1, 2, 3]) {
        assertText(await rasterPdf(printed, directory, page), `${fixture} print page ${page}`, t);
      }
    });
  });
}

test('all standard 14 font faces render visible text without embedded fonts', async t => {
  const directory = await workspace(t);
  const source = path.join(fixtures, 'standard14.pdf');
  const fonts = execFileSync('pdffonts', [source], {encoding: 'utf8'});
  assert.equal(fonts.split('\n').filter(line => /Type 1/.test(line) && /\bno\s+no\s+no\b/.test(line)).length, 14);
  const raster = await rasterPdf(source, directory, 1);
  for (let row = 0; row < 14; row++) {
    const top = (42 + row * 48) / 841.89;
    const count = nonwhitePixels(raster, top, top + 30 / 841.89);
    assert.ok(count > 500, `standard font row ${row + 1} has no text (${count} pixels)`);
  }
});

test('embedded font raster pixels are unchanged when installed fallback fonts are unavailable', async t => {
  const directory = await workspace(t);
  const config = path.join(directory, 'fonts.conf');
  await fs.writeFile(config, '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig></fontconfig>');
  const source = path.join(fixtures, 'embedded.pdf');
  for (const page of [1, 2, 3]) {
    const normal = await rasterPdf(source, directory, page);
    const isolated = await rasterPdf(source, directory, page, {...process.env, FONTCONFIG_FILE: config});
    assert.deepEqual(isolated, normal, `embedded font page ${page} depends on installed substitutes`);
  }
});

// The image owns these aliases; host fontconfig distributions may differ.
test('production PDF aliases select metric-compatible URW faces and retain DejaVu fallback',
  {skip: process.env.GRIDGO_ASSERT_PDF_FONT_ALIASES !== '1'}, () => {
    for (const [requested, family] of [
      ['Helvetica', 'Nimbus Sans'], ['Arial', 'Nimbus Sans'],
      ['Times', 'Nimbus Roman'], ['Times New Roman', 'Nimbus Roman'],
      ['Courier', 'Nimbus Mono PS'],
      ['Symbol', 'Standard Symbols PS'], ['ZapfDingbats', 'D050000L'],
    ]) {
      for (const style of family.startsWith('Nimbus') ? ['', ':bold', ':italic', ':bold:italic'] : ['']) {
        const query = requested + style;
        const actual = execFileSync('fc-match', ['-f', '%{family}', query], {encoding: 'utf8'});
        assert.equal(actual, family, query);
        // Compare the actual face, not just the family, to catch lost bold/slant.
        assert.equal(execFileSync('fc-match', ['-f', '%{file}', query], {encoding: 'utf8'}),
          execFileSync('fc-match', ['-f', '%{file}', family + style], {encoding: 'utf8'}), query);
      }
    }
    for (const fallback of ['sans-serif', 'GRIDGO-missing-font']) {
      assert.equal(execFileSync('fc-match', ['-f', '%{family}', fallback], {encoding: 'utf8'}), 'DejaVu Sans');
    }
  });

test('non-embedded Helvetica layout matches an isolated metric-compatible URW render', async t => {
  const directory = await workspace(t);
  // Select only Nimbus Sans font files for the reference, bypassing system aliases.
  const fontFiles = [...new Set(execFileSync('fc-list', ['-f', '%{file}\n', ':family=Nimbus Sans'],
    {encoding: 'utf8'}).trim().split('\n').filter(Boolean))];
  assert.ok(fontFiles.length >= 4, 'the URW reference needs regular, bold and italic faces');
  const fonts = path.join(directory, 'fonts');
  await fs.mkdir(fonts);
  for (const file of fontFiles) await fs.copyFile(file, path.join(fonts, path.basename(file)));
  const config = path.join(directory, 'fonts.conf');
  await fs.writeFile(config, `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig><dir>${fonts}</dir><cachedir>${directory}/cache</cachedir>
<alias binding="strong"><family>Helvetica</family><prefer><family>Nimbus Sans</family></prefer></alias>
</fontconfig>`);
  const source = path.join(fixtures, 'standard.pdf');
  for (const page of [1, 2, 3]) {
    const normal = await rasterPdf(source, directory, page);
    const reference = await rasterPdf(source, directory, page, {...process.env, FONTCONFIG_FILE: config});
    assert.equal(normal.width, reference.width);
    assert.equal(normal.height, reference.height);
    assert.ok(normal.pixels.equals(reference.pixels), `Helvetica page ${page} differs from URW reference metrics`);
  }
});
