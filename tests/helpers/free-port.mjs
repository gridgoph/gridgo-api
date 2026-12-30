import net from 'node:net';
// A port for an API process a test is about to start. The probe is closed
// before that process listens, so files running at the same time could be handed
// the same port. Each test lane (scripts/run-tests-lanes.mjs) therefore takes
// ports from its own block, below the range the system uses for port 0.
const FIRST_PORT = 20_000, BLOCK = 1_000;
const lane = Number(process.env.TEST_LANE);
const probe = port => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => {
    const { port: found } = server.address();
    server.close(error => error ? reject(error) : resolve(found));
  });
});
let next = process.pid % BLOCK;
export async function freePort() {
  if (!(lane > 0)) return probe(0);
  for (let tried = 0; tried < BLOCK; tried++) {
    const port = FIRST_PORT + (lane - 1) * BLOCK + next;
    next = (next + 1) % BLOCK;
    try { return await probe(port); } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error(`no free port in the block of lane ${lane}`);
}
