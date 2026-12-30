import assert from 'node:assert/strict';
import test from 'node:test';
import { readParityEnv } from './fixtures/read-parity.js';

test('forcing a query plan keeps the isolated schema for both parity servers', t => {
  const { DATABASE_URL, PGOPTIONS } = process.env;
  t.after(() => {
    if (DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = DATABASE_URL;
    if (PGOPTIONS === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = PGOPTIONS;
  });
  const url = new URL('postgresql://localhost/gridgo_test');
  const options = (full, planner) =>
    new URL(readParityEnv(full, 0, { planner }).DATABASE_URL).searchParams.get('options');
  process.env.DATABASE_URL = url.href;
  process.env.PGOPTIONS = '-c search_path=isolated';
  assert.equal(options(true), null);
  assert.equal(options(false), '-c search_path=isolated -c enable_seqscan=off -c enable_bitmapscan=off -c jit=off');
  assert.equal(options(true, '-c jit=off'), '-c search_path=isolated -c jit=off');

  // Explicit URL options already take precedence over the environment.
  url.searchParams.set('options', '-c search_path=explicit -c lock_timeout=2000');
  process.env.DATABASE_URL = url.href;
  assert.equal(options(false, '-c jit=off'), '-c search_path=explicit -c lock_timeout=2000 -c jit=off');
  delete process.env.PGOPTIONS;
  process.env.DATABASE_URL = 'postgresql://localhost/gridgo_test';
  assert.equal(options(false, '-c jit=off'), '-c jit=off');
});
