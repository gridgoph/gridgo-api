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

// The 13 services exactly as S1 (gridgo-api#569) seeded them, which is what
// production holds.
const S1 = JSON.parse(readFileSync(new URL("./fixtures/add-products-services-s1.json", import.meta.url), "utf8"));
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
    else assert.deepEqual(service.minimumOrder, byId(S1, service.id).minimumOrder, service.id);
  }
});

test("Q10: go-live is per-service data (auto for Documents and Plans, review for the rest); the global switch stays off", () => {
  assert.deepEqual(
    Object.fromEntries(seeded().map((s) => [s.id, s.goLive])),
    Object.fromEntries(S1.map((s) => [s.id, ["ap_document_printing", "ap_plans"].includes(s.id) ? "auto" : "review"])),
  );
  assert.deepEqual(defaultOperationalSettings().addProducts, { enabled: false, autoApprove: false });
  const store = { taxonomy: defaultTaxonomy() };
  const { id: _id, version: _v, ...flyers } = byId(seeded(), "ap_flyers");
  for (const goLive of [undefined, null, "live", true]) {
    const body = { ...structuredClone(flyers), goLive };
    if (goLive === undefined) delete body.goLive;
    assert.throws(() => validateAddProductsService(store, body), (e) => e.code === "invalid_template_table" && e.details.field === "goLive", String(goLive));
  }
});

test("A answers change nothing: apart from the listed changes, every service equals what S1 seeded", () => {
  const strip = (s) => {
    const copy = structuredClone(s);
    delete copy.goLive;
    if (["ap_document_printing", "ap_plans"].includes(copy.id)) delete copy.table.priceNote;
    if (copy.id === "ap_document_printing") { copy.table.rows = copy.table.rows.filter((r) => r.key === "bw"); }
    if (copy.id === "ap_plans") copy.table.columns.at(-1).express = { sizes: ["a0"] };
    if (copy.id === "ap_shirts") copy.minimumOrder = null;
    return copy;
  };
  const now = seeded().map(strip);
  const before = S1.map(strip);
  assert.deepEqual(now.map((s) => s.id), before.map((s) => s.id));
  assert.deepEqual(now, before);
});

test("the earlier-seed fingerprints are exactly the S1 rows", () => {
  for (const service of S1) assert.deepEqual(ADD_PRODUCTS_EARLIER_SEEDS[service.id], [addProductsServiceFingerprint(service)], service.id);
  assert.deepEqual(Object.keys(ADD_PRODUCTS_EARLIER_SEEDS).sort(), S1.map((s) => s.id).sort());
  // Order of keys and the version number do not matter; content does.
  const docs = byId(S1, "ap_document_printing");
  const reordered = Object.fromEntries(Object.entries(docs).reverse());
  assert.equal(addProductsServiceFingerprint({ ...reordered, version: 7 }), addProductsServiceFingerprint(docs));
  assert.notEqual(addProductsServiceFingerprint({ ...docs, subtitle: "A4 only" }), addProductsServiceFingerprint(docs));
});

test("the revision updates untouched seeded rows, skips edited ones, and is idempotent", () => {
  const stored = structuredClone(S1);
  byId(stored, "ap_flyers").subtitle = "A6 to A3";
  byId(stored, "ap_flyers").version = 2;
  byId(stored, "ap_plans").active = false;
  byId(stored, "ap_plans").version = 2;
  // A team save that left the content as seeded is still untouched content.
  byId(stored, "ap_shirts").version = 3;
  const report = reviseAddProductsServices(stored, seeded());
  assert.deepEqual(report.skipped, [{ id: "ap_flyers", version: 2 }, { id: "ap_plans", version: 2 }]);
  assert.deepEqual(report.updated.map((u) => u.id), S1.map((s) => s.id).filter((id) => !["ap_flyers", "ap_plans"].includes(id)));
  assert.deepEqual(byId(report.updated, "ap_shirts"), { id: "ap_shirts", fromVersion: 3, toVersion: 4 });
  for (const { id } of report.updated) {
    const { version, ...content } = byId(stored, id);
    const { version: _v, ...expected } = byId(seeded(), id);
    assert.deepEqual(content, expected, id);
    assert.equal(version, byId(report.updated, id).toVersion);
  }
  assert.equal(byId(stored, "ap_flyers").subtitle, "A6 to A3");
  assert.deepEqual(byId(stored, "ap_plans"), { ...byId(S1, "ap_plans"), active: false, version: 2 });

  const snapshot = structuredClone(stored);
  const again = reviseAddProductsServices(stored, seeded());
  assert.deepEqual(again.updated, []);
  assert.deepEqual(again.skipped, report.skipped);
  assert.deepEqual(stored, snapshot, "second run changes nothing");
});

test("a row the team already brought to this revision, or a row not seeded yet, is left alone", () => {
  const stored = [{ ...byId(seeded(), "ap_flyers"), version: 5 }];
  const report = reviseAddProductsServices(stored, seeded());
  assert.deepEqual(report, { updated: [], skipped: [] });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].version, 5);
});
