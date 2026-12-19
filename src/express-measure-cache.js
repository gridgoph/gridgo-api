// Raw per-page colour measurements of Express document pages, kept in the
// measuring worker's memory so one 300-DPI read of a page serves every later
// preview of the same upload: the upload-time head start, a changed colour
// mode, colour pages, page range, sides or copies, and the same bytes uploaded
// again by the same account.
//
// A measurement is a pure function of the uploaded bytes, the page, the paper
// placement and the colour thresholds. The key names all of them, so an entry
// can never answer for different inputs:
// - bytes: the owner's server-computed SHA-256 and size (older rows without a
//   hash use the immutable fileId, objectKey and size);
// - placement and thresholds: `measureGeometryKey`.
// Colour mode, colour pages, page range, sides and copies are applied to the
// measured numbers after the lookup and are not part of the key. Nothing is
// written to PostgreSQL or storage; a restart or a new release starts empty.

/** Bump when the page reader or the sampling changes what a page measures. */
export const MEASURE_CACHE_VERSION = 1;
const MAX_FILES = 256;
const MAX_GEOMETRIES_PER_FILE = 8;
const TTL_MS = 15 * 60_000;

const entries = new Map();

function fileKeyFor(file) {
  if (!file || !Number.isSafeInteger(file.size) || file.size <= 0) return null;
  if (typeof file.contentSha256 === 'string' && /^[a-f0-9]{64}$/.test(file.contentSha256) && file.ownerId) {
    return `c:${file.ownerId}:${file.contentSha256}:${file.size}`;
  }
  if (!file.fileId || !file.objectKey) return null;
  return `f:${file.fileId}:${file.objectKey}:${file.size}`;
}

/** Every request input that decides what a page measures; nothing else. */
export function measureGeometryKey(request) {
  const thresholds = request?.thresholds || {};
  return JSON.stringify([
    MEASURE_CACHE_VERSION,
    request?.express?.productType === 'plans' ? 'plans' : 'documents',
    request?.paper?.widthMilli ?? null,
    request?.paper?.heightMilli ?? null,
    request?.layout ?? null,
    request?.orientation ?? 'auto',
    thresholds.minSaturationBps ?? null,
    thresholds.minLightnessBps ?? null,
    thresholds.maxLightnessBps ?? null,
  ]);
}

function liveEntry(key, now = Date.now()) {
  const entry = entries.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(key);
    return null;
  }
  return entry;
}

/**
 * The page count, page boxes and measured pages known for this upload and
 * placement, or null. `measured` maps a page number to its three numbers.
 */
export function knownPageMeasures(file, geometryKey) {
  const key = fileKeyFor(file);
  if (!key) return null;
  const entry = liveEntry(key);
  if (!entry) return null;
  // Refresh recency: the newest uploads are the ones being previewed.
  entries.delete(key);
  entries.set(key, entry);
  return { total: entry.total, boxes: entry.boxes, measured: entry.geometries.get(geometryKey) || new Map() };
}

/** Remembers measured pages. `measuredByPage` maps page number to the measured numbers. */
export function rememberPageMeasures(file, { total, boxes }, geometryKey, measuredByPage) {
  const key = fileKeyFor(file);
  if (!key || !Number.isSafeInteger(total) || total < 1 || !(boxes instanceof Map) || !measuredByPage?.size) return;
  const now = Date.now();
  let entry = liveEntry(key, now);
  // A different page count means these are not the bytes the entry measured.
  if (entry && entry.total !== total) {
    entries.delete(key);
    entry = null;
  }
  if (!entry) {
    for (const [otherKey, other] of entries) if (other.expiresAt <= now) entries.delete(otherKey);
    while (entries.size >= MAX_FILES) entries.delete(entries.keys().next().value);
    entry = { total, boxes: new Map(boxes), geometries: new Map(), expiresAt: 0 };
  }
  let pages = entry.geometries.get(geometryKey);
  if (!pages) {
    while (entry.geometries.size >= MAX_GEOMETRIES_PER_FILE) entry.geometries.delete(entry.geometries.keys().next().value);
    pages = new Map();
    entry.geometries.set(geometryKey, pages);
  }
  for (const [page, measured] of measuredByPage) {
    pages.set(page, {
      strongColourBps: measured.strongColourBps,
      strongPixels: measured.strongPixels,
      sampledPixels: measured.sampledPixels,
    });
  }
  entry.expiresAt = now + TTL_MS;
  entries.delete(key);
  entries.set(key, entry);
}

export function clearPageMeasures() {
  entries.clear();
}

export function pageMeasureCacheSize() {
  return entries.size;
}
