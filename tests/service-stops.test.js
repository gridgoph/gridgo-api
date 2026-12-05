import test from 'node:test';
import assert from 'node:assert/strict';
import { clearServiceStop, keepStopBeforeShopChange, recordServiceStop, shopStopped } from '../src/service-stops.js';

const AT = '2026-10-01T00:00:00.000Z';
const later = minutes => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
const line = (id, state, supplierId = 'shop') => ({ id, supplierId, state, categoryCode: 'document_publication' });
const record = (supplierId, cleared) => ({ supplierId, supplierServiceId: 'old', stoppedAt: AT, stoppedBy: 'ops', reason: 'Fixture',
  clearedAt: cleared ? later(1) : null, clearedBy: cleared ? 'ops' : null });

// The Ask price stop is shop-level: product, category and listings play no part.
test('A shop is stopped by any suspended line or uncleared stop record, and by nothing else', () => {
  const cases = [
    ['no lines and no record', [], [], false],
    ['only live lines', [line('a', 'live'), line('b', 'live')], [], false],
    ['drafts and pending lines', [line('a', 'draft'), line('b', 'pending_verification')], [], false],
    ['every line withdrawn by the shop', [line('a', 'withdrawn')], [], false],
    ['one live and one suspended line', [line('a', 'live'), line('b', 'suspended')], [], true],
    ['every line suspended', [line('a', 'suspended')], [], true],
    ['an uncleared record and only live lines', [line('a', 'live')], [record('shop', false)], true],
    ['an uncleared record and no lines', [], [record('shop', false)], true],
    ['a cleared record', [line('a', 'live')], [record('shop', true)], false],
    ['a suspended line of another shop', [line('a', 'live'), line('b', 'suspended', 'other')], [], false],
    ['an uncleared record of another shop', [line('a', 'live')], [record('other', false)], false],
  ];
  const actual = Object.fromEntries(cases.map(([name, supplierServices, supplierServiceStops]) =>
    [name, shopStopped({ supplierServices, supplierServiceStops }, 'shop')]));
  assert.deepEqual(actual, Object.fromEntries(cases.map(([name, , , expected]) => [name, expected])));
});

test('One record per shop: a held stop keeps its first time, actor and reason; staff clearing lifts it; a later stop starts fresh', () => {
  const store = { supplierServiceStops: [] };
  const shape = () => store.supplierServiceStops.map(row => [row.supplierId, row.supplierServiceId, row.stoppedAt, row.stoppedBy, row.reason, row.clearedAt, row.clearedBy]);
  recordServiceStop(store, line('a', 'suspended'), { at: AT, actorId: 'ops', reason: 'First' });
  recordServiceStop(store, line('b', 'suspended'), { at: later(1), actorId: 'super', reason: 'Second' });
  assert.deepEqual(shape(), [['shop', 'a', AT, 'ops', 'First', null, null]]);
  clearServiceStop(store, line('b', 'live'), { at: later(2), actorId: 'ops' });
  assert.deepEqual(shape(), [['shop', 'a', AT, 'ops', 'First', later(2), 'ops']]);
  recordServiceStop(store, line('b', 'suspended'), { at: later(3), actorId: 'super', reason: 'Third' });
  assert.deepEqual(shape(), [['shop', 'b', later(3), 'super', 'Third', null, null]]);
});

test('Before a shop route changes a suspended line, its suspension is recorded once and never overwrites a held stop', () => {
  const store = { supplierServiceStops: [] };
  keepStopBeforeShopChange(store, line('a', 'live'), later(5));
  keepStopBeforeShopChange(store, line('b', 'draft'), later(5));
  assert.deepEqual(store.supplierServiceStops, []);
  const suspended = { ...line('a', 'suspended'), suspendedAt: AT, suspendedBy: 'ops', suspendReason: 'Old server' };
  keepStopBeforeShopChange(store, suspended, later(5));
  keepStopBeforeShopChange(store, { ...suspended, id: 'b', suspendedAt: later(4), suspendReason: 'Later' }, later(5));
  assert.deepEqual(store.supplierServiceStops.map(row => [row.supplierServiceId, row.stoppedAt, row.stoppedBy, row.reason, row.clearedAt]),
    [['a', AT, 'ops', 'Old server', null]]);
  // Without a suspension time, the time of the shop's change stands in.
  const bare = { supplierServiceStops: [] };
  keepStopBeforeShopChange(bare, line('c', 'suspended'), later(5));
  assert.deepEqual(bare.supplierServiceStops.map(row => [row.stoppedAt, row.stoppedBy]), [[later(5), null]]);
});
