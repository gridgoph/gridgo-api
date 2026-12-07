// Test-only clock and, with GRIDGO_TEST_ORIGINAL_SAVE=1, the save path's
// original linear lookups (before they became id maps). No production switch.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
const NativeDate = Date, at = Number(process.env.GRIDGO_TEST_SAVE_TIME);
assert.ok(Number.isFinite(at));
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [at])); }
  static now() { return at; }
};
const ORIGINAL = {
  '/src/server.js': [
    ['const beforeOrders=firstById(originalDomainStore(store)?.orders);', 'const before=originalDomainStore(store);'],
    ['const previous=beforeOrders.get(order.id);', 'const previous=before?.orders?.find(o=>o.id===order.id);'],
    ['const ordersById=firstById(store.orders);', ''],
    ['const o=n.orderId&&ordersById.get(n.orderId);', 'const o=n.orderId&&store.orders.find(o=>o.id===n.orderId);'],
  ],
  '/src/review-data.js': [
    ['const old = priorJobs.get(job.id), order', 'const old = previous?.orderJobs?.find(row => row.id === job.id), order'],
  ],
  '/src/supplier-performance.js': [
    ['const existing = finished.has(JSON.stringify([order.id, order.supplierId]));',
      "const existing = (store.supplierPerformanceEvents || []).some(row => row.orderId === order.id && row.supplierId === order.supplierId && row.sourceKey === 'finish');"],
  ],
};
if (process.env.GRIDGO_TEST_ORIGINAL_SAVE === '1') registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    const file = Object.keys(ORIGINAL).find(suffix => url.endsWith(suffix));
    if (!file) return result;
    let source = String(result.source);
    for (const [after, before] of ORIGINAL[file]) {
      assert.ok(source.includes(after), `original-save fixture no longer matches: ${after}`);
      source = source.replace(after, before);
    }
    return { ...result, source };
  },
});
