// Short-lived, strictly bounded LRU of 1200px RGB page rasters keyed by
// immutable (fileId, objectKey, size). Lets upload-time source analysis and
// interactive Express preview/setting tweaks share decoded PDF pages without
// re-rasterizing the same file twice.

export const MAX_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_ENTRIES = 8;
const TTL_MS = 30_000;

const entries = new Map();
let totalBytes = 0;

function keyFor(file) {
  if (!file?.fileId || !file?.objectKey || !Number.isSafeInteger(file?.size)) return null;
  return `${file.fileId}:${file.objectKey}:${file.size}`;
}

function evict(key) {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  totalBytes -= entry.bytes;
}

function pruneExpired(now = Date.now()) {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) evict(key);
  }
}

export function getCachedSourceRasters(file) {
  const key = keyFor(file);
  if (!key) return null;
  const now = Date.now();
  const entry = entries.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    evict(key);
    return null;
  }
  // Refresh LRU recency.
  entries.delete(key);
  entry.expiresAt = now + TTL_MS;
  entries.set(key, entry);
  return entry;
}

export function hasCachedSourceRasters(file) {
  return getCachedSourceRasters(file) !== null;
}

export function setCachedSourceRasters(file, { total, pages }) {
  const key = keyFor(file);
  if (!key || !Array.isArray(pages) || !pages.length) return;
  const bytes = pages.reduce((sum, page) => sum + (page.pixels?.byteLength || 0), 0);
  if (bytes <= 0 || bytes > MAX_CACHE_BYTES) return;
  const now = Date.now();
  pruneExpired(now);
  evict(key);
  while ((totalBytes + bytes > MAX_CACHE_BYTES || entries.size >= MAX_ENTRIES) && entries.size > 0) {
    const oldestKey = entries.keys().next().value;
    evict(oldestKey);
  }
  entries.set(key, { total, pages, bytes, expiresAt: now + TTL_MS });
  totalBytes += bytes;
}

export function clearCachedSourceRasters() {
  entries.clear();
  totalBytes = 0;
}
