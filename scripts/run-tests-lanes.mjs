import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD = fileURLToPath(new URL('./assert-test-database.mjs', import.meta.url));

/**
 * Files that share something outside their own database. They run one at a time
 * against the source database, after every lane has finished.
 */
export const ALONE = {
  'tests/account-deletion.test.js': 'gives the API 1.5 seconds to answer while the sign-in provider stalls, which needs the machine to itself',
  'tests/audit-postgres.test.js': 'creates and drops a database role, which belongs to the whole server',
  'tests/complete-store-cache-postgres.test.js': 'expects no other transaction on the server: the cache compares pg_current_snapshot(), which counts them all',
  'tests/express-docs-head-start-postgres.test.js': 'expects the upload folder .tmp/uploads to hold only its own files',
  'tests/run-tests-lanes.test.js': 'creates and drops databases on the server',
  'tests/upload-size-http.test.js': 'counts the files in the upload folder .tmp/uploads',
};

const COUNTS = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const note = text => process.stderr.write(`[run-tests] ${text}\n`);
const seconds = ms => `${(ms / 1000).toFixed(1)}s`;

function assertTestDatabase(url) {
  return new Promise((done, reject) => {
    spawn(process.execPath, [GUARD], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, DATABASE_URL: url } })
      .once('error', reject)
      .once('exit', code => code === 0 ? done() : reject(new Error('the database guard refused a test lane')));
  });
}

async function withServer(url, work) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
}

/**
 * Runs each file in its own `node --test`, `lanes` at a time. Every lane has its
 * own database in DATABASE_URL, cloned again from the migrated one before each
 * file, so a result never depends on which files the lane ran before.
 * Returns the exit code, or the signal that stopped the run.
 */
export async function runInLanes({ files, nodeArgs, lanes, databaseUrl = process.env.DATABASE_URL, alone = ALONE }) {
  const missing = files.filter(file => !existsSync(file));
  if (missing.length) throw new Error(`--lanes needs existing test files, not: ${missing.join(', ')}`);
  if (lanes > 12) throw new Error('--lanes allows at most 12: each lane has its own block of ports (tests/helpers/free-port.mjs)');
  if (!databaseUrl) throw new Error('--lanes needs DATABASE_URL');
  await assertTestDatabase(databaseUrl);

  const alonePaths = new Set(Object.keys(alone).map(file => resolve(ROOT, file)));
  const last = files.filter(file => alonePaths.has(resolve(file)));
  const queue = files.filter(file => !alonePaths.has(resolve(file)));
  const running = new Set(), clones = [], results = [];
  const startedAt = Date.now();
  let stopped = null;

  // Each file leads its own process group, so stopping it also stops the API
  // processes it started.
  const kill = (signal, children = running) => { for (const child of children) try { process.kill(-child.pid, signal); } catch {} };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const stop = signal => {
    if (stopped) return;
    stopped = signal;
    note(`stopping on ${signal}`);
    kill('SIGTERM');
    setTimeout(() => kill('SIGKILL'), 3000).unref();
  };
  for (const signal of signals) process.on(signal, stop);

  const runFile = (file, lane, url) => new Promise(done => {
    const began = Date.now(), output = [];
    let counts = null, stuck = null;
    const child = spawn(process.execPath, [...nodeArgs, file], {
      detached: true,
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      env: { ...process.env, TEST_LANE: String(lane), DATABASE_URL: url, TEST_DATABASE_URL: url },
    });
    const finish = (code, signal, error) => {
      if (!running.delete(child)) return;
      const passed = !stuck && code === 0 && COUNTS.every(name => Number.isInteger(counts?.[name])) && !counts.fail && !counts.cancelled;
      process.stdout.write(Buffer.concat(output));
      if (!passed) note(`failed ${file}: ${error?.message || stuck || (signal ? `stopped by ${signal}` : `exit code ${code}${counts ? '' : ', no totals reported'}`)}`);
      results.push({ file, passed, counts, ms: Date.now() - began });
      done();
    };
    running.add(child);
    child.stdout.on('data', chunk => output.push(chunk));
    child.on('message', message => {
      if (message.counts) counts = message.counts;
      if (!message.stuck) return;
      // Its output is printed when it ends, so a stuck file must end to show what went wrong.
      stuck = message.stuck;
      kill('SIGTERM', [child]);
      setTimeout(() => kill('SIGKILL', [child]), 3000).unref();
    });
    child.once('error', error => finish(null, null, error));
    child.once('close', (code, signal) => finish(code, signal));
  });

  try {
    if (queue.length) {
      const run = randomBytes(4).toString('hex');
      await withServer(databaseUrl, async client => {
        const { rows: [{ name: source }] } = await client.query('SELECT current_database() AS name');
        for (let lane = 1; lane <= Math.min(lanes, queue.length); lane++) {
          const url = new URL(databaseUrl), name = `gridgo_test_lane${lane}_${run}`;
          url.pathname = `/${name}`;
          await assertTestDatabase(url.href);
          clones.push({ name, url: url.href });
        }
        note(`${queue.length} files in ${clones.length} lanes, then ${last.length} alone`);
        // One connection makes every clone: a second one to the source would block them.
        const ended = await Promise.allSettled(clones.map(async ({ name, url }, index) => {
          while (queue.length && !stopped) {
            const file = queue.shift();
            await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            await client.query(`CREATE DATABASE ${name} TEMPLATE ${pg.escapeIdentifier(source)}`);
            if (!stopped) await runFile(file, index + 1, url);
          }
        }));
        const broken = ended.find(lane => lane.status === 'rejected');
        if (broken) throw broken.reason;
      });
    }
    for (const file of last) if (!stopped) await runFile(file, 'alone', databaseUrl);
  } finally {
    if (clones.length) await withServer(databaseUrl, async client => {
      for (const { name } of clones) await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }).catch(error => note(`could not drop ${clones.map(clone => clone.name).join(', ')}: ${error.message}`));
    for (const signal of signals) process.off(signal, stop);
  }

  const failed = results.filter(result => !result.passed);
  const total = name => results.reduce((sum, { counts }) => sum + (counts?.[name] || 0), 0);
  const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5).map(({ file, ms }) => `${file} ${seconds(ms)}`);
  if (slowest.length) note(`slowest files: ${slowest.join(', ')}`);
  if (failed.length) note(`failed files: ${failed.map(({ file }) => file).join(', ')}`);
  note(`total: ${results.length} of ${files.length} files, ${COUNTS.map(name => `${name} ${total(name)}`).join(', ')}, in ${seconds(Date.now() - startedAt)}`);
  await new Promise(done => process.stdout.write('', done));
  return stopped || (failed.length || results.length !== files.length ? 1 : 0);
}
