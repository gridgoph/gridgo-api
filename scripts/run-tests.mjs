import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { relative } from 'node:path';
// The test files share one isolated PostgreSQL database and must remain serial.
// Accept Jest-style worker caps used by the fleet, never exceed the given cap.
const args = process.argv.slice(2);
const cap = args.find(value => value.startsWith('--maxWorkers='));
if (cap && (!/^--maxWorkers=[1-9]\d*$/.test(cap))) throw new Error('maxWorkers must be a positive integer');
const files = args.filter(value => value !== cap);
const testFiles = files.length ? files : await (await import('node:fs/promises')).readdir('tests').then(names => names.filter(name => name.endsWith('.test.js')).sort().map(name => `tests/${name}`));

// Watchdog. A file that leaves a handle open (timer, pool, server, stream)
// after its tests pass keeps `node --test` waiting forever, and so does a wait
// without a timeout; --test-timeout catches neither. Stop the run with the
// file's name instead of letting CI sit until somebody cancels it.
const minutes = (name, fallback) => {
  const value = process.env[name] ?? String(fallback);
  if (!/^\d+(\.\d+)?$/.test(value) || Number(value) <= 0) throw new Error(`${name} must be a positive number of minutes`);
  return Number(value) * 60_000;
};
const fileLimit = minutes('TEST_FILE_TIMEOUT_MINUTES', 15);
const runLimit = minutes('TEST_RUN_TIMEOUT_MINUTES', 90);
const startedAt = Date.now();
const seconds = ms => `${Math.round(ms / 1000)}s`;

const child = spawn(process.execPath, ['--test', '--test-concurrency=1',
  '--test-reporter=tap', '--test-reporter-destination=stdout',
  '--test-reporter=./scripts/test-progress-reporter.mjs', '--test-reporter-destination=stdout',
  ...testFiles], { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: { ...process.env, GRIDGO_TEST_PROGRESS_FD: '3' }, detached: true });

const fileNames = new Set(testFiles.map(file => relative('.', file)));
const durations = [];
let current = null, stopping = null;
createInterface({ input: child.stdio[3] }).on('line', line => {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  const file = relative('.', event.file);
  const fileLevel = event.nesting === 0 && typeof event.name === 'string' && relative('.', event.name) === file && fileNames.has(file);
  if (fileLevel && event.type === 'test:dequeue') current = { file, startedAt: Date.now(), lastTest: null, lastTestAt: null };
  else if (fileLevel && event.type === 'test:complete') {
    if (current?.file === file) durations.push([file, Date.now() - current.startedAt]);
    current = null;
  } else if (!fileLevel && current?.file === file && ['test:pass', 'test:fail'].includes(event.type)) {
    current.lastTest = event.name; current.lastTestAt = Date.now();
  }
});

function stop(reason) {
  if (stopping) return;
  stopping = reason;
  console.error(`\n[run-tests] ${reason}`);
  if (current) {
    const now = Date.now();
    console.error(`[run-tests] Still running: ${current.file} for ${seconds(now - current.startedAt)}.`);
    console.error(current.lastTest
      ? `[run-tests] Its last finished test was "${current.lastTest}", ${seconds(now - current.lastTestAt)} ago. If that was its final test, an open handle (timer, pool, server, stream) is keeping the file alive.`
      : '[run-tests] None of its tests has finished yet: look for a wait without a timeout or a lock held by another connection.');
  }
  terminate('SIGTERM');
}

// The runner and every test-file process share this process group.
function terminate(signal) {
  try { process.kill(-child.pid, signal); } catch {}
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 10_000).unref();
}

const watchdog = setInterval(() => {
  const now = Date.now();
  if (now - startedAt > runLimit) stop(`The whole run exceeded TEST_RUN_TIMEOUT_MINUTES (${runLimit / 60_000} min).`);
  else if (current && now - current.startedAt > fileLimit) stop(`${current.file} exceeded TEST_FILE_TIMEOUT_MINUTES (${fileLimit / 60_000} min).`);
}, 5_000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  terminate(signal);
  process.exitCode = 1;
});

child.on('exit', (code, signal) => {
  clearInterval(watchdog);
  const slowest = durations.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([file, ms]) => `${file} ${seconds(ms)}`);
  if (slowest.length) console.error(`[run-tests] Slowest files: ${slowest.join(', ')}. Total ${seconds(Date.now() - startedAt)}.`);
  if (stopping) process.exitCode = 1;
  else if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
