import crypto from 'node:crypto';
import http from 'node:http';
import { freePort } from '../helpers/free-port.mjs';
import { afterStartup } from '../helpers/startup-work.mjs';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { id } from './reschedule.js';
const DATABASE_URL = process.env.DATABASE_URL;
const ISSUER = 'https://reschedule-tests.clerk.accounts.dev';
const PARTY = 'http://localhost:19006';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
function token(key, extra = {}) {
  const seconds = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'reschedule-test' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: ISSUER, sub: `clerk_${key}`, sid: `session_${key}`, azp: PARTY,
    iat: seconds - 5, nbf: seconds - 5, exp: seconds + 300, ...extra })).toString('base64url');
  const input = `${head}.${payload}`;
  return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
// Freeze domain dates in the child without changing JWT expiry or network timers.
export function domainClockEnv(at) {
  const clock = `const NativeDate = Date; globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [${Date.parse(at)}])); }
  };`;
  return { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=data:text/javascript,${encodeURIComponent(clock)}` };
}
// `startupWork: false` is for an API whose start-up work the test removed, or must run beside.
export async function apiForTest(t, env = {}, { storageHandler, onOutput, startupWork = true } = {}) {
  const storage = http.createServer(storageHandler || ((req, res) => {
    if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Length': '100', 'Content-Type': 'image/png', ETag: 'test' }); res.end(); }
    else if (req.method === 'DELETE') { res.writeHead(204); res.end(); }
    else { res.writeHead(404); res.end(); }
  }));
  await new Promise((resolve) => storage.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => storage.close(resolve)));
  const storageUrl = `http://127.0.0.1:${storage.address().port}`;
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, DATABASE_URL,
    CLERK_SECRET_KEY: 'test-only', CLERK_ISSUER: ISSUER, CLERK_AUTHORIZED_PARTIES: PARTY,
    CLERK_JWT_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
    HOST: '127.0.0.1', PORT: String(port), MINIO_ENDPOINT: storageUrl, MINIO_PUBLIC_URL: storageUrl,
    MINIO_ACCESS_KEY: 'reschedule-test', MINIO_SECRET_KEY: 'reschedule-test-secret', MINIO_BUCKET: 'reschedule-test',
    GRIDGO_LIFECYCLE_INTERVAL_MS: '3600000', GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS: '0',
    ...env,
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (data) => { output += data; onOutput?.(String(data)); }); child.stderr.on('data', (data) => { output += data; onOutput?.(String(data)); });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((resolve) => child.once('exit', resolve)); } });
  const origin = `http://127.0.0.1:${port}`;
  let healthy = false;
  // Importing the API can take longer than five seconds on a cold start.
  for (let n = 0; n < 800; n++) {
    if (child.exitCode !== null) throw new Error(output);
    try { if ((await fetch(`${origin}/health`)).ok) { healthy = true; break; } } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(healthy, output);
  if (startupWork) await afterStartup({ child, output: () => output });
  return async (key, method, path, body, opts = {}) => {
    // Uploads and tests of initialized file reads wait for boot recovery.
    // Other callers can exercise requests made while storage is initializing.
    if (opts.waitForStorage || (method === 'POST' && new URL(path, origin).pathname === '/files')) {
      for (let n = 0; n < 800 && !/MinIO ready:|MinIO unavailable;/.test(output); n++) {
        if (child.exitCode !== null) throw new Error(output);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.match(output, /MinIO ready:|MinIO unavailable;/);
    }
    const authorization = key ? { Authorization: `Bearer ${token(key, opts.claims)}` } : {};
    if (opts.sendRequest) return opts.sendRequest(origin, authorization);
    // A FormData body is an upload: fetch writes its own multipart boundary.
    const form = body instanceof FormData;
    const res = await fetch(`${origin}${path}`, { method, signal: opts.signal,
      headers: { ...authorization,
        ...(form ? {} : { 'Content-Type': 'application/json' }), 'Idempotency-Key': opts.key || id('httpkey'), ...opts.headers },
      ...(body ? { body: form ? body : JSON.stringify(body) } : {}) });
    if (opts.stream) return res;
    return { status: res.status, body: opts.raw ? await res.text() : await res.json(), headers: res.headers };
  };
}
