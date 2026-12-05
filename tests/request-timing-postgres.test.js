import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { setupSaveParity, saveParityApi } from './fixtures/save-parity.js';

test('HTTP requests correlate response and log timings without logging input', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  let log = '';
  const api = await saveParityApi(t, false, { env: { CORS_ALLOWED_ORIGINS: 'http://localhost:19006' }, onOutput: output => { log += output; } });
  const requestId = '61bc8060-4769-4f40-911b-075c43684ebd';
  const origin = 'http://localhost:19006';
  const response = await api('client', 'PATCH', '/me?url=https://private.invalid/signed', {
    expectedVersion: 1, name: 'Private profile value',
  }, { headers: { 'X-Request-Id': requestId, Origin: origin } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Request-Id'), requestId);
  const exposedHeaders = response.headers.get('Access-Control-Expose-Headers')
    .split(',').map(header => header.trim().toLowerCase());
  for (const header of ['x-request-id', 'server-timing', 'x-next-offset', 'date']) {
    assert.ok(exposedHeaders.includes(header), `Expected CORS to expose ${header}`);
  }
  assert.ok(Number.isFinite(Date.parse(response.headers.get('Date'))));
  const timing = response.headers.get('Server-Timing');
  for (const phase of ['auth', 'pool', 'lock', 'load', 'work', 'save', 'commit']) {
    assert.match(timing, new RegExp(`(?:^|, )${phase};dur=\\d+\\.\\d+`));
  }

  const unknown = await api(null, 'GET', '/private-path-value', null,
    { headers: { 'X-Request-Id': 'invalid.private.value' } });
  assert.match(unknown.headers.get('X-Request-Id'), /^[0-9a-f-]{36}$/);
  for (let attempt = 0; !log.includes(requestId) && attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.match(log, new RegExp(`PATCH /me 200 .*request_id=${requestId}.*commit=`));
  assert.doesNotMatch(log, /Private profile value|private\.invalid|clerk_client|private-path-value|invalid\.private\.value/);
});
