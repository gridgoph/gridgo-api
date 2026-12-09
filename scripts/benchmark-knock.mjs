/** Destructive, isolated test DB only. Statement count and timings of the
 * knock create and read (src/express-knocks.js) on a seeded database, against
 * the whole-store load a generic domain mutation would make instead. */
import './assert-test-database.mjs';
import { createDatabase } from '../src/database.js';
import { loadKnockStore, loadStore, saveStore } from '../src/postgres-store.js';
import { createKnock, readKnock } from '../src/express-knocks.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { createPayoutMilestones } from '../src/operational-model.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { resetDatabase } from '../tests/fixtures/reset-database.js';
import { fixture, id, AT } from '../tests/fixtures/reschedule.js';
import { instrument } from '../tests/fixtures/order-reads.js';

const SHOPS = Number(process.env.KNOCK_SHOPS || 150), CLIENTS = Number(process.env.KNOCK_CLIENTS || 2000);
const ORDERS = Number(process.env.KNOCK_ORDERS || 3000), HISTORY = Number(process.env.KNOCK_HISTORY || 100000);
const SAMPLES = Number(process.env.PERF_SAMPLES || 15);
const AT_KNOCK = '2026-10-05T11:00:00.000Z'; // Monday 19:00 Manila
const db = createDatabase(process.env);
const stats = values => { const s = values.slice().sort((a, b) => a - b); return { median: +s[Math.floor(s.length / 2)].toFixed(1), p95: +s[Math.ceil(s.length * 0.95) - 1].toFixed(1), samples: s.length }; };
const hours = (open, close, days) => ({ utcOffsetMinutes: 480, closures: [], week: days.map(weekday => ({ weekday, opensMinute: open, closesMinute: close })) });

async function seed() {
  await resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const shops = Array.from({ length: SHOPS }, (_, n) => `bench_shop_${n}`);
  const store = fixture({ additionalSuppliers: shops });
  Object.assign(store, { taxonomy: defaultTaxonomy() });
  store.settings.knock = { enabled: true };
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) Object.assign(item, { subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page',
    printLayouts: ['fit_to_paper'], basePriceMinor: 300, turnaroundMode: 'override', turnaroundMinutes: 1, turnaroundHours: 1 / 60 });
  store.supplierProfiles.forEach((profile, n) => {
    profile.schedule = profile.userId === 'supplier' ? hours(360, 1320, [0, 1, 2, 3, 4, 5, 6]) : hours(480, 1020, [1, 2, 3, 4, 5, 6]);
    profile.availability = { nightJobs: 'off', printerDemandPings: true };
    if (profile.userId !== 'supplier') profile.shop = { lat: 7.06 + n * 0.0005, lng: 125.6, label: `Counter ${n}` };
  });
  for (let n = 0; n < CLIENTS; n++) {
    store.users.push({ id: `bench_client_${n}`, clerkUserId: `clerk_bench_client_${n}`, role: 'client', email: `c${n}@example.invalid`, name: `c${n}`, accountType: 'individual', createdAt: AT });
    store.userRoleMemberships.push({ userId: `bench_client_${n}`, role: 'client', createdAt: AT });
    store.files.push({ fileId: `bench_art_${n}`, ownerId: `bench_client_${n}`, purpose: 'artwork', state: 'ready', objectKey: `c/${n}.pdf`,
      declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'a.pdf', size: 100, createdAt: AT,
      detected: { pageCount: 4 }, artworkCheck: { status: 'passed' }, references: [] });
  }
  const [order] = store.orders, [line] = store.orderLineItems, [job] = store.orderJobs;
  for (let n = 0; n < ORDERS; n++) {
    const supplierId = shops[n % SHOPS], clientId = `bench_client_${n % CLIENTS}`;
    const copy = { ...structuredClone(order), id: `bench_order_${n}`, clientId, supplierId, state: 'completed' };
    copy.payoutMilestones = createPayoutMilestones(copy, { version: 2 });
    store.orders.push(copy);
    store.orderLineItems.push({ ...structuredClone(line), id: `bench_line_${n}`, orderId: copy.id, jobId: `bench_job_${n}`, supplierId });
    store.orderJobs.push({ ...structuredClone(job), id: `bench_job_${n}`, orderId: copy.id, supplierId, state: 'completed' });
  }
  store.files.push({ fileId: 'art_client', ownerId: 'client', purpose: 'artwork', state: 'ready', objectKey: 'client/a.pdf',
    declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: 'a.pdf', size: 100, createdAt: AT,
    detected: { pageCount: 12 }, artworkCheck: { status: 'passed' }, references: [] });
  const draft = (await routeOrderMatch({ req: { method: 'POST' }, url: new URL('http://test/express/drafts'), store, user: { id: 'client', role: 'client' },
    id, now: () => AT_KNOCK, readBody: async () => ({ acceptFirst: true, supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
      files: [{ fileId: 'art_client', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] }) })).body;
  await db.transaction(() => saveStore(db, store));
  await db.query(`INSERT INTO notifications(id,user_id,type,created_at,position,data) SELECT 'bench_notice_'||i,'other','history',$2,i+10,
    jsonb_build_object('title','Historical notice','body',repeat('x',100)) FROM generate_series(1,$1::int)i`, [HISTORY, AT]);
  await db.query(`INSERT INTO audit_log(id,at,action,position,data) SELECT 'bench_audit_'||i,$2,'benchmark.history',i+10,
    jsonb_build_object('detail',repeat('x',100)) FROM generate_series(1,$1::int)i`, [HISTORY, AT]);
  // Other clients' knock history on the same shop.
  await db.query(`INSERT INTO express_knocks(id,client_id,supplier_id,cart_id,facts,list_price_minor,distance_meters,status,created_at,expires_at,closed_at)
    SELECT 'bench_knock_'||i,'bench_client_'||(i % $1::int),'replacement','cart_x','{}',100,500,'expired',$2::timestamptz - (i||' minutes')::interval,
      $2::timestamptz - (i||' minutes')::interval + interval '15 minutes',$2::timestamptz - (i||' minutes')::interval + interval '15 minutes'
    FROM generate_series(20,20000)i`, [CLIENTS, AT_KNOCK]);
  await db.query('ANALYZE');
  const client = (await db.query("SELECT id, role, account_status FROM users WHERE id='client'")).rows[0];
  return { cartId: draft.cartId, client: { id: client.id, role: 'client' }, settings: store.settings };
}

async function knockOnce(database, { cartId, client, settings }, load) {
  await db.query("DELETE FROM express_knocks WHERE client_id='client'");
  const started = performance.now();
  const result = await database.transaction(() => createKnock(database, { client, at: AT_KNOCK, id, settings, body: { cartId, supplierId: 'replacement' },
    loadStore: (c, s) => load(c, s) }));
  return { ms: performance.now() - started, result };
}

try {
  const context = await seed();
  const counts = (await db.query(`SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM supplier_profiles)::int AS shops,
    (SELECT count(*) FROM orders)::int AS orders, (SELECT count(*) FROM files)::int AS files, (SELECT count(*) FROM notifications)::int AS notifications,
    (SELECT count(*) FROM audit_log)::int AS audit, (SELECT count(*) FROM express_knocks)::int AS knocks`)).rows[0];
  // Statement budget of one create and one read.
  const { db: traced, queries } = instrument(db);
  const scoped = (c, s) => loadKnockStore(traced, 'client', { cartId: c, supplierId: s, at: AT_KNOCK });
  await db.query("DELETE FROM express_knocks WHERE client_id='client'");
  const made = await db.transaction(() => createKnock(traced, { ...context, at: AT_KNOCK, id, body: { cartId: context.cartId, supplierId: 'replacement' }, loadStore: scoped }));
  const createStatements = queries.length;
  queries.length = 0;
  await readKnock(traced, { id: made.knock.id, clientId: 'client', at: AT_KNOCK, settings: context.settings });
  const readStatements = queries.length;
  const create = [], whole = [], read = [];
  for (let n = 0; n < SAMPLES + 1; n++) {
    const a = await knockOnce(db, context, (c, s) => loadKnockStore(db, 'client', { cartId: c, supplierId: s, at: AT_KNOCK }));
    const b = await knockOnce(db, context, () => loadStore(db));
    const started = performance.now();
    await readKnock(db, { id: a.result.knock.id, clientId: 'client', at: AT_KNOCK, settings: context.settings }).catch(() => null);
    const r = performance.now() - started;
    if (n) { create.push(a.ms); whole.push(b.ms); read.push(r); }
  }
  console.log(JSON.stringify({ seeded: counts,
    statements: { create: `${createStatements} queries + BEGIN, domain lock, COMMIT`, read: `${readStatements} queries, no transaction or lock` },
    timingsMs: { createScoped: stats(create), createWithWholeStoreLoad: stats(whole), read: stats(read) } }, null, 2));
} finally { await db.close(); }
