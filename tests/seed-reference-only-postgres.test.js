import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database.js";
import { loadStore, saveStore } from "../src/postgres-store.js";
import { seedReferenceData } from "../src/seed.js";
import { resetDatabase } from "./fixtures/reset-database.js";
import { fixture, id, audit } from "./fixtures/reschedule.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultAcceptedFileFormats, referenceData } from "../src/reference-data.js";
import { defaultProductTemplates } from "../src/product-template-data.js";
import { defaultAddProductsServices, defaultCategoryAddProducts } from "../src/add-products.js";
import { listingSnapshot } from "../src/catalog-review-state.js";
import { defaultShopSchedule } from "../src/availability.js";
import { routeShopHours } from "../src/shop-hours.js";
import { LEGAL_SLOTS } from "../src/legal.js";

const DATABASE_URL = process.env.DATABASE_URL;
const RESET = "TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services, catalog_products, zones, listing_starters RESTART IDENTITY CASCADE";

// The tables the seed owns. Every other table in the schema is operational
// (or written by its own path, like legal documents and migration
// bookkeeping), and a seed run must leave each of its rows as it found them.
const SEED_OWNED = new Set([
  "catalog_products", "product_templates", "add_products_services", "taxonomy_categories", "taxonomy_category_aliases",
  "taxonomy_subcategories", "taxonomy_materials", "taxonomy_finishes", "platform_settings", "zones",
  "accepted_file_formats", "listing_starters", "listing_starter_groups", "listing_starter_options",
  "legal_documents", "legal_versions", "pgmigrations", "store_collection_counts",
]);
// Bookkeeping that the seed's own tables move; checked separately.
const BOOKKEEPING = new Set(["pgmigrations", "store_collection_counts"]);

async function tables(db) {
  const { rows } = await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
  return rows.map((r) => r.tablename);
}

// Row count, every row's content and every row's xmin: an UPDATE that writes
// the same values still moves xmin, so this also catches no-op rewrites.
async function fingerprint(db, names) {
  const out = {};
  for (const name of names) {
    const { rows } = await db.query(`SELECT xmin::text AS xmin, to_jsonb(t)::text AS row FROM ${name} t ORDER BY 2`);
    out[name] = { count: rows.length, rows };
  }
  // The scoped-save collection counts of every operational table.
  out.store_collection_counts = (await db.query(`SELECT xmin::text AS xmin, to_jsonb(t)::text AS row FROM store_collection_counts t
    WHERE NOT (name = ANY($1::text[])) ORDER BY 2`, [[...SEED_OWNED]])).rows;
  return out;
}

const listingRows = async (db) => (await db.query(`SELECT id, version, base_price_minor, turnaround_days, turnaround_minutes,
    turnaround_hours, approved_snapshot, review_status, template_data, xmin::text AS xmin FROM supplier_catalog_items ORDER BY id`)).rows;

/**
 * Shops on the platform's reference data. The supplier works ten hours a day
 * and has three day-based listings:
 * - Flyers approved at one day, with a pending two-day draft,
 * - a listing made from a v1 product template,
 * - a listing added from an Add products service.
 */
async function populated(db) {
  const s = fixture();
  s.productTemplates = defaultProductTemplates();
  s.taxonomy = defaultTaxonomy();
  for (const c of s.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  s.acceptedFileFormats = defaultAcceptedFileFormats();
  s.supplierProfiles.find((p) => p.userId === "supplier").schedule = defaultShopSchedule();
  const flyer = Object.assign(s.catalogItems.find((i) => i.id === "item_supplier"),
    { turnaroundMode: "override", turnaroundDays: 1, turnaroundMinutes: 600, turnaroundHours: 10, reviewStatus: "approved" });
  flyer.approvedSnapshot = listingSnapshot(s, flyer);
  Object.assign(flyer, { turnaroundDays: 2, turnaroundMinutes: 1200, turnaroundHours: 20, reviewStatus: "pending" });
  const template = defaultProductTemplates()[0];
  const copy = (fields) => ({ ...structuredClone(flyer), approvedSnapshot: null, reviewStatus: "approved", ...fields });
  s.catalogItems.push(copy({ id: "item_v1_template", name: "Template listing", turnaroundDays: 3, turnaroundMinutes: 1800,
    turnaroundHours: 30, templateData: { templateId: template.id, templateVersion: template.version }, sortOrder: 1 }));
  s.catalogItems.push(copy({ id: "item_add_products", name: "Add products flyer", turnaroundDays: 2, turnaroundMinutes: 1200,
    turnaroundHours: 20, templateData: { addProductsServiceId: "ap_flyers" }, sortOrder: 2 }));
  await db.transaction(() => saveStore(db, s));
}

// The real shop-hours route and the full-store save the API runs it in.
// In-process, so the API's one-second save upkeep cannot run before the seed.
async function shopWorksNineHours(db) {
  const schedule = defaultShopSchedule();
  for (const day of schedule.week) day.closesMinute = 17 * 60;
  await db.transaction(async () => {
    const store = await loadStore(db);
    const user = store.users.find((u) => u.id === "supplier");
    const result = await routeShopHours({ req: { method: "PATCH" }, url: new URL("http://api.test/me/shop-hours"), store, user,
      readBody: async () => ({ expectedVersion: 1, schedule }), now: () => new Date().toISOString(), id, audit });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    await saveStore(db, store);
  });
}

const dirty = async (db) => (await db.query("SELECT dirty FROM store_production_normalization WHERE singleton")).rows[0].dirty;

test("seed after a shop changes its working-day hours rewrites no listing, snapshot or operational row", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, RESET);
  await seedReferenceData(db);
  await populated(db);
  await shopWorksNineHours(db);
  const before = await listingRows(db);
  assert.equal(before.find((r) => r.id === "item_supplier").turnaround_minutes, 1200, "the hours change itself leaves the stored listing");
  assert.equal(before.find((r) => r.id === "item_supplier").approved_snapshot.item.turnaroundMinutes, 600);
  assert.equal(await dirty(db), true, "the hours change leaves its re-derivation to the API's save upkeep");
  const operational = (await tables(db)).filter((name) => !SEED_OWNED.has(name));
  const beforeAll = await fingerprint(db, operational);

  await seedReferenceData(db);

  assert.deepEqual(await listingRows(db), before, "no listing, approved snapshot or listing version changed");
  assert.deepEqual(await fingerprint(db, operational), beforeAll, "no operational row was written");
  assert.equal(await dirty(db), true, "the seed leaves the pending re-derivation to the save upkeep");
});

test("seed is idempotent on a populated database and writes no operational table", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, RESET);
  await seedReferenceData(db);
  await populated(db);
  await shopWorksNineHours(db);
  await seedReferenceData(db);
  const all = await tables(db);
  const once = await fingerprint(db, all);
  const report = await seedReferenceData(db);
  assert.deepEqual(report.addProductsServices.updated, []);
  assert.deepEqual(await fingerprint(db, all), once, "a second run writes no row of any table");
});

test("seed fills a fresh empty database with all of its reference data", { skip: !DATABASE_URL }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  // A database that has only been migrated: every table the seed fills is empty,
  // listed here independently of the seed's own allowlist.
  const owned = [...SEED_OWNED].filter((name) => !BOOKKEEPING.has(name));
  await resetDatabase(db, `TRUNCATE users, legal_acceptances, ${owned.join(", ")} RESTART IDENTITY CASCADE`);
  for (const name of owned) assert.equal(Number((await db.query(`SELECT count(*) FROM ${name}`)).rows[0].count), 0, `${name} starts empty`);
  const empty = Object.fromEntries(await Promise.all(["supplier_catalog_items", "orders", "users", "audit_log", "notifications"]
    .map(async (name) => [name, Number((await db.query(`SELECT count(*) FROM ${name}`)).rows[0].count)])));
  await seedReferenceData(db);
  const store = await db.transaction(() => loadStore(db));
  const reference = referenceData();
  const ids = (rows, key) => rows.map((r) => r[key]).sort();
  assert.deepEqual(ids(store.catalog, "id"), ids(reference.catalog, "id"));
  for (const key of ["categories", "categoryAliases", "subcategories", "materials", "finishes"]) {
    assert.deepEqual(ids(store.taxonomy[key], "code"), ids(reference.taxonomy[key], "code"), key);
  }
  assert.deepEqual(ids(store.productTemplates, "id"), ids(defaultProductTemplates(), "id"));
  const codes = new Set(reference.taxonomy.subcategories.map((s) => s.code));
  assert.deepEqual(ids(store.addProductsServices, "id"), ids(defaultAddProductsServices().filter((s) => codes.has(s.subcategoryCode)), "id"));
  assert.deepEqual(ids(store.zones, "code"), ids(reference.zones, "code"));
  assert.deepEqual(ids(store.acceptedFileFormats, "code"), ids(reference.acceptedFileFormats, "code"));
  assert.deepEqual(ids(store.listingStarters, "id"), ids(reference.listingStarters, "id"));
  assert.equal(store.listingStarterGroups.length, reference.listingStarterGroups.length);
  assert.equal(store.listingStarterOptions.length, reference.listingStarterOptions.length);
  for (const key of Object.keys(reference.settings)) assert.ok(Object.hasOwn(store.settings, key), key);
  for (const name of owned) assert.ok(Number((await db.query(`SELECT count(*) FROM ${name}`)).rows[0].count) > 0, `${name} is seeded`);
  const legal = (await db.query("SELECT d.id, v.version, v.placeholder FROM legal_documents d JOIN legal_versions v ON v.document_id = d.id ORDER BY d.id")).rows;
  assert.deepEqual(legal, LEGAL_SLOTS.map(([id]) => ({ id, version: 1, placeholder: true })).sort((a, b) => a.id.localeCompare(b.id)));
  for (const [name, count] of Object.entries(empty)) {
    assert.equal(Number((await db.query(`SELECT count(*) FROM ${name}`)).rows[0].count), count, `${name} gains no rows`);
  }
});
