import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { designPreview, validateDesignPreview } from '../src/design-preview.js';
import { setDesignTester } from '../src/design-preview-cli.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const policy = {enabled: true, client: {android: 1300, ios: 81}, supplier: {android: 812, ios: 22}};
const access = minimumBuilds => ({enabled: true, minimumBuilds});
const roster = (db, id, mode) => setDesignTester([id, mode, '--reason', 'Check access'], db);

test('preview policy accepts only explicit flags and complete per-app limits', () => {
  for (const broken of [null, {}, [], false, {enabled: 1}, {...policy, users: ['client']},
    {...policy, client: {ios: 5}}, {...policy, supplier: {ios: '22', android: 1}},
    {...policy, client: {ios: -1, android: 1}}, {...policy, rider: policy.client},
    {...policy, supplier: {ios: 1, android: 1.5}}, {...policy, supplier: null}]) {
    assert.throws(() => validateDesignPreview(broken), {code: 'invalid_design_preview'});
  }
  assert.deepEqual(validateDesignPreview({enabled: false}), {enabled: false});
});

test('private opt-in follows each active identity and the live policy on every request', {skip: !process.env.DATABASE_URL}, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.shopMemberships.push({shopId:'supplier', userId:'other', role:'staff', status:'active', createdAt:AT, updatedAt:AT});
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(AT));
  const read = async (id, path='/auth/me', headers={}) => {
    const result = await api(id, 'GET', path, null, {headers});
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.match(result.headers.get('cache-control'), /no-store/);
    return result.body.user.designPreview;
  };
  const settings = async actor => (await api(actor, 'GET', '/settings')).body;
  const update = async (actor, designPreview) => api(actor, 'PATCH', '/settings',
    {expectedVersion: (await settings('admin')).version, reason: 'Preview rollout', designPreview});
  assert.equal(await read('client'), undefined);
  assert.equal((await update('ops', policy)).status, 403);
  assert.equal((await update('admin', {...policy, enabled: 'true'})).status, 400);
  await assert.rejects(roster(db, 'missing', '--on'));
  await assert.rejects(setDesignTester(['client','--on'],db));
  const orderRows = async () => (await db.query('SELECT id, xmin::text AS revision FROM orders ORDER BY id')).rows;
  const untouched = await orderRows();
  assert.deepEqual(await roster(db, 'client', '--on'), {changed: true, enabled: true});
  assert.deepEqual(await orderRows(), untouched);
  assert.deepEqual(await roster(db, 'client', '--on'), {changed: false, enabled: true});
  assert.equal(await read('client'), undefined);
  const change = await update('admin', policy);
  assert.equal(change.status, 200, JSON.stringify(change.body));
  assert.deepEqual((await settings('admin')).settings.designPreview, policy);
  for (const role of ['client','ops','supplier','rider']) {
    assert.equal((await settings(role)).settings.designPreview, undefined);
  }
  assert.deepEqual(await read('client'), access(policy.client));
  assert.deepEqual(await read('client','/auth/me/client'), access(policy.client));
  assert.equal(await read('client','/auth/me',{'X-GRIDGO-Role':'rider'}), undefined);
  assert.equal(await read('other','/auth/me',{'X-GRIDGO-App':'client/1.0.1+1','X-GRIDGO-Preview':'true'}), undefined);
  assert.equal(await read('admin'), undefined);
  for (const [id, role] of [['supplier','supplier'],['rider','rider'],['ops','ops'],['admin','admin']]) {
    await roster(db, id, '--on');
    const expected = access(policy[role] || {android:0, ios:0});
    assert.deepEqual(await read(id), expected);
    assert.deepEqual(await read(id,'/auth/me/'+role), expected);
  }
  assert.equal(await designPreview(db, {id:'client', accountStatus:'removed'},'client'), null);
  assert.equal((await update('admin', {enabled:false})).status, 200);
  assert.equal(await read('client'), undefined);
  await roster(db, 'client', '--off');
  assert.equal((await update('admin', policy)).status, 200);
  assert.equal(await read('client'), undefined);
  assert.deepEqual(await read('supplier'), access(policy.supplier));
  const headers = {'X-GRIDGO-Role':'supplier', 'X-GRIDGO-Shop-Id':'supplier'};
  assert.equal(await read('other','/auth/me',headers), undefined);
  await roster(db,'other','--on');
  for (const path of ['/auth/me','/auth/me/supplier']) {
    assert.deepEqual(await read('other',path,headers), access(policy.supplier));
  }
  const pin = await api('supplier','POST','/me/shop-team/pin-staff',{name:'Worker',pin:'1234'},{headers});
  assert.equal(pin.status,201,JSON.stringify(pin.body));
  const picked = await api('supplier','POST','/me/shop-team/working/select',{pinStaffId:pin.body.member.id,pin:'1234'},{headers});
  assert.equal(picked.status,200);
  for (const path of ['/auth/me','/auth/me/supplier']) {
    assert.equal(await read('supplier',path,{...headers,'X-GRIDGO-Worker-Token':picked.body.token}), undefined);
  }
  for (const status of ['suspended','removed']) {
    const held = await api('admin','PATCH','/users/rider/account',{status,reason:'Check held accounts'});
    assert.equal(held.status,200,JSON.stringify(held.body));
    assert.equal(await read('rider'), undefined);
    assert.equal(await read('rider','/auth/me/rider'), undefined);
    await assert.rejects(roster(db,'rider','--on'));
  }
  const persisted = await loadStore(db);
  assert.ok(persisted.users.every(user=>!Object.hasOwn(user,'designPreview')));
  const audit = persisted.auditLog.filter(row=>row.action==='design_preview.access' && row.entityId==='client');
  assert.deepEqual(audit.map(row=>row.after.enabled).sort(), [false,true]);
});
