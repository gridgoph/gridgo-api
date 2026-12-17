/**
 * The projection graphs `saveStore` refuses (src/postgres-store.js marks them).
 * Kept import-free so pure readers can ask without loading the store adapter.
 */
export const readOnlyStores = new WeakSet();

/** True for every projection graph that saveStore refuses. */
export const isReadOnlyStore = (store) => readOnlyStores.has(store);
