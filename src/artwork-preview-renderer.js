import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DOCX_CONTENT_TYPE } from './docx.js';

export const PREVIEW_MAX_SOURCE = 64 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
export function previewError(code, status = 503) {
  const message = code === 'preview_word_not_available'
    ? 'Preview not available for Word files yet - open the original'
    : 'The artwork preview could not be loaded. Retry or open the original file.';
  return Object.assign(new Error(message), { code, status });
}

// No shell or user-selected executable/arguments. Kill only our own process
// group on timeout. Never inherit service secrets.
function run(command, args, directory, stage) {
  return new Promise((resolve, reject) => {
    const child = spawn('prlimit', ['--as=1073741824', '--cpu=20', `--fsize=${MAX_OUTPUT}`, '--nofile=128', '--', command, ...args], {
      cwd: directory, detached: true, stdio: 'ignore',
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8' },
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Child already exited. */ }
    }, 25_000);
    child.once('error', error => { clearTimeout(timer); reject(previewError(error.code === 'ENOENT' ? 'preview_renderer_unavailable' : `preview_${stage}_failed`)); });
    child.once('close', code => {
      clearTimeout(timer);
      if (timedOut) reject(previewError('preview_render_timeout'));
      else if (code !== 0) reject(previewError(`preview_${stage}_failed`));
      else resolve();
    });
  });
}

export async function renderArtworkPreview(source, type, {paperColour='white', page=1} = {}) {
  // Refuse Word before reading bytes or launching any interpreter, including
  // when this renderer is called directly rather than through the resolver.
  if (type === DOCX_CONTENT_TYPE) throw previewError('preview_word_not_available', 422);
  if (type !== 'application/pdf') throw previewError('preview_not_supported', 422);
  if (!Number.isSafeInteger(page) || page < 1 || page > 200) throw previewError('invalid_preview_page', 400);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-preview-'));
  try {
    const size = (await fs.stat(source)).size;
    if (!size || size > PREVIEW_MAX_SOURCE) throw previewError('preview_source_too_large', 422);
    const pdf = path.join(directory, 'source.pdf');
    await fs.copyFile(source, pdf);
    if(paperColour==='blue') {
      await run('pdftocairo',['-f',String(page),'-l',String(page),'-singlefile','-scale-to','1600','-png','-transp',pdf,path.join(directory,'transparent')],directory,'rasterization');
      // ImageMagick 7 HDRI needs this bounded cache for a 1600px RGBA preview.
      await run('convert',['-limit','memory','128MiB','-limit','map','128MiB','-limit','disk','0','-limit','thread','1',path.join(directory,'transparent.png'),'-background','#82b5e6','-alpha','remove','-alpha','off',path.join(directory,'page.png')],directory,'paper_preview');
    } else await run('pdftoppm', ['-f', String(page), '-l', String(page), '-singlefile', '-scale-to', '1600', '-png', pdf, path.join(directory, 'page')], directory, 'rasterization');
    const output = path.join(directory, 'page.png');
    const result = await fs.stat(output).catch(() => null);
    if (!result?.size || result.size > MAX_OUTPUT) throw previewError('preview_output_invalid');
    const bytes = await fs.readFile(output);
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw previewError('preview_output_invalid');
    return bytes;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
