import test from 'node:test';
import assert from 'node:assert/strict';
import { commissionFreeDates, commissionFreeState, riderCommissionFreeEnabled } from '../src/rider-commission-policy.js';
import { pushMessageFor } from '../src/push.js';

test('release defaults are on only in explicit development and test environments', () => {
  for (const NODE_ENV of ['development', 'test']) assert.equal(riderCommissionFreeEnabled({}, { NODE_ENV }), true);
  for (const NODE_ENV of ['production', undefined, 'staging']) assert.equal(riderCommissionFreeEnabled({}, { NODE_ENV }), false);
  assert.equal(riderCommissionFreeEnabled({ riderCommissionFreeEnabled: false }, { NODE_ENV: 'test' }), false);
  assert.equal(riderCommissionFreeEnabled({ riderCommissionFreeEnabled: true }, { NODE_ENV: 'production' }), true);
});

test('the first delivery starts a fixed Manila calendar period, including the last millisecond', () => {
  const period = commissionFreeDates('2026-11-26T16:00:00.000Z');
  assert.deepEqual(period, { commissionFreeStartDate: '2026-11-27', commissionFreeEndDate: '2026-12-04T15:59:59.999Z' });
  const settings = { riderCommissionFreeEnabled: true };
  const before = commissionFreeState(null, settings, '2026-11-27T01:00:00Z');
  assert.equal(before.state, 'before_first_delivery'); assert.equal(before.day, 0);
  assert.equal(before.commissionFreeStartDate, null);
  assert.equal(commissionFreeState(period, settings, '2026-11-27T01:00:00Z').day, 1);
  assert.equal(commissionFreeState(period, settings, '2026-11-28T16:00:00Z').day, 3);
  const last = commissionFreeState(period, settings, '2026-12-04T15:59:59.999Z');
  assert.equal(last.state, 'active'); assert.equal(last.day, 7); assert.equal(last.riderCommissionBps, 10000);
  const ended = commissionFreeState(period, { ...settings, riderCommissionBps: 8700 }, '2026-12-04T16:00:00Z');
  assert.equal(ended.state, 'ended'); assert.equal(ended.riderCommissionBps, 8700);
  const disabled = commissionFreeState(period, { riderCommissionFreeEnabled: false, riderCommissionBps: 8500 }, '2026-11-28T00:00:00Z');
  assert.equal(disabled.enabled, false); assert.equal(disabled.riderCommissionBps, 8500);
});

test('Manila boundaries handle year and leap-day rollover', () => {
  assert.deepEqual(commissionFreeDates('2026-12-30T16:01:00Z'), {
    commissionFreeStartDate: '2026-12-31', commissionFreeEndDate: '2027-01-07T15:59:59.999Z',
  });
  assert.deepEqual(commissionFreeDates('2028-02-27T16:01:00Z'), {
    commissionFreeStartDate: '2028-02-28', commissionFreeEndDate: '2028-03-06T15:59:59.999Z',
  });
});

test('the rider reminder uses fixed actionable push copy and private data stays excluded', () => {
  const message = pushMessageFor({ id: 'reminder', type: 'rider_commission_free_ending', at: '2026-12-03T00:00:00Z',
    body: 'private data', personKey: 'private', riderCommissionBps: 10000, commissionFreeEndDate: 'private' });
  assert.equal(message.title, 'Your commission-free period ends tomorrow');
  assert.match(message.body, /11:59 PM Manila/);
  assert.deepEqual(message.data, { notificationId: 'reminder', type: 'rider_commission_free_ending', at: '2026-12-03T00:00:00Z' });
});
