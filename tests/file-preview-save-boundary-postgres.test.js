import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { setupSaveParity, saveParityApi, saveRows } from './fixtures/save-parity.js';
import { AT } from './fixtures/reschedule.js';

const skip = !process.env.DATABASE_URL;
const storageHandler = (req, res) => {
  if (req.method === 'PUT') { req.resume(); req.on('end', () => { res.writeHead(200, { ETag:'"fixture"' }); res.end(); }); }
  else if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Length':'100', ETag:'"fixture"' }); res.end(); }
  else if (req.method === 'GET') { res.writeHead(200, { 'Content-Length':'100' }); res.end(Buffer.alloc(100)); }
  else { res.writeHead(204); res.end(); }
};
async function invite(db) {
  await db.query(`INSERT INTO tester_invite_codes(client_id,code,created_at) VALUES('client','PREVIEWFIXTURE',$1)`, [AT]);
  await db.query(`INSERT INTO tester_invites(id,inviter_id,code,email,created_at,unmatched_reason)
    VALUES('preview_invite','client','PREVIEWFIXTURE','other@example.invalid',$1,'no_client_account')`, [AT]);
}

for (const mode of ['ready', 'failed']) {
  test(`preview ${mode} changes only the file and the upkeep timer retains unrelated audit and inbox`, { skip }, async t => {
    const db = createDatabase(process.env); t.after(() => db.close());
    await setupSaveParity(db);
    await invite(db);
    const before = await saveRows(db);
    let output = '';
    const api = await saveParityApi(t, false, {
      previewRender: mode, storageHandler, traceLoads: true, onOutput: chunk => { output += chunk; },
    });
    const response = await api('client', 'GET', '/files/art_a_active/preview-url');
    assert.equal(response.status, mode === 'ready' ? 200 : 503, JSON.stringify(response.body));
    assert.doesNotMatch(output, /benchmark_full_store_load/);
    const { files, ...unchanged } = await saveRows(db);
    const expected = { ...before };
    delete expected.files;
    assert.deepEqual(unchanged, expected);
    assert.equal(files.find(row => row.file_id === 'art_a_active').data.preview.status, mode);
    assert.equal((await db.query("SELECT client_id FROM tester_invites WHERE id='preview_invite'")).rows[0].client_id, null);

    let upkeepOutput = '';
    await saveParityApi(t, false, { timer: 'sweepSaveUpkeep', onOutput: chunk => { upkeepOutput += chunk; } });
    for (let i = 0; i < 100 && !upkeepOutput.includes('fixture_timer_completed'); i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.match(upkeepOutput, /fixture_timer_completed/);
    assert.equal((await db.query("SELECT client_id FROM tester_invites WHERE id='preview_invite'")).rows[0].client_id, 'other');
    assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_log WHERE action='tester_invite.joined'")).rows[0].n, 1);
    for (const userId of ['ops', 'admin']) {
      assert.ok((await db.query("SELECT 1 FROM notifications WHERE user_id=$1 AND type='tester_invite_joined'", [userId])).rowCount);
    }
  });
}

test('audited artwork downloads retain shared maintenance and roll back all metadata on audit failure', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  const snapshot = async () => ({ ...await saveRows(db),
    shopFileAccesses: (await db.query('SELECT * FROM shop_file_accesses ORDER BY job_id,shop_id,user_id,device_id,file_id,action')).rows });
  for (const failSql of [null,'INSERT INTO audit_log']) {
    await setupSaveParity(db); await invite(db);
    const before = await snapshot();
    let output = '';
    const api = await saveParityApi(t,false,{failSql,traceLoads:true,onOutput:chunk=>{output+=chunk;}});
    const response = await api('supplier','GET','/files/art_m_offer/download-url');
    assert.equal(response.status,failSql?500:200,JSON.stringify(response.body));
    assert.match(output,/benchmark_full_store_load/);
    if (failSql) assert.deepEqual(await snapshot(),before,'audit, inbox, file access and unrelated maintenance roll back together');
    else {
      assert.equal((await db.query("SELECT client_id FROM tester_invites WHERE id='preview_invite'")).rows[0].client_id,'other');
      for (const userId of ['ops','admin']) assert.ok((await db.query("SELECT 1 FROM notifications WHERE user_id=$1 AND type='tester_invite_joined'",[userId])).rowCount);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_log WHERE action='artwork.download_authorized'")).rows[0].n,1);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM shop_file_accesses WHERE file_id='art_m_offer' AND action='download_authorized'")).rows[0].n,1);
    }
  }
});
