// Post-deploy rerun of the supplier service stop backfill: catches a staff
// suspension the old server made while the new one rolled out. Idempotent; see
// migrations/1796490000000_supplier_service_stops.js.
import { createDatabase } from './database.js';
import { SERVICE_STOP_BACKFILL_SQL } from '../migrations/1796490000000_supplier_service_stops.js';

const database = createDatabase();
try {
  const result = await database.transaction(() => database.query(SERVICE_STOP_BACKFILL_SQL));
  console.log(JSON.stringify({ stopsWritten: result.rowCount }));
} finally {
  await database.close();
}
