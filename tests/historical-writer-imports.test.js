import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// supplier-transfer-safety-postgres.test.js runs this release's writer beside
// today's other modules. They may import from operational-model.js only names
// that release already had. This loads the same mix without a database.
const WRITER = 'c5f55db680e5d35ad6904d5526ace6710c960e92';
const REPLACED = ['postgres-store.js', 'operational-model.js'];

test('the historical payout writer loads beside the current receipt modules', () => {
  const hook = `import { registerHooks } from 'node:module';
    import { execFileSync } from 'node:child_process';
    registerHooks({ load(url, context, next) {
      const name = ${JSON.stringify(REPLACED)}.find(file => url.endsWith('/src/' + file));
      return name ? { format: 'module', shortCircuit: true,
        source: execFileSync('git', ['show', '${WRITER}:src/' + name], { encoding: 'utf8' }) } : next(url, context);
    } });`;
  const script = `const store = await import('./src/postgres-store.js');
    const model = await import('./src/operational-model.js');
    await import('./src/acknowledgement-receipts.js');
    if (typeof store.saveStore !== 'function' || typeof model.releaseMilestone !== 'function') throw new Error('writer missing');
    if ('lineProductSelection' in model) throw new Error('the historical writer was not loaded');
    console.log('loaded');`;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`,
    '--input-type=module', '-e', script], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /loaded/);
});
