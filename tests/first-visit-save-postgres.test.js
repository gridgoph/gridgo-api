import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { setupSaveParity, saveParityApi } from './fixtures/save-parity.js';

test('first visit preserves preference versions, guide missions and single-owner device moves',
  { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    const run = async full => {
      await setupSaveParity(db);
      const api = await saveParityApi(t, full);
      const answers = [];
      async function call(user, method, path, body, expected = 200) {
        const { status, body: answer } = await api(user, method, path, body);
        assert.equal(status, expected, JSON.stringify(answer));
        answers.push(answer);
        return answer;
      }
      const ranking = ['speed', 'cost', 'distance', 'quality'];
      await call('client', 'PUT', '/me/preferences', { ranking });
      await call('client', 'PUT', '/me/preferences', { ranking: ranking.reverse() });
      await call('client', 'PATCH', '/me/express-guide', { action: 'guide_completed' });
      await call('client', 'PATCH', '/me/express-guide', { action: 'file_added', fileId: 'absent' }, 404);
      const device = { token: 'shared-device', platform: 'android' };
      await call('other', 'POST', '/devices', device, 201);
      await call('other', 'POST', '/devices', { ...device, token: 'untouched' }, 201);
      assert.equal((await call('client', 'POST', '/devices', device)).reassigned, true);
      assert.equal((await call('client', 'POST', '/devices', device)).reassigned, false);
      const rows = {};
      for (const table of ['client_match_preferences', 'device_tokens', 'users']) {
        rows[table] = (await db.query('SELECT * FROM ' + table + ' ORDER BY 1,2')).rows;
      }
      return { answers, rows };
    };
    const original = await run(true);
    assert.deepEqual(await run(false), original);
  });
