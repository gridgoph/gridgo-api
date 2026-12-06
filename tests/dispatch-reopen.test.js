import test from 'node:test';
import assert from 'node:assert/strict';
import { availableDispatch, dispatchHoursReopenAt } from '../src/dispatch-policy.js';
import { defaultOperationalSettings } from '../src/operational-model.js';
import { validateShopSchedule } from '../src/availability.js';
import { validateOperatingHours } from '../src/operating-hours.js';

const SUNDAY = '2026-12-06T02:00:00.000Z'; // Sunday 10:00 in Manila
const base = [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 480, closesMinute: 1260 }));
function scenario(weekdayOverrides, closures = []) {
  const settings = defaultOperationalSettings();
  const schedule = { utcOffsetMinutes: 480, week: base, weekdayOverrides, closures };
  assert.equal(validateShopSchedule(schedule), true);
  validateOperatingHours(settings.operatingHours);
  const order = { id: 'order', state: 'ready_for_dispatch', operatingClock: true, fulfillmentMode: 'delivery',
    shopClock: { schedule } };
  const store = { settings, orders: [order], refundRequests: [], refundSettlements: [] };
  return { store, order };
}

test('a shop open only after GRIDGO hours on weekdays reopens at the first shared Saturday opening', () => {
  // Monday to Friday 18:00-21:00 (after GRIDGO closes at 17:00); Saturday inside GRIDGO hours.
  const evenings = [1, 2, 3, 4, 5].map(weekday => ({ weekday, opensMinute: 1080, closesMinute: 1260 }));
  // Eight Saturdays closed, as in the review: the first shared opening is Saturday 6 February.
  const saturdays = ['2026-12-12', '2026-12-19', '2026-12-26', '2027-01-02', '2027-01-09', '2027-01-16', '2027-01-23', '2027-01-30']
    .map(day => ({ startDay: day, endDay: day }));
  const { store, order } = scenario([...evenings, { weekday: 6, opensMinute: 480, closesMinute: 1020 }], saturdays);
  assert.equal(availableDispatch(order, store, SUNDAY), false);
  const reopen = dispatchHoursReopenAt(order, store, SUNDAY);
  assert.equal(reopen, '2027-02-06T00:00:00.000Z');
  assert.equal(availableDispatch(order, store, reopen), true);
  assert.equal(availableDispatch(order, store, new Date(Date.parse(reopen) - 60_000).toISOString()), false);
});

test('no shared opening at all: a bounded re-check 24 hours later, never no due time', () => {
  const evenings = [1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 1080, closesMinute: 1260 }));
  const { store, order } = scenario(evenings);
  assert.equal(dispatchHoursReopenAt(order, store, SUNDAY), '2026-12-07T02:00:00.000Z');
});

test('a hold is not an hours closure: no wake time, the save that clears it resumes the order', () => {
  const { store, order } = scenario([]);
  order.shopRecovery = { status: 'pending' };
  assert.equal(dispatchHoursReopenAt(order, store, SUNDAY), null);
});
