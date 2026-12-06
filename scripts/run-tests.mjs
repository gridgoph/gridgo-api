import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { relative } from 'node:path';
import { constants } from 'node:os';
// The test files share one isolated PostgreSQL database and must remain serial.
// Accept Jest-style worker caps used by the fleet, never exceed the given cap.
const args = process.argv.slice(2);
const cap = args.find(value => value.startsWith('--maxWorkers='));
if (cap && (!/^--maxWorkers=[1-9]\d*$/.test(cap))) throw new Error('maxWorkers must be a positive integer');

// Every other argument goes to `node --test` unchanged, except reporters, which
// are paired with their destinations so the watchdog's reporter can be added.
const reporters = [], destinations = [], passthrough = [];
for (let i = 0; i < args.length; i++) {
  const value = args[i];
  if (value === cap) continue;
  const match = /^--test-reporter(-destination)?(?:=(.*))?$/.exec(value);
  if (!match) { passthrough.push(value); continue; }
  const option = match[2] ?? args[++i];
  if (option === undefined) throw new Error(`${value} needs a value`);
  (match[1] ? destinations : reporters).push(option);
}
if (!reporters.length) reporters.push(process.stdout.isTTY ? 'spec' : 'tap');
if (!destinations.length) destinations.push(...reporters.map(() => 'stdout'));
const testFiles = passthrough.some(value => !value.startsWith('-')) ? [] : await (await import('node:fs/promises')).readdir('tests')
  .then(names => names.filter(name => name.endsWith('.test.js')).sort().map(name => `tests/${name}`));

// Watchdog. A file that leaves a handle open (timer, pool, server, stream)
// after its tests pass keeps `node --test` waiting forever, and so does a wait
// without a timeout; --test-timeout catches neither. A file that reports no
// test event for TEST_FILE_IDLE_MINUTES is stopped with its name. The run as a
// whole has an absolute budget, TEST_RUN_TIMEOUT_MINUTES, which stops even a
// run that is still progressing.
const minutes = (name, fallback) => {
  const value = process.env[name] ?? String(fallback);
  if (!/^\d+(\.\d+)?$/.test(value) || Number(value) <= 0) throw new Error(`${name} must be a positive number of minutes`);
  return Number(value) * 60_000;
};
const idleLimit = minutes('TEST_FILE_IDLE_MINUTES', 15);
const runLimit = minutes('TEST_RUN_TIMEOUT_MINUTES', 120);
const startedAt = Date.now();
const seconds = ms => `${Math.round(ms / 1000)}s`;

const reporterArgs = [...reporters, './scripts/test-progress-reporter.mjs'].map(value => `--test-reporter=${value}`)
  .concat([...destinations, 'stdout'].map(value => `--test-reporter-destination=${value}`));
// Its own process group, so the runner, every test-file process and anything
// they start can be stopped together.
const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...reporterArgs, ...passthrough, ...testFiles],
  { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: { ...process.env, GRIDGO_TEST_PROGRESS_FD: '3' }, detached: true });

const durations = [];
let current = null, stopping = null, exitCode = null, killed = false;
createInterface({ input: child.stdio[3] }).on('line', line => {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  const file = relative('.', event.file);
  // The runner wraps each file in a top-level test named after its path, also
  // for files it found from a glob.
  const fileLevel = event.nesting === 0 && typeof event.name === 'string' && relative('.', event.name) === file;
  const now = Date.now();
  if (fileLevel && event.type === 'test:dequeue') current = { file, startedAt: now, progressAt: now, lastTest: null, lastTestAt: null };
  else if (fileLevel && event.type === 'test:complete') {
    if (current?.file === file) durations.push([file, now - current.startedAt]);
    current = null;
  } else if (current?.file === file) {
    current.progressAt = now;
    if (['test:pass', 'test:fail'].includes(event.type)) { current.lastTest = event.name; current.lastTestAt = now; }
  }
});

function report(reason, idle = false) {
  console.error(`\n[run-tests] ${reason}`);
  if (!current) return;
  const now = Date.now();
  console.error(`[run-tests] Still running: ${current.file} for ${seconds(now - current.startedAt)}, last test event ${seconds(now - current.progressAt)} ago.`);
  if (!idle) return;
  console.error(current.lastTest
    ? `[run-tests] Its last finished test was "${current.lastTest}", ${seconds(now - current.lastTestAt)} ago. If that was its final test, an open handle (timer, pool, server, stream) is keeping the file alive.`
    : '[run-tests] None of its tests has finished yet: look for a wait without a timeout or a lock held by another connection.');
}

const groupAlive = () => { try { process.kill(-child.pid, 0); return true; } catch { return false; } };
// Stays referenced until the whole group has exited or been sent SIGKILL, so
// this process cannot exit and leave a TERM-resistant descendant running.
function terminate(signal) {
  if (stopping) return;
  stopping = Date.now();
  try { process.kill(-child.pid, signal); } catch {}
  const reap = setInterval(() => {
    if (!groupAlive()) { clearInterval(reap); finish(); return; }
    if (!killed && Date.now() - stopping >= 10_000) {
      killed = true;
      console.error('[run-tests] Test processes ignored the signal for 10s; sending SIGKILL.');
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
  }, 250);
}

const watchdog = setInterval(() => {
  if (stopping) return;
  const now = Date.now();
  if (now - startedAt > runLimit) {
    exitCode = 1;
    report(`The run exceeded its absolute budget, TEST_RUN_TIMEOUT_MINUTES (${runLimit / 60_000} min), which applies even while tests progress.`);
    terminate('SIGTERM');
  } else if (current && now - current.progressAt > idleLimit) {
    exitCode = 1;
    report(`${current.file} reported no test event for TEST_FILE_IDLE_MINUTES (${idleLimit / 60_000} min).`, true);
    terminate('SIGTERM');
  }
}, 1_000);

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
  exitCode ??= 128 + constants.signals[signal];
  console.error(`\n[run-tests] Received ${signal}; stopping the test processes.`);
  terminate(signal);
});

let childExited = false, finished = false;
child.on('exit', (code, signal) => {
  childExited = true;
  exitCode ??= signal ? 128 + constants.signals[signal] : code ?? 1;
  // A descendant may outlive the runner; stop it rather than leave it behind.
  if (groupAlive()) terminate('SIGTERM');
  finish();
});

function finish() {
  if (finished || !childExited || groupAlive()) return;
  finished = true;
  clearInterval(watchdog);
  const slowest = durations.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([file, ms]) => `${file} ${seconds(ms)}`);
  if (slowest.length) console.error(`[run-tests] Slowest files: ${slowest.join(', ')}. Total ${seconds(Date.now() - startedAt)}.`);
  process.exit(exitCode);
}
