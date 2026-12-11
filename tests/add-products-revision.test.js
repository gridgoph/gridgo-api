import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultAddProductsServices, validateAddProductsService } from "../src/add-products.js";
import {
  ADD_PRODUCTS_EARLIER_SEEDS,
  addProductsServiceFingerprint,
  reviseAddProductsServices,
} from "../src/add-products-revision.js";
import { defaultTaxonomy } from "../src/taxonomy.js";
import { defaultOperationalSettings } from "../src/operational-model.js";

// The 13 services as S1 (gridgo-api#569) and revision 2 seeded them.
const S1 = JSON.parse(readFileSync(new URL("./fixtures/add-products-services-s1.json", import.meta.url), "utf8"));
const R2 = JSON.parse(readFileSync(new URL("./fixtures/add-products-services-r2.json", import.meta.url), "utf8"));
const seeded = () => defaultAddProductsServices();
const byId = (list, id) => list.find((s) => s.id === id);
const Q4 = "Clients pay these prices. You can lower a price in chat anytime. Big jobs above the limit can be talked over in chat.";

test("every revised service validates", () => {
  const store = { taxonomy: defaultTaxonomy() };
  for (const service of seeded()) {
    const { id: _id, version: _version, ...body } = service;
    assert.doesNotThrow(() => validateAddProductsService(store, body), service.id);
  }
});

test("Q3: Document printing has Light colour and Full colour rows, one Express tier each; auto colour detection note kept", () => {
  const docs = byId(seeded(), "ap_document_printing");
  assert.deepEqual(
    docs.table.rows.map((r) => [r.key, r.label, r.express]),
    [["bw", "B&W", { tiers: ["bw"] }], ["light", "Light colour", { tiers: ["light"] }], ["full", "Full colour", { tiers: ["full"] }]],
  );
  assert.ok(docs.table.notes.includes("GRIDGO checks each page's colour, so students pay B&W for pages without colour."));
});

test("Q4: Documents and Plans carry the CEO's note exactly; every other open service keeps the base-price note", () => {
  for (const service of seeded().filter((s) => s.status === "open")) {
    const s1 = byId(S1, service.id);
    if (["ap_document_printing", "ap_plans"].includes(service.id)) assert.deepEqual(service.table.priceNote, { title: null, body: Q4 }, service.id);
    else assert.deepEqual(service.table.priceNote, s1.table.priceNote, service.id);
  }
});

test("Q6: Plans pairs a 36x42 sheet with A0 in one column", () => {
  const plans = byId(seeded(), "ap_plans");
  assert.deepEqual(plans.table.columns.at(-1), { key: "a0", label: "A0", hint: "36×42", express: { sizes: ["a0", "36x42"] } });
  assert.equal(plans.table.columns.length, 4, "no new column; the pair shares one box");
});

test("Q12: Shirts has the minimum-order control; the other services keep exactly the minimum S1 seeded", () => {
  for (const service of seeded()) {
    if (service.id === "ap_shirts") assert.deepEqual(service.minimumOrder, { default: 1, word: "shirts", hint: "Smallest order you take" });
    else if (service.id === "ap_jackets") assert.equal(service.minimumOrder, null);
    else assert.deepEqual(service.minimumOrder, byId(S1, service.id).minimumOrder, service.id);
  }
});

test("Q10: go-live is per-service data (auto for Documents and Plans, review for the rest); the global switch stays off", () => {
  assert.deepEqual(
    Object.fromEntries(seeded().map((s) => [s.id, s.goLive])),
    Object.fromEntries([...S1.map((s) => s.id), "ap_jackets"].map((id) => [id, ["ap_document_printing", "ap_plans"].includes(id) ? "auto" : "review"])),
  );
  assert.deepEqual(defaultOperationalSettings().addProducts, { enabled: false, autoApprove: false });
  const store = { taxonomy: defaultTaxonomy() };
  const { id: _id, version: _v, ...flyers } = byId(seeded(), "ap_flyers");
  for (const goLive of [null, "live", true]) {
    const body = { ...structuredClone(flyers), goLive };
    assert.throws(() => validateAddProductsService(store, body), (e) => e.code === "invalid_template_table" && e.details.field === "goLive", String(goLive));
  }
});

test("A answers change nothing: apart from the listed changes, every service equals what S1 seeded", () => {
  const strip = (s) => {
    const copy = structuredClone(s);
    delete copy.goLive;
    copy.bigOrderLimit = null;
    if (["ap_document_printing", "ap_plans"].includes(copy.id)) delete copy.table.priceNote;
    if (copy.id === "ap_document_printing") { copy.table.rows = copy.table.rows.filter((r) => r.key === "bw"); }
    if (copy.id === "ap_plans") copy.table.columns.at(-1).express = { sizes: ["a0"] };
    if (copy.id === "ap_shirts") copy.minimumOrder = null;
    return copy;
  };
  const now = seeded().filter((s) => s.id !== "ap_jackets").map(strip);
  const before = S1.map(strip);
  assert.deepEqual(now.map((s) => s.id), before.map((s) => s.id));
  assert.deepEqual(now, before);
});

test("the earlier-seed fingerprints cover S1 and revision 2 rows", () => {
  for (const service of S1) {
    assert.deepEqual(
      ADD_PRODUCTS_EARLIER_SEEDS[service.id],
      [
        addProductsServiceFingerprint(service),
        addProductsServiceFingerprint(byId(R2, service.id)),
        // Revision 3 (gridgo-api#562) seeded Business cards at 500 pcs; revision 4 raises it to 1,000.
        ...(service.id === "ap_business_cards"
          ? [addProductsServiceFingerprint({ ...byId(seeded(), service.id), bigOrderLimit: { quantity: 500, unit: "pcs" } })]
          : []),
      ],
      service.id,
    );
  }
  assert.deepEqual(Object.keys(ADD_PRODUCTS_EARLIER_SEEDS).sort(), S1.map((s) => s.id).sort());
  // Revision 2 rows also upgrade cleanly to revision 3 when seed-owned.
  const r2Stored = R2.map((s) => ({ ...structuredClone(s), version: 2, seededVersion: 2 }));
  const r2Report = reviseAddProductsServices(r2Stored, seeded());
  assert.equal(r2Report.skipped.length, 0);
  assert.deepEqual(
    r2Report.updated.map((u) => u.id),
    ["ap_document_printing", "ap_flyers", "ap_brochures", "ap_stickers", "ap_business_cards", "ap_plans", "ap_shirts"],
  );
  // Revision 3 rows as production holds them: only a seed-owned Business cards
  // row still at 500 pcs moves to 1,000; a staff-edited limit and every other
  // product are left exactly as they are.
  const r3 = () => seeded().map((s) => ({
    ...s,
    ...(s.id === "ap_business_cards" ? { bigOrderLimit: { quantity: 500, unit: "pcs" } } : {}),
    version: 3,
    seededVersion: 3,
  }));
  const r3Stored = r3();
  const r3Report = reviseAddProductsServices(r3Stored, seeded());
  assert.deepEqual(r3Report, { updated: [{ id: "ap_business_cards", fromVersion: 3, toVersion: 4 }], skipped: [] });
  assert.deepEqual(byId(r3Stored, "ap_business_cards").bigOrderLimit, { quantity: 1000, unit: "pcs" });
  assert.deepEqual(r3Stored.filter((s) => s.id !== "ap_business_cards"), r3().filter((s) => s.id !== "ap_business_cards"));
  const staffEdited = r3();
  const cards = byId(staffEdited, "ap_business_cards");
  Object.assign(cards, { bigOrderLimit: { quantity: 700, unit: "pcs" }, version: 4, seededVersion: null });
  const staffReport = reviseAddProductsServices(staffEdited, seeded());
  assert.deepEqual(staffReport, { updated: [], skipped: [{ id: "ap_business_cards", version: 4 }] });
  assert.deepEqual(cards.bigOrderLimit, { quantity: 700, unit: "pcs" });
  // Order of keys and the version number do not matter; content does.
  const docs = byId(S1, "ap_document_printing");
  const reordered = Object.fromEntries(Object.entries(docs).reverse());
  assert.equal(addProductsServiceFingerprint({ ...reordered, version: 7 }), addProductsServiceFingerprint(docs));
  assert.notEqual(addProductsServiceFingerprint({ ...docs, subtitle: "A4 only" }), addProductsServiceFingerprint(docs));
});

test("the revision updates rows the first seed wrote and nobody saved, skips every staff save, and is idempotent", () => {
  const stored = structuredClone(S1);
  byId(stored, "ap_flyers").subtitle = "A6 to A3";
  byId(stored, "ap_flyers").version = 2;
  byId(stored, "ap_plans").active = false;
  byId(stored, "ap_plans").version = 2;
  // Staff saved Shirts and then restored its exact seeded content: a staff
  // save, so it stays as it is even though the content equals the seed.
  byId(stored, "ap_shirts").version = 3;
  // Still at version 1, but the audit log holds a staff save for it.
  const staffSaved = new Set(["ap_id_photos"]);
  const report = reviseAddProductsServices(stored, seeded(), { staffSaved });
  const kept = ["ap_id_photos", "ap_flyers", "ap_plans", "ap_shirts"];
  assert.deepEqual(report.skipped, [{ id: "ap_id_photos", version: 1 }, { id: "ap_flyers", version: 2 }, { id: "ap_plans", version: 2 }, { id: "ap_shirts", version: 3 }]);
  assert.deepEqual(report.updated, S1.filter((s) => !kept.includes(s.id)).map((s) => ({ id: s.id, fromVersion: 1, toVersion: 2 })));
  for (const { id } of report.updated) assert.deepEqual(byId(stored, id), { ...byId(seeded(), id), version: 2, seededVersion: 2 }, id);
  for (const id of kept) {
    const before = structuredClone(S1).find((s) => s.id === id);
    if (id === "ap_flyers") Object.assign(before, { subtitle: "A6 to A3", version: 2 });
    if (id === "ap_plans") Object.assign(before, { active: false, version: 2 });
    if (id === "ap_shirts") before.version = 3;
    assert.deepEqual(byId(stored, id), before, id);
  }

  const snapshot = structuredClone(stored);
  const again = reviseAddProductsServices(stored, seeded(), { staffSaved });
  assert.deepEqual(again.updated, []);
  assert.deepEqual(again.skipped, report.skipped);
  assert.deepEqual(stored, snapshot, "second run changes nothing");
});

test("seed ownership is recorded on the rows a revision writes; a later staff save ends it", () => {
  const stored = structuredClone(S1);
  reviseAddProductsServices(stored, seeded());
  assert.ok(stored.every((s) => s.seededVersion === s.version && s.version === 2));
  // A later revision reaches an owned row by its marker, whatever its version.
  const next = seeded().map((s) => ({ ...s, subtitle: `${s.subtitle}.` }));
  const earlier = { ...ADD_PRODUCTS_EARLIER_SEEDS };
  for (const s of seeded()) earlier[s.id] = [...(earlier[s.id] || []), addProductsServiceFingerprint(s)];
  // A staff PUT writes a new version without the marker.
  const docs = byId(stored, "ap_document_printing");
  Object.assign(docs, { version: 3, seededVersion: null });
  const report = reviseAddProductsServices(stored, next, { earlier });
  assert.deepEqual(report.skipped, [{ id: "ap_document_printing", version: 3 }]);
  assert.equal(report.updated.length, 12);
  assert.ok(report.updated.every((u) => u.fromVersion === 2 && u.toVersion === 3));
  assert.equal(byId(stored, "ap_flyers").seededVersion, 3);
  // A marked row whose content changed without a new version (a direct
  // database edit) is not the seed's either.
  byId(stored, "ap_flyers").subtitle = "Edited in SQL";
  for (const s of next) earlier[s.id] = [...earlier[s.id], addProductsServiceFingerprint(s)];
  const third = next.map((s) => ({ ...s, name: `${s.name}!` }));
  const later = reviseAddProductsServices(stored, third, { earlier });
  assert.deepEqual(later.skipped.map((s) => s.id), ["ap_document_printing", "ap_flyers"]);
  assert.equal(later.updated.length, 11);
  assert.equal(byId(stored, "ap_flyers").subtitle, "Edited in SQL");
});

test("a row staff saved with this revision's content is still reported and never rewritten", () => {
  const stored = [{ ...byId(seeded(), "ap_flyers"), version: 5 }];
  const before = structuredClone(stored);
  const report = reviseAddProductsServices(stored, seeded());
  assert.deepEqual(report, { updated: [], skipped: [{ id: "ap_flyers", version: 5 }] });
  assert.deepEqual(stored, before);
});

test("the seed marker is not content: the fingerprint ignores it", () => {
  const docs = byId(S1, "ap_document_printing");
  assert.equal(addProductsServiceFingerprint({ ...docs, seededVersion: 4 }), addProductsServiceFingerprint(docs));
});
