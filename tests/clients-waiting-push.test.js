import test from 'node:test';
import assert from 'node:assert/strict';
import { apnsPayload } from '../src/apns.js';
import { publicNotification } from '../src/notifications.js';
import { fcmRequestBody, pushMessageFor } from '../src/push.js';

const notice = { id: 'notice', type: 'printer_demand', userId: 'owner', shopId: 'shop', appRole: 'supplier',
  title: 'Localized title', body: 'Localized body', at: '2026-12-12T10:00:00Z', expiresAt: '2026-12-12T11:00:00Z' };
const data = { type: notice.type, notificationId: notice.id, at: notice.at };
const payload = (message, platform) => fcmRequestBody(message, 'test', { platform }).message;

test('counted v3 demand carries the registered action category on Android, iOS FCM and native APNs', () => {
  const grouped = { ...notice, demandCount: 2, demandVersion: 3, reviewData: true };
  const message = pushMessageFor(grouped);
  assert.equal(publicNotification(grouped).demandVersion, 3);
  assert.equal(message.category, 'gridgo_clients_waiting');
  assert.deepEqual(message.data, { ...data, demandVersion: '3' });
  const android = payload(message, 'android');
  assert.equal(android.notification, undefined);
  assert.equal(android.data.categoryId, 'gridgo_clients_waiting');
  assert.equal(android.data.channelId, 'gridgo_express');
  assert.deepEqual(JSON.parse(android.data.body), message.data);
  assert.equal(android.data.tag, 'clients-waiting-shop');
  assert.equal(android.android.collapse_key, android.data.tag);
  assert.equal(android.android.ttl, '3600s');
  const ios = payload(message, 'ios');
  assert.equal(ios.apns.payload.aps.category, 'gridgo_clients_waiting');
  assert.equal(ios.android.notification.click_action, 'gridgo_clients_waiting');
  assert.equal(ios.apns.headers['apns-collapse-id'], android.data.tag);
  assert.deepEqual(ios.data, message.data);
  const native = apnsPayload(message);
  assert.equal(native.aps.category, 'gridgo_clients_waiting');
  assert.equal(native.demandVersion, '3');
});

test('legacy demand and single-client v3 stay ordinary notifications with no buttons', () => {
  for (const [version, demandCount] of [[undefined, 2], [1, 2], [2, 2], [3, 1], [3, undefined]]) {
    const row = { ...notice, demandVersion: version, demandCount };
    const message = pushMessageFor(row);
    assert.equal(publicNotification(row).demandVersion, version);
    assert.deepEqual(message.data, version === 3 ? { ...data, demandVersion: '3' } : data);
    assert.equal(message.category, undefined);
    assert.equal(message.collapseKey, version === 3 ? 'clients-waiting-shop' : undefined);
    assert.equal(apnsPayload(message).aps.category, undefined);
    for (const platform of ['android', 'ios']) {
      const wire = payload(message, platform);
      assert.deepEqual(wire.notification, { title: notice.title, body: notice.body });
      assert.deepEqual(wire.data, message.data);
      assert.equal(wire.android.notification.click_action, undefined);
      assert.equal(wire.apns.payload.aps.category, undefined);
    }
  }
});

test('only printer demand can carry the version and counted action category', () => {
  for (const type of ['clients_waiting_recap', 'ops_printer_demand', 'announcement']) {
    const row = { ...notice, type, demandVersion: 3, demandCount: 3 };
    assert.equal(publicNotification(row).demandVersion, undefined);
    const message = pushMessageFor(row);
    assert.deepEqual(message.data, { ...data, type });
    assert.equal(message.category, undefined);
    assert.equal(message.collapseKey, undefined);
  }
});
