import { writeSync } from 'node:fs';
import { relative } from 'node:path';
// Writes one stderr line when each test file starts and one when it finishes,
// and the five slowest files at the end. If CI times a stuck run out, the last
// "started" line without its "finished" line names the file. It never stops
// a test and prints nothing to the suite's own output. In a test lane it names
// the lane and tells scripts/run-tests-lanes.mjs the file's totals, or that the
// file is stuck; that script stops a stuck file and prints the summary.
const idleMinutes = Number(process.env.TEST_FILE_IDLE_MINUTES) > 0 ? Number(process.env.TEST_FILE_IDLE_MINUTES) : 15;
const line = text => { try { writeSync(2, `[run-tests] ${text}\n`); } catch {} };
const lane = process.send && process.env.TEST_LANE;
const laneLabel = lane ? (lane === 'alone' ? ' (alone)' : ` (lane ${lane})`) : '';
const seconds = ms => `${(ms / 1000).toFixed(1)}s`;

export default async function* progress(source) {
  const durations = [], counts = {};
  let current = null;
  // Warns only: unreferenced, so it never keeps the runner alive or changes its exit.
  const idle = setInterval(() => {
    if (current && !current.warned && Date.now() - current.progressAt > idleMinutes * 60_000) {
      current.warned = true;
      line(`no test event from ${current.file} for ${idleMinutes} min; last finished test: ${current.lastTest ? `"${current.lastTest}"` : 'none'}`);
      if (lane) process.send({ stuck: `stopped after ${idleMinutes} min without a test event` });
    }
  }, Math.min(10_000, idleMinutes * 60_000)).unref();
  for await (const { type, data } of source) {
    if (!data?.file) {
      // Node ends a run with its totals: "tests 12", "pass 12", ...
      const [, name, value] = type === 'test:diagnostic' && /^(\w+) (\d+)$/.exec(data.message) || [];
      if (name) counts[name] = Number(value);
      continue;
    }
    const file = relative('.', data.file), now = Date.now();
    // The runner wraps each file in a top-level test named after its path.
    const fileLevel = data.nesting === 0 && typeof data.name === 'string' && relative('.', data.name) === file;
    if (fileLevel && type === 'test:dequeue') {
      current = { file, startedAt: now, progressAt: now, lastTest: null, warned: false };
      line(`started ${file}${laneLabel}`);
    } else if (fileLevel && type === 'test:complete') {
      const started = current?.file === file ? current.startedAt : now;
      durations.push([file, now - started]);
      line(`finished ${file} in ${seconds(now - started)}${laneLabel}`);
      current = null;
    } else if (current?.file === file) {
      current.progressAt = now; current.warned = false;
      if (type === 'test:pass' || type === 'test:fail') current.lastTest = data.name;
    }
  }
  clearInterval(idle);
  if (lane) { process.send({ counts }); return; }
  const slowest = durations.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([file, ms]) => `${file} ${seconds(ms)}`);
  if (slowest.length) line(`slowest files: ${slowest.join(', ')}`);
}
