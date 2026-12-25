import { reconcileDispatchOffers } from '../../src/dispatch-offers.js';
import { appendAudit } from '../../src/audit.js';
import { apiForTest } from './reschedule-http.js';
import { setupOrders } from './order-reads.js';
import { loadStore, saveStore } from '../../src/postgres-store.js';
import { syncSupplierPerformance } from '../../src/supplier-performance.js';
import { AT } from './reschedule.js';
import { createDatabase } from '../../src/database.js';

async function saveClock() {
  const original = Date.parse('2026-11-09T04:00:00.000Z');
  if (!process.env.DATABASE_URL) return original;
  const db = createDatabase(process.env);
  try {
    const { rows } = await db.query('SELECT launched_at FROM supplier_performance_launch WHERE singleton');
    // Both parity runs share one frozen clock. Even the one-hour-earlier
    // foreign incidents must follow this database's immutable launch timestamp.
    return Math.max(original, Date.parse(rows[0].launched_at) + 2*3600000);
  } finally {
    await db.close();
  }
}
export const SAVE_AT = await saveClock();
export async function setupSaveParity(db) {
  await setupOrders(db);
  await db.transaction(async () => {
    const store = await loadStore(db);
    store.carts.push({ id: 'save_cart', clientId: 'client', state: 'draft', version: 1, serviceLevel: 'standard', fulfillmentMode: 'delivery', createdAt: AT, updatedAt: AT });
    store.cartLines.push({ id: 'save_line', cartId: 'save_cart', supplierId: 'supplier', catalogItemId: 'item_supplier', optionIds: [], quantity: 10, sortOrder: 0, structuredSpec: {}, createdAt: AT, updatedAt: AT });
    let sequence = 0;
    syncSupplierPerformance(store, { at: new Date(SAVE_AT).toISOString(), id: prefix => `${prefix}_setup_${++sequence}` });
    // The write-parity baseline starts after independent offer initialization;
    // client edits must not race a timer or compare pre/post-launch domain shapes.
    const context = { at: new Date(SAVE_AT).toISOString(), id: prefix => `${prefix}_setup_${++sequence}` };
    reconcileDispatchOffers(store, { ...context, audit: (target, entry) => appendAudit(target, entry, context) });
    await saveStore(db, store);
  });
}

export async function saveParityApi(t, full, { failSql = null, upkeep = false, timing = false, clockAt = SAVE_AT, onOutput, sourceRef = null, storageHandler, disableColour = false, traceLoads = false, legacyRouteScope = false, traceInvalidates = false, timer = null, previewRender = null, env = {} } = {}) {
  if (timer && !['sweepCalls', 'sweepDispatchOffers', 'sweepExpressAcceptFirst', 'sweepSaveUpkeep'].includes(timer)) throw new Error('Unsupported test timer');
  const injected = `async function query(text, values) { if (text.includes(${JSON.stringify(failSql)})) throw new Error("injected_sql_failure");`;
  // The frozen clock and random bytes below give two servers the same upload file
  // names, so a server in a test lane gets an upload folder of its own.
  const lane = /^\d+$/.test(process.env.TEST_LANE || '') ? process.env.TEST_LANE : null;
  const hook = `
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import crypto from 'node:crypto';
    import { execFileSync } from 'node:child_process';
    import { fileURLToPath } from 'node:url';
    import { relative } from 'node:path';
    const NativeDate = Date;
    ${timing ? '' : `globalThis.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : [${clockAt}])); } static now() { return ${clockAt}; } };`}
    let uuid=0;const bytes=new Map();
    crypto.randomUUID = () => '00000000-0000-4000-8000-'+String(++uuid).padStart(12,'0');
    crypto.randomBytes = n => { const out=Buffer.alloc(n); const next=(bytes.get(n)||0)+1;bytes.set(n,next);out.writeUInt32BE(next,n-4); return out; };
    // Express pickup codes also enter the persisted order snapshot.
    const originalInt = crypto.randomInt;
    crypto.randomInt = (...args) => args.at(-1) === 1000000 ? 123456 : originalInt(...args);
    syncBuiltinESMExports();
    registerHooks({ load(url, context, next) {
      const path=url.startsWith('file:') ? relative(process.cwd(),fileURLToPath(url)) : '';
      const result=${sourceRef ? `path.startsWith('src/') && path.endsWith('.js') ? {format:'module',source:execFileSync('git',['show',${JSON.stringify(sourceRef)}+':'+path],{encoding:'utf8'}),shortCircuit:true} :` : ''} next(url,context); let source=String(result.source);
      if(url.endsWith('/src/server.js')) {
        source=source.replace('function kickPushDrain() {','function kickPushDrain() { return;');
        ${lane ? `source=source.replace('".tmp", "uploads"', '".tmp", "uploads-lane-${lane}"');` : ''}
        ${full ? `source=source.replace('const clientSave = database.inWriteTransaction() && isClientSavePath(req.method, pathname);', 'const clientSave = false;');` : ''}
        ${full ? `source=source.replace('await loadOrderMutationStore(database, req.gridgoVerifiedClaims.claims.sub, pathname, await readBody(req))', 'await load()');` : ''}
        ${full ? `source=source.replace("let hotRead = req.method === 'GET' && isHotReadPath(pathname);", "let hotRead = req.method === 'GET' && !isDispatchLocationRead(pathname) && isHotReadPath(pathname);");` : ''}
        ${legacyRouteScope ? `source=source
          .replace('&& isClientSavePath(req.method, pathname);', '&& isClientSavePath(req.method, pathname) && !["/me", "/me/supplier-profile"].includes(pathname);')
          .replace('await timeRequestPhase("load", () => loadCheckoutPreflightStore(database, verified.claims.sub, pathname))', 'await load()');` : ''}
        source=source.replaceAll('void runLifecycleWork();','').replaceAll('void runFileRetention();','').replaceAll('await fileRetention.reconcile();','void 0;').replaceAll('void fileRetention.reconcile()', 'void Promise.resolve()');
        source=source.replace(/setInterval\\((runLifecycleWork|sweepCalls|sweepSaveUpkeep|runFileRetention|sweepDispatchOffers|sweepExpressAcceptFirst),/g,'setInterval(() => {},');
        ${upkeep ? `source=source.replace('const lifecycleTimer =', 'setTimeout(() => sweepSaveUpkeep(), 100).unref(); const lifecycleTimer =');` : ''}
      }
      ${timer ? `if(url.endsWith('/src/server.js')) source=source.replace('const lifecycleTimer =', 'setTimeout(async () => { await ${timer}(${timer === 'sweepDispatchOffers' ? 'true' : ''}); console.log(\"fixture_timer_completed\"); }, 100).unref(); const lifecycleTimer =');` : ''}
      ${disableColour ? `if(url.endsWith('/src/colour-worker.js')) source=source.replace('return async function drain() {','return async function drain() { return;');` : ''}
      ${full && previewRender ? `if(url.endsWith('/src/postgres-store.js')) source=source
        .replace(/export function isHotReadPath\\(pathname\\) \\{[^}]+\\}/,'export function isHotReadPath() { return false; }')
        .replace(/export function isFilePreviewReadPath\\(method, pathname\\) \\{[^}]+\\}/,'export function isFilePreviewReadPath() { return false; }');` : ''}
      ${previewRender ? `if(url.endsWith('/src/artwork-preview-renderer.js')) source=source.replace(
        "export async function renderArtworkPreview(source, type, {paperColour='white', page=1} = {}) {",
        "export async function renderArtworkPreview(source, type, {paperColour='white', page=1} = {}) { ${previewRender === 'failed' ? "throw previewError('preview_rasterization_failed',503);" : 'return Buffer.alloc(100);'}");` : ''}
      ${legacyRouteScope ? `if(url.endsWith('/src/postgres-store.js')) source=source.replace(/const asClient = .*;/, 'const asClient = false;');` : ''}
      ${traceLoads ? `if(url.endsWith('/src/postgres-store.js')) source=source.replace('export async function loadStore(database) {', 'export async function loadStore(database) { if (database.inTransaction()) console.log("benchmark_full_store_load");');` : ''}
      ${traceInvalidates ? `if(url.endsWith('/src/database.js')) source=source.replace('async function query(text, values) {',
        'async function query(text, values) { if (text.startsWith("SELECT pg_notify(")) for (const payload of [values[1]].flat()) { const { origin, ...event } = JSON.parse(payload); console.log("fixture_realtime " + JSON.stringify(event)); }');` : ''}
      ${failSql ? `if(url.endsWith('/src/database.js')) source=source.replace('async function query(text, values) {', ${JSON.stringify(injected)});` : ''}
      return { ...result, source };
    } });`;
  const api = await apiForTest(t, { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}`, MINIO_PUBLIC_URL: 'https://storage.example.invalid', ...env }, { onOutput, storageHandler, startupWork: false });
  return (who, method, pathname, body, opts = {}) => api(who, method, pathname, body, { ...opts,
    claims: { iat: (timing ? Date.now()/1000 : clockAt/1000)-5, nbf: (timing ? Date.now()/1000 : clockAt/1000)-5, exp: (timing ? Date.now()/1000 : clockAt/1000)+3600, ...opts.claims } });
}

export async function saveRows(db) {
  const tables = ['orders','order_jobs','order_line_items','order_line_item_options','order_payments','order_payment_allocations',
    'payout_milestones','order_baskets','order_basket_groups','order_invoices','audit_log','notifications','notification_push_outbox',
    'vouchers','voucher_reservations','voucher_redemptions','voucher_ledger','credit_accounts','credit_ledger',
    'client_carts','client_cart_lines','client_match_selections','files','file_references','tester_invites','promotion_invites',
    'founding_testers','tester_rewards','supplier_performance_events','supplier_invoices','order_surveys','order_calls','store_collection_counts','store_production_normalization'];
  return Object.fromEntries(await Promise.all(tables.map(async table => [table, (await db.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows.map(r => r.row)])));
}
