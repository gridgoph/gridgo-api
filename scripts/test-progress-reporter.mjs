import { Socket } from 'node:net';
// Sends one JSON line per runner event that names a test file to the socket
// scripts/run-tests.mjs passes as fd 3, so its watchdog can tell which file is
// running and for how long. The TAP reporter still writes the suite output;
// this reporter prints nothing itself.
export default async function* progress(source) {
  const out = process.env.GRIDGO_TEST_PROGRESS_FD === '3' ? new Socket({ fd: 3, readable: false, writable: true }) : null;
  for await (const { type, data } of source) {
    if (!out || !data?.file || !['test:dequeue', 'test:complete', 'test:pass', 'test:fail'].includes(type)) continue;
    out.write(`${JSON.stringify({ type, file: data.file, name: data.name, nesting: data.nesting })}\n`);
  }
  out?.end();
}
