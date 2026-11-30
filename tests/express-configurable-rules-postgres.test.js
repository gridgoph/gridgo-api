import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { expressCheckoutSettings } from '../src/express-checkout-rules.js';
import { leaderboardSettings } from '../src/shop-leaderboard.js';
import { serviceFeeMoney, expressFeeSchedule } from '../src/service-fee.js';
import { up as migrate } from '../migrations/1796034000000_express_configurable_rules.js';

const skip = !process.env.DATABASE_URL;
test('new Express controls require Super Admin, version and reason; partial updates persist and audit old/new values', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.settings.expressCheckout = expressCheckoutSettings(store.settings);
  store.settings.shopLeaderboard = leaderboardSettings(store.settings);
  await db.transaction(() => saveStore(db, store));
  const api = await parityApiForTest(t, false, Date.parse(AT));
  const initial = await api('admin', 'GET', '/settings');
  assert.equal(initial.body.settings.expressCheckout.shopsPerRound, 3);
  assert.equal(initial.body.settings.expressCheckout.keepTryingNearbyMinutes, 5);
  assert.equal(initial.body.settings.expressCheckout.roundTotalUpTo50Centavos, true);
  assert.equal(initial.body.settings.shopLeaderboard.minimumReviewsForStars, 5);
  const body = { expectedVersion: initial.body.version, reason: 'Configure Express rules',
    expressCheckout: { shopsPerRound: 4, keepTryingNearbyMinutes: 7, roundTotalUpTo50Centavos: false }, shopLeaderboard: { minimumReviewsForStars: 8 } };
  for (const role of ['ops', 'client', 'supplier', 'rider']) assert.equal((await api(role, 'PATCH', '/settings', body)).status, 403);
  assert.equal((await api('admin', 'PATCH', '/settings', { ...body, expectedVersion: body.expectedVersion - 1 })).body.error, 'settings_version_conflict');
  assert.equal((await api('admin', 'PATCH', '/settings', { ...body, reason: '' })).body.error, 'settings_reason_required');
  for (const value of [0, -1, 1.5, '5', null, 10001]) {
    assert.equal((await api('admin', 'PATCH', '/settings', { ...body, shopLeaderboard: { minimumReviewsForStars: value } })).body.error, 'invalid_shop_leaderboard_settings');
  }
  for (const patch of [{ shopsPerRound: 0 }, { shopsPerRound: 21 }, { keepTryingNearbyMinutes: 0 }, { keepTryingNearbyMinutes: 61 }, { roundTotalUpTo50Centavos: 'false' }]) {
    assert.equal((await api('admin', 'PATCH', '/settings', { ...body, expressCheckout: patch })).body.error, 'invalid_express_checkout_settings');
  }
  const changed = await api('admin', 'PATCH', '/settings', body);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const unrelated = await api('admin', 'PATCH', '/settings', { expectedVersion: changed.body.version, reason: 'Change a separate rule', expressCheckout: { feeMinimumMinor: 600 }, shopLeaderboard: { radiusKm: 3 } });
  assert.equal(unrelated.status, 200, JSON.stringify(unrelated.body));
  const loaded = await db.transaction(() => loadStore(db));
  assert.deepEqual(Object.fromEntries(Object.keys(body.expressCheckout).map(key => [key, loaded.settings.expressCheckout[key]])), body.expressCheckout);
  assert.equal(loaded.settings.shopLeaderboard.minimumReviewsForStars, 8);
  const { rows } = await db.query("SELECT data FROM audit_log WHERE action='settings.operational_update' ORDER BY position LIMIT 1");
  assert.equal(rows[0].data.reason, body.reason);
  for (const key of Object.keys(body.expressCheckout)) {
    assert.equal(rows[0].data.detail.previous.expressCheckout[key], initial.body.settings.expressCheckout[key]);
    assert.equal(rows[0].data.detail.current.expressCheckout[key], body.expressCheckout[key]);
  }
  assert.equal(rows[0].data.detail.previous.shopLeaderboard.minimumReviewsForStars, 5);
  assert.equal(rows[0].data.detail.current.shopLeaderboard.minimumReviewsForStars, 8);
  for (const path of ['{expressCheckout,shopsPerRound}', '{expressCheckout,keepTryingNearbyMinutes}', '{shopLeaderboard,minimumReviewsForStars}']) {
    for (const value of ['0', '1.5', 'null', '"5"']) await assert.rejects(db.query('UPDATE platform_settings SET settings=jsonb_set(settings,$1,$2)', [path, value]), /express_configurable_rules/);
  }
  await assert.rejects(db.query("UPDATE platform_settings SET settings=jsonb_set(settings,'{expressCheckout,roundTotalUpTo50Centavos}','0')"), /express_configurable_rules/);
});

test('SQL and application agree for both Express increments, including fractional rates and safe-integer limits', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  for (const increment of [1, 50]) for (const rateBps of [0, 1, 2000, 10000]) {
    const schedule = expressFeeSchedule({ minimumMinor: 500, rateBps, roundTotalUpToMinor: increment });
    for (const principal of [0, 1, 101, 2499, 2500, 2501, 3612, 99999, 7000000000000]) {
      const result = await db.query('SELECT gridgo_service_fee($1,$2)::bigint AS fee', [principal, schedule]);
      assert.equal(Number(result.rows[0].fee), serviceFeeMoney(principal, schedule).grossServiceFeeMinor);
    }
  }
  for (const step of [0, 2, 100, null, '1']) await assert.rejects(db.query('SELECT gridgo_service_fee(100,$1)', [{ version: 3, rule: 'express_minimum_or_rate', minimumMinor: 500, rateBps: 2000, roundTotalUpToMinor: step }]), /invalid express fee rule/);
});

test('migration adds defaults without replacing configured rules', { skip }, async t => {
  const db = createDatabase(process.env); t.after(() => db.close());
  // Exercise the settings backfill against a temporary table.
  await db.transaction(async () => {
    await db.query(`CREATE TEMP TABLE platform_settings(settings jsonb);
      INSERT INTO platform_settings VALUES ('{}'), ('{"expressCheckout":{"feeMinimumMinor":700,"shopsPerRound":4},"shopLeaderboard":{"radiusKm":3}}');
      SET LOCAL search_path=pg_temp,public`);
    let sql; await migrate({ sql: value => { sql = value; } });
    // Function patches already ran in the real schema. Exercise only default/backfill DDL here.
    await db.query(sql.slice(0, sql.indexOf('    -- Extend only')));
    const { rows } = await db.query('SELECT settings FROM platform_settings');
    assert.deepEqual(rows[0].settings.expressCheckout, { shopsPerRound: 3, keepTryingNearbyMinutes: 5, roundTotalUpTo50Centavos: true });
    assert.equal(rows[1].settings.expressCheckout.feeMinimumMinor, 700);
    assert.equal(rows[1].settings.expressCheckout.shopsPerRound, 4);
    assert.equal(rows[1].settings.shopLeaderboard.minimumReviewsForStars, 5);
    assert.equal(rows[1].settings.shopLeaderboard.radiusKm, 3);
  });
});
