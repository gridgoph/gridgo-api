import { seedProductTemplatePhotos } from './product-template-media.js';
import { createObjectStorage } from './object-storage.js';
import { defaultProductTemplates } from './product-template-data.js';
import { defaultAddProductsServices, defaultCategoryAddProducts } from './add-products.js';
import { reviseAddProductsServices } from './add-products-revision.js';
import { seedLegalDocuments } from './legal.js';
import { fileURLToPath } from "node:url";

import { createDatabase } from "./database.js";
import { loadStore, saveStore } from "./postgres-store.js";
import { referenceData } from "./reference-data.js";

function appendMissing(target, definitions, key) {
  const existing = new Set(target.map((record) => record[key]));
  for (const definition of definitions) {
    if (!existing.has(definition[key])) target.push(structuredClone(definition));
  }
}

/**
 * Bring a reference row back into line with what this build ships.
 *
 * Appending only was making the seed inert as well as idempotent: a starter
 * template seeded once kept whatever it had, so a corrected price or a field
 * added by a later migration never reached it. Lovis's "back-to-back, x2 the
 * price" was seeded before the column that could hold a multiplier existed,
 * and re-running the seed left it silently free.
 *
 * Reference data is the platform's own to restate -- a starter is a template
 * this build defines, not something a shop wrote. A shop's own board is a
 * separate copy taken at the moment it added a listing, so nothing a supplier
 * or client owns is touched here. The taxonomy keeps the append-only rule
 * instead, because shops have already stored codes against it.
 */
function replaceAll(target, definitions) {
  // Wholesale rather than field-by-field. These rows carry unique orderings
  // among themselves, so patching them one at a time collides with the rows
  // not yet patched -- and a template the build has dropped should leave
  // rather than linger with a stale ordering around it.
  target.length = 0;
  for (const definition of definitions) target.push(structuredClone(definition));
}

/**
 * The only tables the seed writes. It loads the whole store to read what is
 * already there, and loading re-derives shops' listing durations (and their
 * approved snapshots) from their current hours; the seed must never persist
 * that or any other shop, order or account row. Legal documents are written
 * separately by seedLegalDocuments.
 */
export const SEED_TABLES = Object.freeze([
  "platform_settings", "catalog_products", "taxonomy_categories", "taxonomy_category_aliases", "taxonomy_subcategories",
  "taxonomy_materials", "taxonomy_finishes", "product_templates", "add_products_services", "zones",
  "accepted_file_formats", "listing_starters", "listing_starter_groups", "listing_starter_options",
]);

/**
 * Returns what the seed did to existing Add products services:
 * `{addProductsServices: {updated: [{id, fromVersion, toVersion}], skipped: [{id, version}]}}`.
 */
export async function seedReferenceData(database) {
  return database.transaction(async () => {
    await seedLegalDocuments(database);
    const store = await loadStore(database);
    const reference = referenceData();
    appendMissing(store.catalog, reference.catalog, "id");
    store.productTemplates ||= [];
    appendMissing(store.productTemplates, defaultProductTemplates(), "id");
    for (const key of ["categories", "categoryAliases", "subcategories", "materials", "finishes"]) {
      appendMissing(store.taxonomy[key], reference.taxonomy[key], "code");
    }
    // Add products services live in their own table, which no v1 code reads.
    // Missing IDs are appended as seed-owned. A row the seed provably owns
    // takes this build's revision; anything staff ever saved (or a
    // switched-off service) is kept as it is and reported. A service never stores its category; it follows
    // its live subcategory.
    store.addProductsServices ||= [];
    const subcategoryCodes = new Set(store.taxonomy.subcategories.map((s) => s.code));
    const services = defaultAddProductsServices().filter((s) => subcategoryCodes.has(s.subcategoryCode));
    // Every service a staff save ever touched, read straight from the audit
    // log rather than from whatever part of it the store holds.
    const staffSaved = new Set((await database.query(
      "SELECT DISTINCT entity_id FROM audit_log WHERE action IN ('add_products_service.save', 'add_products_service.big_order_limit_update') AND entity_type = 'add_products_service'",
    )).rows.map((r) => r.entity_id));
    const addProductsServices = reviseAddProductsServices(store.addProductsServices, services, { staffSaved });
    appendMissing(store.addProductsServices, services.map((s) => ({ ...s, seededVersion: s.version })), "id");
    // Category card text for Add products: filled only where a category has
    // none, so a Super Admin edit (including a deliberate null) survives.
    for (const [code, fields] of Object.entries(defaultCategoryAddProducts())) {
      const category = store.taxonomy.categories.find((c) => c.code === code);
      if (!category) continue;
      for (const [field, value] of Object.entries(fields)) {
        if (!Object.hasOwn(category, field)) category[field] = value;
      }
    }
    store.settings ||= {};
    for (const [key, value] of Object.entries(reference.settings)) {
      if (!Object.hasOwn(store.settings, key)) store.settings[key] = structuredClone(value);
    }
    appendMissing(store.zones, reference.zones, "code");
    store.acceptedFileFormats ||= [];
    store.listingStarters ||= [];
    store.listingStarterGroups ||= [];
    store.listingStarterOptions ||= [];
    appendMissing(store.acceptedFileFormats, reference.acceptedFileFormats, "code");
    // The template orderings are unique among themselves, so a reshuffle has
    // to pass through itself before it settles. The constraints are deferrable
    // for exactly this; nothing else in the seed needs it.
    await database.query("SET CONSTRAINTS listing_starter_groups_starter_id_sort_order_key, listing_starter_options_starter_group_id_sort_order_key DEFERRED");
    replaceAll(store.listingStarters, reference.listingStarters);
    replaceAll(store.listingStarterGroups, reference.listingStarterGroups);
    replaceAll(store.listingStarterOptions, reference.listingStarterOptions);
    await saveStore(database, store, { tables: SEED_TABLES });
    return { addProductsServices };
  });
}

async function main() {
  if (process.argv.includes("--reset")) {
    throw new Error("--reset was removed. The PostgreSQL seed is idempotent and never deletes user or operational data.");
  }
  const database = createDatabase(process.env);
  try {
    await database.assertReady();
    const { addProductsServices } = await seedReferenceData(database);
    for (const { id, fromVersion, toVersion } of addProductsServices.updated)
      console.log(`Add products service ${id}: updated to this build's catalogue (version ${fromVersion} -> ${toVersion}).`);
    for (const { id, version } of addProductsServices.skipped)
      console.log(`Add products service ${id}: skipped, saved by the team (version ${version} kept as it is).`);
    if (process.env.MINIO_ENDPOINT) await seedProductTemplatePhotos(createObjectStorage(process.env));
    console.log("Seeded GRIDGO platform reference data (no users or operational records).\n");
  } finally {
    await database.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
