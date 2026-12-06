// Test-only clock and, with GRIDGO_TEST_SHOP_HOME_FULL=1, the original shop
// Home reader: the complete writable graph. The production entrypoint has no switch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
const NativeDate = Date, at = Number(process.env.GRIDGO_TEST_SHOP_HOME_TIME);
assert.ok(Number.isFinite(at));
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [at])); }
  static now() { return at; }
};
// With GRIDGO_TEST_SHOP_HOME_PAUSE_DIR, a shop Home read stops between the
// server's team/worker preflight and its graph read (the targeted read, or with
// GRIDGO_TEST_SHOP_HOME_FULL the original full read) while an `arm` file exists,
// writes `paused`, and continues when the test writes `release`.
const pauseDir = process.env.GRIDGO_TEST_SHOP_HOME_PAUSE_DIR;
globalThis.__gridgoTestShopHomePause = async pathname => {
  if (!pauseDir || !['/me/shop-status', '/me/home-printer', '/me/shop-chats'].includes(pathname)) return;
  const file = name => path.join(pauseDir, name);
  if (!fs.existsSync(file('arm'))) return;
  fs.rmSync(file('arm'));
  fs.writeFileSync(file('paused'), pathname);
  while (!fs.existsSync(file('release'))) await new Promise(resolve => setTimeout(resolve, 10));
  fs.rmSync(file('release'));
};
const READ_HOT_STORE = 'const readHotStore = () => loadHotReadStore(database, notificationClaims?.claims?.sub || null, pathname, hotReadOptions);';
if (pauseDir) registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/src/server.js')) return result;
    const source = String(result.source);
    assert.ok(source.includes(READ_HOT_STORE), 'pause fixture no longer matches the hot read');
    return { ...result, source: source.replace(READ_HOT_STORE,
      'const readHotStore = async () => { await globalThis.__gridgoTestShopHomePause(pathname); return loadHotReadStore(database, notificationClaims?.claims?.sub || null, pathname, hotReadOptions); };') };
  },
});
if (process.env.GRIDGO_TEST_SHOP_HOME_FULL === '1') registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/src/server.js')) return result;
    let source = String(result.source);
    for (const [before, after] of [
      ["let hotRead = req.method === 'GET' && isHotReadPath(pathname);",
        "let hotRead = req.method === 'GET' && isHotReadPath(pathname) && !SHOP_HOME_READ_PATHS.has(pathname);"],
      ['await hydrateCashWallets(database, await loadReadOnlyStore(database))',
        '(await globalThis.__gridgoTestShopHomePause(pathname), await load())'],
    ]) {
      assert.ok(source.includes(before), `full-reader fixture no longer matches: ${before}`);
      source = source.replace(before, after);
    }
    return { ...result, source };
  },
});
