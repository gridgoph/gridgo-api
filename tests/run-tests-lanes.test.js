import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { ALONE } from '../scripts/run-tests-lanes.mjs';

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;

async function onServer(work) {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
}
const laneDatabases = () => onServer(async client =>
  (await client.query("SELECT datname FROM pg_database WHERE datname LIKE 'gridgo\\_test\\_lane%' ORDER BY 1")).rows.map(row => row.datname));

/** A small source database holding one marker row, and a folder for throwaway test files. */
async function setup(t, files) {
  const name = `gridgo_test_source_${randomBytes(4).toString('hex')}`;
  const url = new URL(DATABASE_URL); url.pathname = `/${name}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gridgo-lanes-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await onServer(client => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  });
  await onServer(client => client.query(`CREATE DATABASE ${name} TEMPLATE template0`));
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  await client.query('CREATE TABLE marker AS SELECT 1 AS n');
  await client.end();
  const head = `import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
    import { spawn } from 'node:child_process'; import pg from ${JSON.stringify(import.meta.resolve('pg'))};
    const dir = ${JSON.stringify(dir)}; const wait = ms => new Promise(done => setTimeout(done, ms));
    const until = async check => { for (let n = 0; n < 400 && !check(); n++) await wait(25); assert.ok(check()); };\n`;
  const paths = [];
  for (const [file, body] of Object.entries(files)) {
    paths.push(path.join(dir, `${file}.test.mjs`));
    await writeFile(paths.at(-1), head + body);
  }
  return { name, url: url.href, dir, paths };
}

function start(args, url, extra = {}) {
  const env = { ...process.env, DATABASE_URL: url, ...extra };
  delete env.NODE_TEST_CONTEXT; // This is a suite of its own, not a part of the one running this file.
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { child, out: '', err: '' };
  child.stdout.on('data', chunk => { run.out += chunk; }); child.stderr.on('data', chunk => { run.err += chunk; });
  run.ended = once(child, 'close').then(([code, signal]) => ({ code, signal }));
  return run;
}

test('every file kept out of the lanes exists and says why', () => {
  for (const [file, reason] of Object.entries(ALONE)) assert.ok(existsSync(file) && reason.length > 20, file);
});

test('lanes run at once in their own clones, every file gets a fresh one, lone files run afterwards, and the totals cover every file', { skip }, async t => {
  // "one" and "two" finish only if they run at the same time.
  const record = `const rows = async change => { const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
    try { const { rows: [row] } = await c.query('SELECT current_database() AS db, (SELECT count(*)::int FROM marker) AS n'); await c.query(change); return row; } finally { await c.end(); } };
    const save = async file => { const row = await rows('INSERT INTO marker VALUES (2)'); assert.equal(row.n, 1); assert.equal(process.env.TEST_DATABASE_URL, process.env.DATABASE_URL);
      fs.writeFileSync(dir + '/' + file + '.json', JSON.stringify({ db: row.db, lane: process.env.TEST_LANE })); };\n`;
  const meet = (own, other) => `${record}test('meets ${other}', async () => { fs.writeFileSync(dir + '/${own}.here', ''); await until(() => fs.existsSync(dir + '/${other}.here')); await save('${own}'); });`;
  const { name, url, dir, paths } = await setup(t, {
    one: meet('one', 'two'), two: meet('two', 'one'),
    three: `${record}test('three', async () => { await wait(300); await save('three'); }); test('left out', { skip: true }, () => {});`,
    lone: `${record}test('lone', async () => { for (const file of ['one', 'two', 'three']) assert.ok(fs.existsSync(dir + '/' + file + '.json')); await save('lone'); });`,
  });
  const lone = paths.pop();
  const before = await laneDatabases();
  const reporter = path.resolve('scripts/run-tests-progress.mjs');
  const run = start(['--input-type=module', '-e', `import { runInLanes } from ${JSON.stringify(import.meta.resolve('../scripts/run-tests-lanes.mjs'))};
    process.exitCode = await runInLanes({ files: ${JSON.stringify([lone, ...paths])}, lanes: 2, alone: { ${JSON.stringify(lone)}: 'test' },
      nodeArgs: ['--test', '--test-reporter=${reporter}', '--test-reporter-destination=stdout', '--test-reporter=tap', '--test-reporter-destination=stdout'] });`], url);
  assert.deepEqual(await run.ended, { code: 0, signal: null }, run.err + run.out);
  const saved = {};
  for (const file of (await readdir(dir)).filter(file => file.endsWith('.json'))) saved[file.slice(0, -5)] = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['lone', 'one', 'three', 'two']);
  assert.notEqual(saved.one.db, saved.two.db);
  assert.deepEqual([saved.one.lane, saved.two.lane].sort(), ['1', '2']);
  assert.deepEqual(saved.lone, { db: name, lane: 'alone' });
  for (const file of ['one', 'two', 'three']) assert.match(saved[file].db, /^gridgo_test_lane[12]_/);
  assert.match(run.err, /\[run-tests\] started .*one\.test\.mjs \(lane 1\)/);
  assert.match(run.err, /\[run-tests\] finished .*lone\.test\.mjs in [\d.]+s \(alone\)/);
  assert.match(run.err, /total: 4 of 4 files, tests 5, suites 0, pass 4, fail 0, cancelled 0, skipped 1, todo 0/);
  // Each file's report is one block.
  assert.deepEqual(run.out.match(/^(TAP version 13|# tests \d+)$/gm), ['TAP version 13', '# tests 1', 'TAP version 13', '# tests 1', 'TAP version 13', '# tests 2', 'TAP version 13', '# tests 1']);
  assert.deepEqual(await laneDatabases(), before);
});

test('a failed test or a crashed file fails the run, and the other files still run', { skip }, async t => {
  const { url, paths } = await setup(t, {
    wrong: "test('wrong', () => assert.equal(1, 2));",
    crash: "test('fine', () => {}); process.on('exit', () => { process.exitCode = 3; });",
    right: "test('right', () => {});",
  });
  const before = await laneDatabases();
  const run = start(['scripts/run-tests.mjs', '--lanes=2', '--test-reporter=tap', ...paths], url);
  assert.deepEqual(await run.ended, { code: 1, signal: null }, run.err);
  assert.match(run.err, /failed files: .*wrong\.test\.mjs/);
  assert.match(run.err, /failed files: .*crash\.test\.mjs/);
  assert.doesNotMatch(run.err, /failed files: .*right\.test\.mjs/);
  assert.match(run.err, /total: 3 of 3 files/);
  assert.match(run.out, /^ok 1 - right/m);
  assert.deepEqual(await laneDatabases(), before);
});

test('a signal stops the files, the processes they started, and drops the clones', { skip }, async t => {
  const { url, dir, paths } = await setup(t, {
    stuck: "test('stuck', async () => { const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); fs.writeFileSync(dir + '/pid.tmp', String(helper.pid)); fs.renameSync(dir + '/pid.tmp', dir + '/pid'); await wait(60_000); });",
    other: "test('other', () => wait(60_000));",
    later: "test('later', () => fs.writeFileSync(dir + '/later', ''));",
  });
  const before = await laneDatabases();
  const run = start(['scripts/run-tests.mjs', '--lanes=2', ...paths], url);
  t.after(() => run.child.kill('SIGKILL'));
  for (let n = 0; n < 400 && !existsSync(path.join(dir, 'pid')); n++) await new Promise(done => setTimeout(done, 25));
  const helper = Number(await readFile(path.join(dir, 'pid'), 'utf8'));
  assert.equal((await laneDatabases()).length, before.length + 2);
  run.child.kill('SIGTERM');
  assert.deepEqual(await run.ended, { code: null, signal: 'SIGTERM' }, run.err);
  const alive = () => { try { return process.kill(helper, 0); } catch { return false; } };
  for (let n = 0; n < 200 && alive(); n++) await new Promise(done => setTimeout(done, 25));
  assert.equal(alive(), false, 'the process a test started is stopped too');
  assert.equal(existsSync(path.join(dir, 'later')), false);
  assert.deepEqual(await laneDatabases(), before);
});

test('a file that hangs after a failed cleanup is stopped, fails the run and still shows its error', { skip }, async t => {
  const { url, dir, paths } = await setup(t, {
    // A failed hook skips the hooks after it, so the helper lives on and keeps the file from ending.
    stuck: `test('stuck', async t => { t.after(() => { throw new Error('cleanup went wrong'); });
      const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] });
      fs.writeFileSync(dir + '/pid', String(helper.pid)); t.after(() => helper.kill()); });`,
    right: "test('right', () => {});",
  });
  const before = await laneDatabases();
  const run = start(['scripts/run-tests.mjs', '--lanes=2', '--test-reporter=tap', ...paths], url, { TEST_FILE_IDLE_MINUTES: '0.1' });
  t.after(() => run.child.kill('SIGTERM'));
  assert.deepEqual(await run.ended, { code: 1, signal: null }, run.err);
  assert.match(run.err, /failed .*stuck\.test\.mjs: stopped after 0\.1 min without a test event/);
  assert.match(run.err, /failed files: \S*stuck\.test\.mjs\n/);
  assert.match(run.err, /total: 2 of 2 files/);
  assert.match(run.out, /cleanup went wrong/);
  assert.throws(() => process.kill(Number(readFileSync(path.join(dir, 'pid'), 'utf8')), 0), { code: 'ESRCH' });
  assert.deepEqual(await laneDatabases(), before);
});

test('lanes refuse a database that is not a test database, and obey the worker cap', { skip }, async t => {
  const { url, paths } = await setup(t, { plain: "test('plain', () => assert.equal(process.env.TEST_LANE, undefined));" });
  const working = new URL(url); working.pathname = '/postgres';
  const refused = start(['scripts/run-tests.mjs', '--lanes=2', ...paths], working.href);
  assert.equal((await refused.ended).code, 1);
  assert.match(refused.err, /Refusing to run the test suite against "postgres"/);
  assert.doesNotMatch(refused.err, /started/);
  delete process.env.TEST_LANE;
  const capped = start(['scripts/run-tests.mjs', '--lanes=4', '--maxWorkers=1', ...paths], url);
  assert.deepEqual(await capped.ended, { code: 0, signal: null }, capped.err + capped.out);
  assert.doesNotMatch(capped.err, /\(lane| lanes/);
});
