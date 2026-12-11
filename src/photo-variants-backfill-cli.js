import os from 'node:os';
import sharp from 'sharp';
import { createDatabase } from './database.js';
import { createObjectStorage } from './object-storage.js';
import { PHOTO_VARIANT_BACKFILL_BATCH_SIZE, backfillPhotoVariants } from './photo-variants.js';

const USAGE = 'Usage: npm run backfill:photo-variants -- [--dry-run|--execute] [--limit N] [--batch-size N] [--pause-ms N]';

function positiveInteger(raw, flag, { allowZero = false } = {}) {
  const pattern = allowZero ? /^\d+$/ : /^[1-9]\d*$/;
  if (!pattern.test(String(raw ?? ''))) {
    throw new Error(`${flag} must be a ${allowZero ? 'non-negative' : 'positive'} integer.`);
  }
  return Number(raw);
}

function parseArgs(argv) {
  let dryRun = true;
  let modeSet = false;
  let limit = null;
  let batchSize = PHOTO_VARIANT_BACKFILL_BATCH_SIZE;
  // A short breather between photos keeps the API responsive on a shared host.
  let pauseMs = 50;
  const valueOf = (arg, flag, i) => (arg === flag ? [argv[i + 1], i + 1] : [arg.slice(flag.length + 1), i]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      if (modeSet && !dryRun) throw new Error('Pass either --dry-run or --execute, not both.');
      dryRun = true;
      modeSet = true;
    } else if (arg === '--execute') {
      if (modeSet && dryRun) throw new Error('Pass either --dry-run or --execute, not both.');
      dryRun = false;
      modeSet = true;
    } else if (arg === '--limit' || arg.startsWith('--limit=')) {
      const [raw, next] = valueOf(arg, '--limit', i);
      limit = positiveInteger(raw, '--limit');
      i = next;
    } else if (arg === '--batch-size' || arg.startsWith('--batch-size=')) {
      const [raw, next] = valueOf(arg, '--batch-size', i);
      batchSize = positiveInteger(raw, '--batch-size');
      i = next;
    } else if (arg === '--pause-ms' || arg.startsWith('--pause-ms=')) {
      const [raw, next] = valueOf(arg, '--pause-ms', i);
      pauseMs = positiveInteger(raw, '--pause-ms', { allowZero: true });
      i = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, limit, batchSize, pauseMs };
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`${error.message}\n${USAGE}`);
  process.exit(1);
}

// Bounded CPU: one libvips thread, no libvips operation cache, and the lowest
// scheduling priority, so the API in the same container always wins the CPU.
sharp.concurrency(1);
sharp.cache(false);
try { os.setPriority(19); } catch { /* not permitted here: still one thread */ }

const database = createDatabase();
try {
  await database.assertReady();
  const storage = createObjectStorage(process.env);
  if (!options.dryRun) await storage.ensureBucket();
  const report = await backfillPhotoVariants({
    database,
    storage,
    ...options,
    onProgress: (progress) => console.error(JSON.stringify({ event: 'photo_variants_backfill_batch', ...progress })),
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.failed > 0) process.exitCode = 1;
} finally {
  await database.close();
}
