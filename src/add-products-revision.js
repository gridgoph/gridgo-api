/**
 * Catalogue revisions for seeded Add products services.
 *
 * The seed only appends missing services, so a revised definition (the CEO's
 * answers of 6 December 2026) would never reach the rows production already
 * holds. This brings a revision to a row only when nobody has changed it: the
 * row must still equal, field for field, a definition an earlier seed wrote.
 * Such a row takes the new definition and its version advances by one. A row
 * the team has edited (any field, including `active`) is left exactly as it
 * is and reported. A row that already equals the current definition is left
 * alone, so a second run changes nothing.
 *
 * Only `add_products_services` rows are touched. No listing, price, option,
 * snapshot or v1 product template is read or written here.
 */
import { createHash } from "node:crypto";

/** Canonical JSON: object keys sorted at every depth, so key order never matters. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** SHA-256 of a service's content. The version number is not content. */
export function addProductsServiceFingerprint(service) {
  const { version: _version, ...content } = service;
  return createHash("sha256").update(canonical(content)).digest("hex");
}

/**
 * Fingerprints of every definition an earlier seed wrote, per service ID.
 * Revision 1 is S1 (gridgo-api#569), whose exact rows are kept in
 * `tests/fixtures/add-products-services-s1.json`; a test proves these match.
 * When a later build revises the seeded definitions again, append the
 * fingerprint of each definition this build seeds; never remove one.
 */
export const ADD_PRODUCTS_EARLIER_SEEDS = Object.freeze({
  ap_document_printing: ["8781d130333f25a1f22ffe3cef20e805f05fa692d9908b68d8c6d6d81654eaa2"],
  ap_id_photos: ["34b2ae1b807dd9423faf876173d2fccb84dbff557204716f414780a506925857"],
  ap_booklets: ["10e9bc16733aaf2cd3a89d4d30b3422828f730c7110f6d449b93dd8d3a0d15b1"],
  ap_risograph: ["5d790f9041b6bb9e6119e3f9e9de5956acdadaa3d63ee2b7874b795889b3039e"],
  ap_binding_hardbound: ["17bdeaea652883913f52688e1aef52871d7db4c02af91413b8096dfddb5644c3"],
  ap_flyers: ["a8d17e0902ab531969191b9e76d446f9ebafbb5682a2dcdb211a7fc98015b9ed"],
  ap_brochures: ["4469fd6a11b7d51389e0908a381f2cfc049121cb07c0d665f39db01692295ea1"],
  ap_stickers: ["d835f2f4d9ba2e64abfc4bf3c4f37744c741ec0d5837d9a0584e7baa11e6350f"],
  ap_business_cards: ["e7684c8a7475891179e38373e1a2e8e0fac4e1544378df287af1222b77e321e0"],
  ap_posters_standees: ["ae39d7e8b21a150ac73922adad7f5a1f2f2dd00a84b712c79243051c19f75625"],
  ap_tarpaulins_banners: ["e9cbef699766368299746d57fa8cbb70847c2f38fbc39105aea74f11984980a5"],
  ap_plans: ["26507af5f6ee45a2e6fd431a7eace703cd6112b9ca4d4b6f7aa87d386af28f49"],
  ap_shirts: ["e2afcde21498e1419f43569aa72ab226bdf9985789f4c53462b8c766b7865980"],
});

/**
 * Bring each stored service that still equals an earlier seed up to the
 * current seeded definition, in place and in the seed's order. Returns
 * `{updated: [{id, fromVersion, toVersion}], skipped: [{id, version}]}`, where
 * `skipped` lists rows the team edited away from every seeded definition.
 */
export function reviseAddProductsServices(stored, seeded) {
  const updated = [];
  const skipped = [];
  for (const definition of seeded) {
    const index = stored.findIndex((row) => row.id === definition.id);
    if (index < 0) continue;
    const row = stored[index];
    const fingerprint = addProductsServiceFingerprint(row);
    if (fingerprint === addProductsServiceFingerprint(definition)) continue;
    if (!(ADD_PRODUCTS_EARLIER_SEEDS[definition.id] || []).includes(fingerprint)) {
      skipped.push({ id: row.id, version: row.version });
      continue;
    }
    const toVersion = row.version + 1;
    stored[index] = { ...structuredClone(definition), version: toVersion };
    updated.push({ id: row.id, fromVersion: row.version, toVersion });
  }
  return { updated, skipped };
}
