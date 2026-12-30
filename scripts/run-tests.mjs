import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
// The test files share one isolated PostgreSQL database, so by default they run
// one at a time. --lanes=N runs N at once, each lane in its own clone of that
// database (scripts/run-tests-lanes.mjs).
// Accept Jest-style worker caps used by the fleet, never exceed the given cap.
const args = process.argv.slice(2);
const cap = args.find(value => value.startsWith('--maxWorkers='));
if (cap && (!/^--maxWorkers=[1-9]\d*$/.test(cap))) throw new Error('maxWorkers must be a positive integer');
const lanesArg = args.find(value => value.startsWith('--lanes='));
if (lanesArg && (!/^--lanes=[1-9]\d*$/.test(lanesArg))) throw new Error('lanes must be a positive integer');
const lanes = Math.min(Number(lanesArg?.slice('--lanes='.length) || 1), Number(cap?.slice('--maxWorkers='.length) || Infinity));
const files = args.filter(value => value !== cap && value !== lanesArg);
const allTestFiles = async () => (await readdir('tests')).filter(name => name.endsWith('.test.js')).sort().map(name => `tests/${name}`);
// Log each file's start and finish to stderr (scripts/run-tests-progress.mjs)
// so the last started file names a stuck one when CI times the job out. The
// caller's reporters, or Node's default, still write the suite output; Node
// pairs reporters with destinations in order, so ours goes first.
const callerReporters = files.filter(value => /^--test-reporter(=|$)/.test(value)).length;
const callerDestinations = files.filter(value => /^--test-reporter-destination(=|$)/.test(value)).length;
// Node's own default: spec from Node 23, before that spec only on a terminal.
const defaultReporter = Number(process.versions.node.split('.')[0]) >= 23 || process.stdout.isTTY ? 'spec' : 'tap';
// Located from this script, so the command also works from another folder; its
// name stays outside Node's test-file patterns.
const progressReporter = fileURLToPath(new URL('./run-tests-progress.mjs', import.meta.url));
const reporters = [`--test-reporter=${progressReporter}`, '--test-reporter-destination=stdout',
  ...(callerReporters ? [] : [`--test-reporter=${defaultReporter}`, '--test-reporter-destination=stdout']),
  ...(callerReporters && !callerDestinations ? Array(callerReporters).fill('--test-reporter-destination=stdout') : [])];
const nodeArgs = ['--test', '--test-concurrency=1', ...reporters];
if (lanes > 1) {
  if (files.some(value => /^--test-reporter-destination(=(?!stdout$|stderr$)|$)/.test(value))) throw new Error('--lanes writes every report to stdout or stderr');
  const options = files.filter(value => value.startsWith('-')), named = files.filter(value => !value.startsWith('-'));
  const { runInLanes } = await import('./run-tests-lanes.mjs');
  const result = await runInLanes({ files: named.length ? named : await allTestFiles(), nodeArgs: [...nodeArgs, ...options], lanes });
  if (typeof result === 'string') process.kill(process.pid, result); else process.exitCode = result;
} else {
  const child = spawn(process.execPath,[...nodeArgs,...(files.length ? files : await allTestFiles())],{stdio:'inherit',env:process.env});
  child.on('exit',(code,signal)=>{if(signal) process.kill(process.pid,signal); else process.exitCode=code ?? 1;});
}
