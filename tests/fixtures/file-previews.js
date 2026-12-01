import { setupOrders } from './order-reads.js';

export async function setupPreviews(db) {
  await setupOrders(db);
  await db.query(`UPDATE files SET data=data||'{"preview":{"status":"ready","size":100,"version":1}}'::jsonb
    WHERE purpose='artwork'`);
  await db.query(`UPDATE files SET detected_content_type='image/png' WHERE file_id='art_z_history'`);
}

