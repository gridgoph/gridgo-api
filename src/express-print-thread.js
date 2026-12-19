import { parentPort } from 'node:worker_threads';
import { renderExpressPrint, measureExpressPrint } from './express-print-renderer.js';
import { renderColourAnalysis } from './colour-renderer.js';

parentPort.on('message', async message => {
  const { id, mode, source, file, request, measuredPages } = message;
  try {
    if (mode === 'colour') {
      const pages = await renderColourAnalysis(source, file, request);
      parentPort.postMessage({ id, pages });
    } else if (mode === 'measure') {
      const result = await measureExpressPrint(source, file, request);
      parentPort.postMessage({ id, pages: result.pages, read: result.read ?? null, reused: result.reused ?? null });
    } else {
      const result = await renderExpressPrint(source, file, request, { measuredPages });
      parentPort.postMessage({ id, pages: result.pages, bytes: result.bytes }, [result.bytes.buffer]);
    }
  } catch (error) {
    const code = error?.code === 'colour_cache_miss'
      ? 'colour_cache_miss'
      : /^colour_[a-z_]+$/.test(error?.code || '') ? error.code : 'colour_print_worker_failed';
    parentPort.postMessage({ id, error: code });
  }
});
