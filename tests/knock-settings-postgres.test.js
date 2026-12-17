import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { shopMoneySettings, validateShopMoneySettings } from '../src/shop-money-settings.js';
import { releaseSwitches, validateReleaseSwitches } from '../src/release-switches.js';
import { defaultOperationalSettings, validateOperationalSettings } from '../src/operational-model.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';

const DATABASE_URL = process.env.DATABASE_URL;
const OFF = {
  oneOrderFlow: { enabled: false },
  newOrderFlow: { enabled: false },
  fixedPriceExpress: { enabled: false }, heldPayments: { enabled: false },
  knock: { enabled: false }, clientsWaiting: { enabled: false }, shopProfile: { enabled: false }, inviteFriend: { enabled: false }, inviteFriendSignupOnly: { enabled: false }, closedShopPrice: { enabled: false } };

const SWITCH_ERRORS = {
  oneOrderFlow: 'invalid_one_order_flow_settings',
  newOrderFlow: 'invalid_new_order_flow_settings',
  fixedPriceExpress: 'invalid_fixed_price_express_settings',
  heldPayments: 'invalid_held_payments_settings',
  knock: 'invalid_knock_settings',
  clientsWaiting: 'invalid_clients_waiting_settings',
  shopProfile: 'invalid_shop_profile_settings',
  inviteFriend: 'invalid_invite_friend_settings',
  inviteFriendSignupOnly: 'invalid_invite_friend_signup_only_settings',
  closedShopPrice: 'invalid_closed_shop_price_settings',
};

test('Knock settings: defaults, an explicit stored value wins, and bounds', () => {
  const p = shopMoneySettings({});
  assert.equal(p.demandAlertsPerDay, 3);
  assert.equal(p.demandRadiusMeters, 5000);
  assert.deepEqual(p.openMinutes, [60, 180]);
  assert.equal(p.knockWaitMinutes, 15);
  assert.equal(p.knocksPerClientPerDay, 3);
  const stored = shopMoneySettings({ shopMoney: { demandAlertsPerDay: 2, openMinutes: [30, 60] } });
  assert.equal(stored.demandAlertsPerDay, 2);
  assert.deepEqual(stored.openMinutes, [30, 60]);
  for (const ok of [{ knockWaitMinutes: 1 }, { knockWaitMinutes: 120 }, { knocksPerClientPerDay: 1 }, { knocksPerClientPerDay: 20 }])
    assert.doesNotThrow(() => validateShopMoneySettings({ shopMoney: ok }), JSON.stringify(ok));
  for (const bad of [{ knockWaitMinutes: 0 }, { knockWaitMinutes: 121 }, { knockWaitMinutes: 1.5 }, { knockWaitMinutes: '15' }, { knockWaitMinutes: null },
    { knocksPerClientPerDay: 0 }, { knocksPerClientPerDay: 21 }, { knocksPerClientPerDay: 2.5 }, { knocksPerClientPerDay: '3' }])
    assert.throws(() => validateShopMoneySettings({ shopMoney: bad }), { code: 'invalid_shop_money_settings' }, JSON.stringify(bad));

  assert.deepEqual(releaseSwitches({}), OFF);
  assert.deepEqual(releaseSwitches({ knock: { enabled: true } }).knock, { enabled: true });
  assert.deepEqual(defaultOperationalSettings().knock, { enabled: false });
  assert.doesNotThrow(() => validateOperationalSettings(defaultOperationalSettings()));
  for (const [key, code] of Object.entries(SWITCH_ERRORS))
    for (const value of [null, true, [], {}, { enabled: 'yes' }, { enabled: true, extra: 1 }])
      assert.throws(() => validateReleaseSwitches({ [key]: value }), { code }, `${key} ${JSON.stringify(value)}`);
});

test('Knock settings over HTTP: shops and clients read them, only Super Admin writes, stored values stay', { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, audit_log RESTART IDENTITY CASCADE');
  const s = fixture();
  // As production can hold it: every shop money key written explicitly before
  // this release (seed and every PATCH store the whole object), no knock keys
  // and no switches.
  const { knockWaitMinutes: _w, knocksPerClientPerDay: _k, ...older } = s.settings.shopMoney;
  s.settings.shopMoney = { ...older, demandAlertsPerDay: 2, openMinutes: [30, 60] };
  for (const key of Object.keys(OFF)) delete s.settings[key];
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t);

  const read = async (actor) => {
    const res = await api(actor, 'GET', '/settings');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const shop = await read('supplier'), client = await read('client');
  for (const body of [shop, client]) {
    assert.equal(body.settings.shopMoney.demandAlertsPerDay, 2, 'an explicit stored value survives the new default');
    assert.deepEqual(body.settings.shopMoney.openMinutes, [30, 60]);
    assert.equal(body.settings.shopMoney.demandRadiusMeters, 5000);
    assert.equal(body.settings.shopMoney.knockWaitMinutes, 15);
    assert.equal(body.settings.shopMoney.knocksPerClientPerDay, 3);
    for (const [key, value] of Object.entries(OFF)) assert.deepEqual(body.settings[key], value, key);
  }
  // A client receives nothing a shop does not: the new keys add no role-only field.
  assert.deepEqual(Object.keys(client.settings).sort(), Object.keys(shop.settings).sort());
  assert.deepEqual(Object.keys(client.settings.shopMoney).sort(), Object.keys(shop.settings.shopMoney).sort());
  for (const key of ['paymentQrFileId', 'expressRates', 'serviceFeeSchedule', 'supplierOnboarding']) assert.equal(client.settings[key], undefined, key);

  let version = shop.version;
  const patch = (actor, body) => api(actor, 'PATCH', '/settings', { expectedVersion: version, reason: 'Knock rollout', ...body });
  for (const body of [{ shopMoney: { knockWaitMinutes: 20 } }, { shopMoney: { demandAlertsPerDay: 3 } }, ...Object.keys(SWITCH_ERRORS).map(key => ({ [key]: { enabled: true } }))]) {
    const res = await patch('ops', body);
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.deepEqual(res.body, { error: 'forbidden' });
  }
  for (const shopMoney of [{ knockWaitMinutes: 0 }, { knockWaitMinutes: 121 }, { knocksPerClientPerDay: 21 }, { knocksPerClientPerDay: 0 }, { knocksPerClientPerDay: '3' }]) {
    const res = await patch('admin', { shopMoney });
    assert.equal(res.status, 400, JSON.stringify(shopMoney));
    assert.equal(res.body.error, 'invalid_shop_money_settings');
  }
  for (const [key, code] of Object.entries(SWITCH_ERRORS))
    for (const value of [null, { enabled: 'yes' }, { enabled: true, extra: true }]) {
      const res = await patch('admin', { [key]: value });
      assert.equal(res.status, 400, `${key} ${JSON.stringify(value)}`);
      assert.equal(res.body.error, code);
    }
  assert.equal((await read('supplier')).version, version, 'a refused write changes nothing');

  const saved = await patch('admin', { shopMoney: { knockWaitMinutes: 20, knocksPerClientPerDay: 5 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  version = saved.body.version;
  assert.equal(saved.body.settings.shopMoney.knockWaitMinutes, 20);
  assert.equal(saved.body.settings.shopMoney.knocksPerClientPerDay, 5);
  assert.equal(saved.body.settings.shopMoney.demandAlertsPerDay, 2, 'omitted keys keep stored values');
  assert.deepEqual(saved.body.settings.shopMoney.openMinutes, [30, 60]);
  assert.deepEqual(saved.body.settings.knock, { enabled: false });

  const on = await patch('admin', { knock: { enabled: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  version = on.body.version;
  assert.deepEqual(on.body.settings.knock, { enabled: true });
  assert.deepEqual(on.body.settings.clientsWaiting, { enabled: false });
  assert.deepEqual(on.body.settings.shopProfile, { enabled: false });
  assert.deepEqual(on.body.settings.closedShopPrice, { enabled: false });
  assert.equal(on.body.settings.shopMoney.knockWaitMinutes, 20, 'a switch write keeps shop money');
  assert.deepEqual((await read('client')).settings.knock, { enabled: true });

  const stored = await db.transaction(() => loadStore(db));
  assert.equal(stored.settings.shopMoney.knockWaitMinutes, 20);
  assert.equal(stored.settings.shopMoney.demandAlertsPerDay, 2);
  assert.deepEqual(stored.settings.knock, { enabled: true });
  const audit = stored.auditLog.filter((a) => a.action === 'settings.operational_update');
  assert.equal(audit.length, 2, 'one audit row per accepted write, none for refusals');
  assert.equal(audit[0].actorId, 'admin');
  assert.equal(audit[0].reason, 'Knock rollout');
  assert.equal(audit[0].detail.previous.shopMoney.knockWaitMinutes, undefined);
  assert.equal(audit[0].detail.current.shopMoney.knockWaitMinutes, 20);
  assert.equal(audit[0].detail.current.shopMoney.knocksPerClientPerDay, 5);
  assert.equal(audit[1].detail.previous.knock.enabled, false);
  assert.equal(audit[1].detail.current.knock.enabled, true);
});

test('Knock settings over HTTP: an unset value takes the new defaults, and the shop status offers them', { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, audit_log RESTART IDENTITY CASCADE');
  const s = fixture();
  delete s.settings.shopMoney;
  await db.transaction(() => saveStore(db, s));
  const api = await apiForTest(t);
  const { body } = await api('supplier', 'GET', '/settings');
  assert.equal(body.settings.shopMoney.demandAlertsPerDay, 3);
  assert.equal(body.settings.shopMoney.demandRadiusMeters, 5000);
  assert.deepEqual(body.settings.shopMoney.openMinutes, [60, 180]);
  assert.equal(body.settings.shopMoney.knockWaitMinutes, 15);
  assert.equal(body.settings.shopMoney.knocksPerClientPerDay, 3);
  const status = await api('supplier', 'GET', '/me/shop-status');
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.deepEqual(status.body.openOptions, { minutes: [60, 180], midnight: true });
});
