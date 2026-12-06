// Test-only clock and, with GRIDGO_TEST_SHOP_HOME_FULL=1, the original shop
// Home reader: the complete writable graph. The production entrypoint has no switch.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
const NativeDate = Date, at = Number(process.env.GRIDGO_TEST_SHOP_HOME_TIME);
assert.ok(Number.isFinite(at));
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [at])); }
  static now() { return at; }
};
if (process.env.GRIDGO_TEST_SHOP_HOME_FULL === '1') registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/src/server.js')) return result;
    let source = String(result.source);
    for (const [before, after] of [
      ["let hotRead = req.method === 'GET' && isHotReadPath(pathname);",
        "let hotRead = req.method === 'GET' && isHotReadPath(pathname) && !SHOP_HOME_READ_PATHS.has(pathname);"],
      ['await hydrateCashWallets(database, await loadStore(database, { readOnly: true }))', 'await load()'],
    ]) {
      assert.ok(source.includes(before), `full-reader fixture no longer matches: ${before}`);
      source = source.replace(before, after);
    }
    return { ...result, source };
  },
});
