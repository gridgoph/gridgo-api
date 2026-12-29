import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { up } from '../migrations/1798569600000_permanent_shop_codes.js';
import { createDatabase } from '../src/database.js';
import { saveStore, loadStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { canonicalShopCode, isShopCodeRoute, scanLock } from '../src/shop-codes.js';
import { shopQrSvg, shopSignSvg } from '../src/shop-sign.js';
import { shopLink, shopQr } from '../src/shop-sign-qr.js';

const skip = !process.env.DATABASE_URL;
const at = '2026-10-05T03:00:00.000Z';
const mine = '/me/shop-code',
  desk = '/ops/shop-codes';
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};
async function setup(t) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(
    db,
    'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE',
  );
  const store = fixture({ additionalSuppliers: ['third'] });
  store.users.find((u) => u.id === 'third').reviewData = true;
  store.shopMemberships.push({
    shopId: 'supplier',
    userId: 'other',
    role: 'staff',
    status: 'active',
    createdAt: AT,
    updatedAt: AT,
  });
  store.settings.designPreview = { enabled: true };
  store.supplierProfiles[1].shop.lat += 0.01;
  await db.transaction(() => saveStore(db, store));
  await db.query(
    "INSERT INTO design_preview_accounts(user_id,enabled) SELECT id,true FROM users WHERE id <> 'rider'",
  );
  const api = await apiForTest(t, domainClockEnv(at));
  return { db, api };
}

test('manual codes accept only the printed shape and harmless typing variants', () => {
  for (const key of [' AB-0123 ', 'ab0123', 'Ab 0123']) assert.equal(canonicalShopCode(key), 'AB-0123');
  for (const key of ['AB-12', 'AB-12345', '💡-1234', 'AA--1234', 'link/AB-0123', null])
    assert.equal(canonicalShopCode(key), null);
  assert.throws(() => shopLink('AB-0000?extra=1'));
  assert.equal(isShopCodeRoute('/ops/shop-codes/signs.pdf/sign.pdf'), false);
  assert.equal(scanLock('/shop-codes/ab%200123/scan'), scanLock('/shop-codes/AB-0123/scan'));
  assert.notEqual(scanLock('/shop-codes/ab0123/scan'), scanLock('/shop-codes/AB-0124/scan'));
  assert.doesNotMatch(
    shopSignSvg({ code: 'AB-0123', shopName: '<script> & \u0000' }).toString(),
    /<script>|\u0000/,
  );
});

test('printed matrices match independent QR Model 2 level H reference vectors', () => {
  // Byte-mode link, version 5, mask 6, one byte per module in row-major order.
  // Generated independently with node-qrcode, without the artwork overlay.
  for (const [code, digest] of [
    ['AA-0000', 'd28013f7c612099381dc8d2f07fd88ce5a595cb63d9a660bfa5c408dfd99ea44'],
    ['GG-0123', '56450d17781e13b4f45f4e959be8b9f67d0a29461b749373108854540bd73c92'],
    ['ZZ-9999', '81df862577fe97db14e3d7fd3595f988dea060aab371a7eda89b5c2195f70e62'],
  ]) {
    const bytes = Buffer.from(shopQr(code).flat().map(Number));
    assert.equal(bytes.length, 37 * 37);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
  }
});

test('the migration assigns approved shops only, then grants a code on first approval', { skip }, async (t) => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const rollback = new Error('discard isolated migration fixture');
  await assert.rejects(
    db.transaction(async () => {
      await db.query(`
      CREATE SCHEMA shop_code_fixture;
      SET LOCAL search_path TO shop_code_fixture;
      CREATE TABLE users (id text PRIMARY KEY);
      CREATE TABLE approval_cases (user_id text,kind text,status text);
      INSERT INTO approval_cases VALUES ('a','supplier','approved'),('a','rider','approved'),
        ('b','supplier','pending'),('c','supplier','approved'),('d','supplier','suspended');
    `);
      const statements = [];
      up({ sql: (text) => statements.push(text) });
      for (const sql of statements) await db.query(sql);
      const codes = async () => (await db.query('SELECT shop_id,code FROM shop_codes ORDER BY shop_id')).rows;
      const first = await codes();
      assert.deepEqual(
        first.map((row) => row.shop_id),
        ['a', 'c'],
      );
      await db.query("UPDATE approval_cases SET status='approved' WHERE user_id IN ('a','b')");
      const all = await codes();
      assert.deepEqual(
        all.map((row) => row.shop_id),
        ['a', 'b', 'c'],
      );
      assert.deepEqual([all[0], all[2]], first);
      assert.equal(new Set(all.map((row) => row.code)).size, 3);
      throw rollback;
    }),
    (err) => err === rollback,
  );
});

test(
  'each approval creates one permanent code and the same QR survives rename, owner change and reapproval',
  { skip },
  async (t) => {
    const { db, api } = await setup(t);
    const { shopCode: original } = ok(await api('supplier', 'GET', mine));
    assert.match(original.code, /^[A-Z]{2}-\d{4}$/);
    assert.equal(original.url, 'https://gridgo.talasora.com/s/' + original.code);
    assert.equal(original.targetShopId, undefined);
    assert.deepEqual(original.stats, { scansThisWeek: 0, orders: 0, newUsers: 0 });
    const qr = ok(await api('supplier', 'GET', mine + '/qr.svg', null, { raw: true }));
    assert.equal(qr, shopQrSvg(original.code).toString());
    const ids = await db.query('SELECT DISTINCT code FROM shop_codes');
    assert.equal(ids.rows.length, 3);
    for (const sql of [
      "UPDATE shop_codes SET code='AA-9999' WHERE shop_id='supplier'",
      "UPDATE shop_codes SET shop_id='other' WHERE shop_id='supplier'",
      'DELETE FROM shop_codes',
      'TRUNCATE shop_codes CASCADE',
    ]) {
      await assert.rejects(db.query(sql), /permanent/);
    }
    const updated = await loadStore(db);
    const profile = updated.supplierProfiles.find((p) => p.userId === 'supplier');
    profile.shopName = 'Renamed counter';
    profile.shop.lat += 0.012;
    updated.shopMemberships.find((m) => m.userId === 'other').role = 'owner';
    updated.shopMemberships.find((m) => m.userId === 'supplier').role = 'staff';
    await db.transaction(() => saveStore(db, updated));
    const owner = { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } };
    const { shopCode: renewed } = ok(await api('other', 'GET', mine, null, owner));
    assert.equal(renewed.shopName, 'Renamed counter');
    assert.equal(renewed.url, original.url);
    ok(await api('supplier', 'GET', mine), 403);
    assert.equal(ok(await api('other', 'GET', mine + '/qr.svg', null, { ...owner, raw: true })), qr);
    const codePath = '/shop-codes/' + original.code;
    await db.query(
      "UPDATE approval_cases SET status='suspended',suspension_reason='Test hold' WHERE user_id='supplier' AND kind='supplier'",
    );
    assert.equal(ok(await api('client', 'GET', codePath)).status, 'unavailable');
    await db.query(
      "UPDATE approval_cases SET status='approved',suspension_reason=null WHERE user_id='supplier' AND kind='supplier'",
    );
    assert.equal(ok(await api('other', 'GET', mine, null, owner)).shopCode.code, original.code);
  },
);

test(
  'the server gates scans, sign files and changes, carries no private fields and logs the winning edits',
  { skip },
  async (t) => {
    const { db, api } = await setup(t);
    const { shopCode: row } = ok(await api('supplier', 'GET', mine));
    const target = desk + '/' + row.code;
    const path = '/shop-codes/' + row.code;
    ok(await api(null, 'GET', mine), 401);
    ok(await api('client', 'GET', mine), 403);
    ok(await api('supplier', 'GET', desk), 403);
    ok(await api('ops', 'PATCH', target, { expectedVersion: 1, paused: true, reason: 'Test' }), 403);
    ok(
      await api('other', 'GET', mine, null, {
        headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' },
      }),
      403,
    );
    assert.equal(
      ok(await api('rider', 'GET', desk, null, { headers: { 'X-GRIDGO-Preview': 'true' } }), 404).error,
      'not_found',
    );
    ok(await api(null, 'GET', path), 404);
    assert.equal(ok(await api('client', 'GET', '/shop-codes/invalid'), 404).error, 'shop_code_not_found');
    const page = ok(await api('client', 'GET', path.toLowerCase().replace(/-(?=\d{4}$)/, '')));
    assert.equal(page.status, 'open', JSON.stringify(page));
    assert.equal(page.shop.supplierId, 'supplier');
    assert.ok(page.shop.services[0].fromPriceMinor > 0);
    assert.doesNotMatch(
      JSON.stringify(page),
      /phone|address|lat"|lng"|email|contact|netMinor|supplierSubtotal|fileId|downloadUrl|payout|basePrice/i,
    );
    ok(await api('other', 'POST', path + '/scan', {}));
    ok(await api('other', 'POST', path + '/scan', {}));
    const list = ok(await api('ops', 'GET', desk)).shopCodes;
    assert.equal(list.length, 2);
    assert.deepEqual(list.find((x) => x.code === row.code).stats, { scansThisWeek: 2, orders: 0, newUsers: 1 });
    assert.equal((await api('ops', 'GET', desk)).headers.get('cache-control'), 'private, no-store');
    const hiddenCode = (await db.query("SELECT code FROM shop_codes WHERE shop_id='third'")).rows[0].code;
    ok(await api('client', 'GET', '/shop-codes/' + hiddenCode), 404);
    ok(await api('admin', 'GET', desk + '/' + hiddenCode + '/sign.pdf'), 404);
    for (const [actor, file] of [
      ['supplier', mine + '/sign.svg'],
      ['supplier', mine + '/sign.pdf'],
      ['admin', target + '/sign.pdf'],
      ['ops', desk + '/signs.pdf'],
    ]) {
      const data = await api(actor, 'GET', file, null, { stream: true });
      assert.equal(data.status, 200);
      assert.match(data.headers.get('cache-control'), /no-store/);
      const bytes = Buffer.from(await data.arrayBuffer());
      assert.ok(bytes.length > 1000);
      if (file.endsWith('.pdf')) assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
      else assert.match(bytes.toString(), /<svg.*Scan\..*Print\..*Done\./s);
    }
    for (const _ of [1, 2]) {
      const requested = ok(await api('supplier', 'POST', mine + '/sign', {})).shopCode;
      assert.equal(requested.signStatus, 'requested');
      assert.equal(requested.version, 2);
    }
    const edit = (changes) =>
      api('admin', 'PATCH', target, { expectedVersion: 2, reason: 'Test correction', ...changes });
    for (const changes of [
      { paused: 1 },
      { reason: ' ', paused: true },
      { targetShopId: 'missing' },
      { targetShopId: 'third' },
      { signStatus: 'lost' },
      { code: 'ZZ-5555' },
      { version: 9 },
      {},
    ])
      ok(await edit(changes), 400);
    const writes = await Promise.all([edit({ paused: true }), edit({ signStatus: 'printing' })]);
    assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409]);
    const paused = ok(await edit({ expectedVersion: 3, paused: true })).shopCode;
    const unavailable = ok(await api('client', 'GET', path));
    assert.equal(unavailable.status, 'unavailable');
    assert.equal(unavailable.nearest.supplierId, 'replacement');
    assert.ok(unavailable.nearest.distanceMeters > 0);
    const redirect = ok(
      await edit({ expectedVersion: paused.version, paused: false, targetShopId: 'replacement' }),
    ).shopCode;
    assert.equal(redirect.url, row.url);
    assert.equal(ok(await api('client', 'GET', path)).shop.supplierId, 'replacement');
    const audit = (await loadStore(db)).auditLog.filter((a) => a.entityType === 'shop_code');
    assert.equal(audit.filter((a) => a.action === 'shop_code.sign_requested').length, 1);
    assert.equal(audit.at(-1).after.targetShopId, 'replacement');
    assert.equal(audit.at(-1).reason, 'Test correction');
    await db.query("UPDATE users SET review_data=true WHERE id='replacement'");
    ok(await api('client', 'GET', path), 404);
    const redacted = ok(await api('admin', 'GET', target)).shopCode;
    assert.equal(redacted.targetShopId, null);
    assert.equal(redacted.targetShopName, null);
    await db.query("UPDATE users SET review_data=false WHERE id='replacement'");
    await db.query("UPDATE supplier_profiles SET visible_to_clients=false WHERE user_id='replacement'");
    assert.deepEqual(ok(await api('client', 'GET', path)), {
      code: row.code,
      status: 'unavailable',
      nearest: null,
    });
  },
);

test(
  'anonymous prices require explicit release and never expose review shops or accept invalid credentials',
  { skip },
  async (t) => {
    const { db, api } = await setup(t);
    const { shopCode } = ok(await api('supplier', 'GET', mine));
    const path = '/shop-codes/' + shopCode.code;
    const change = async (actor, value) =>
      api(actor, 'PATCH', '/settings', {
        shopSignPagesEnabled: value,
        expectedVersion: ok(await api('admin', 'GET', '/settings')).version,
        reason: 'Check anonymous release',
      });
    ok(await change('ops', true), 403);
    ok(await change('admin', 1), 400);
    ok(await change('admin', true));
    assert.deepEqual(ok(await api(null, 'POST', path + '/scan', {})), ok(await api('client', 'GET', path)));
    ok(await api(null, 'GET', path, null, { headers: { Authorization: 'Bearer invalid' } }), 401);
    const review = (await db.query("SELECT code FROM shop_codes WHERE shop_id='third'")).rows[0].code;
    ok(await api(null, 'GET', '/shop-codes/' + review), 404);
    assert.equal(ok(await api('supplier', 'GET', mine)).shopCode.stats.scansThisWeek, 1);
    ok(await change('admin', false));
    ok(await api(null, 'GET', path), 404);
    await db.query(
      "UPDATE design_preview_accounts SET enabled=false WHERE user_id IN ('supplier','client','admin')",
    );
    ok(await api('supplier', 'GET', mine + '/sign.svg'), 404);
    ok(await api('client', 'POST', path + '/scan', {}), 404);
    ok(await api('admin', 'GET', desk), 404);
  },
);

test(
  'an extended opening never overrides a closure, pause or missed-job hold for either counter',
  { skip },
  async (t) => {
    const { db, api } = await setup(t);
    const { shopCode } = ok(await api('supplier', 'GET', mine));
    const path = '/shop-codes/' + shopCode.code;
    const until = '2026-10-05T10:00:00.000Z';
    for (const [isClosed, availability] of [
      [true, {}],
      [false, { pausedUntil: until }],
      [false, { missedJobPause: { active: true } }],
    ]) {
      await db.query(
        "UPDATE supplier_profiles SET is_closed=$1, availability=$2 WHERE user_id IN ('supplier','replacement')",
        [isClosed, JSON.stringify({ openUntil: until, ...availability })],
      );
      const answer = ok(await api('client', 'GET', path));
      assert.equal(answer.status, 'unavailable');
      assert.equal(answer.nearest, null);
    }
  },
);

test(
  'redirected arrivals follow the destination, and review traffic stays in the original audience',
  { skip },
  async (t) => {
    const { db, api } = await setup(t);
    const { shopCode } = ok(await api('supplier', 'GET', mine));
    const path = '/shop-codes/' + shopCode.code + '/scan';
    ok(
      await api('admin', 'PATCH', desk + '/' + shopCode.code, {
        expectedVersion: 1,
        reason: 'Counter moved',
        targetShopId: 'replacement',
      }),
    );
    const destination = ok(await api('other', 'POST', path, {}));
    assert.equal(destination.shop.supplierId, 'replacement');
    const counts = async (actor) => ok(await api(actor, 'GET', mine)).shopCode.stats;
    assert.equal((await counts('supplier')).newUsers, 0);
    assert.equal((await counts('replacement')).newUsers, 1);
    assert.equal((await counts('supplier')).scansThisWeek, 1);
    await db.query("UPDATE users SET review_data=true WHERE id IN ('supplier','replacement','other')");
    for (const actor of ['supplier', 'replacement'])
      assert.deepEqual(await counts(actor), { scansThisWeek: 0, newUsers: 0, orders: 0 });
    ok(await api('other', 'POST', path, {}));
    assert.equal((await counts('supplier')).scansThisWeek, 1);
    await db.query("UPDATE users SET review_data=false WHERE id IN ('supplier','replacement','other')");
    assert.equal((await counts('supplier')).scansThisWeek, 1);
    assert.equal((await counts('replacement')).newUsers, 1);
  },
);
