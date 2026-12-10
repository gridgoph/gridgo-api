import { createDatabase } from './database.js';
import { createObjectStorage } from './object-storage.js';
import { backfillPhotoVariants } from './photo-variants.js';

function parseArgs(argv) {
  let dryRun = true;
  let modeSet = false;
  let limit = null;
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
      const raw = arg === '--limit' ? argv[++i] : arg.slice('--limit='.length);
      if (!/^[1-9]\d*$/.test(String(raw ?? ''))) throw new Error('--limit must be a positive integer.');
      limit = Number(raw);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, limit };
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`${error.message}\nUsage: npm run backfill:photo-variants -- [--dry-run|--execute] [--limit N]`);
  process.exit(1);
}

const database = createDatabase();
try {
  await database.assertReady();
  const storage = createObjectStorage(process.env);
  if (!options.dryRun) await storage.ensureBucket();
  const report = await backfillPhotoVariants({ database, storage, ...options });
  console.log(JSON.stringify(report, null, 2));
  if (report.failed > 0) process.exitCode = 1;
} finally {
  await database.close();
}
