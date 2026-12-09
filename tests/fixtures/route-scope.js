import { loadStore, saveStore } from '../../src/postgres-store.js';
import { AT } from './reschedule.js';
import { SAVE_AT } from './save-parity.js';

export async function addCheckoutCart(db, cartId, { multi = false, at = SAVE_AT } = {}) {
  await db.transaction(async () => {
    const store = await loadStore(db);
    const dropoff = { lat: 7.07, lng: 125.61, label: 'Fixture dropoff' };
    store.carts.push({ id: cartId, clientId: 'client', state: 'draft', version: 1, serviceLevel: 'standard',
      fulfillmentMode: 'delivery', defaultDropoff: dropoff, ...(multi ? { deadline: new Date(at + 5 * 86400000).toISOString() } : {}), createdAt: AT, updatedAt: AT });
    const file = { ownerId: 'client', state: 'ready', originalFilename: 'fixture.pdf', declaredContentType: 'application/pdf',
      detectedContentType: 'application/pdf', size: 100, createdAt: AT };
    store.files.push({ ...file, fileId: `${cartId}_art`, objectKey: `private/${cartId}_art`,
      purpose: 'artwork', artworkCheck: { status: 'passed' } });
    store.files.push({ ...file, fileId: `${cartId}_proof`, objectKey: `private/${cartId}_proof`, purpose: 'payment_proof' });
    for (const [sortOrder, supplierId] of (multi ? ['supplier', 'replacement'] : ['supplier']).entries()) {
      store.cartLines.push({ id: `${cartId}_${supplierId}`, cartId, supplierId, catalogItemId: `item_${supplierId}`,
        optionIds: [], quantity: 10, sortOrder, artworkFileId: `${cartId}_art`, structuredSpec: {},
        createdAt: AT, updatedAt: AT });
    }
    await saveStore(db, store);
  });
  return { payment: { method: 'qr_manual', proofFileId: `${cartId}_proof`, reference: `fixture-${cartId}` } };
}
