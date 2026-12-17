import { clientsWaitingRecipients } from './clients-waiting.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';
import { loadExpressNotificationStore } from './postgres-store.js';
import { manilaDay } from './shop-availability.js';
import { supplierCanWork } from './supplier-verification.js';

// The first lifecycle tick at 07:00 Manila runs the pass. Retry failures
// during the hour. The database claim and notifications commit together,
// including on restart or when two replicas both reach 07:00.
export function createRecapSweep({ database, now, id, save }) {
  let completedDay;
  return async function sweepClientsWaitingRecap() {
    const at = now();
    if (new Date(at).getUTCHours() !== 23) return; // Manila is UTC+8
    const day = manilaDay(new Date(Date.parse(at) - 86400000).toISOString());
    if (completedDay === day) return;
    await database.transaction(async () => {
      const { rows } = await database.query(`WITH claimed AS (
          INSERT INTO express_demand_recap_runs(missed_day, processed_at)
          SELECT $1::date, $2 FROM platform_settings
          WHERE singleton AND settings #> '{clientsWaiting,enabled}' = 'true'::jsonb
          ON CONFLICT DO NOTHING RETURNING missed_day
        ), missed AS (
          SELECT DISTINCT shop_id, e.client_id
          FROM claimed
          JOIN express_demand_events e ON e.closed_matches ? $1::text
          CROSS JOIN LATERAL jsonb_array_elements_text(e.closed_matches -> $1::text) AS shops(shop_id)
        )
        SELECT shop_id, count(*)::int AS missed FROM missed GROUP BY shop_id`, [day, at]);
      if (!rows.length) return;
      const store = await loadExpressNotificationStore(database, { supplierIds: rows.map(r => r.shop_id), shopDevices: true });
      const profiles = new Map(store.supplierProfiles.map(p => [p.userId, p]));
      const users = new Map(store.users.map(u => [u.id, u]));
      const notices = [];
      const groups = new Set();
      const expiresAt = new Date(`${manilaDay(at)}T12:00:00+08:00`).toISOString();
      for (const { shop_id: shopId, missed } of rows) {
        const profile = profiles.get(shopId);
        if (!profile || profile.availability?.printerDemandPings === false || !supplierCanWork(store, shopId)) continue;
        const reviewData = users.get(shopId).reviewData === true;
        for (const userId of clientsWaitingRecipients(store, shopId)) {
          groups.add(reviewData);
          notices.push({ id: id('ntf'), userId, appRole: 'supplier', shopId, at, read: false, expiresAt,
            type: 'clients_waiting_recap', occurrenceKey: `clients-waiting-recap:${shopId}:${day}`,
            ...(reviewData ? { reviewData } : {}),
            title: `You missed ${missed} ${missed === 1 ? 'client' : 'clients'} yesterday`,
            body: 'They looked for prints near you while you were closed. Turn on Open for a while next time.' });
        }
      }
      if (!notices.length) return;
      // One inbox-only event per audience for staff, like the Knock expiry sweep.
      for (const reviewData of groups) for (const { userId, role } of privilegedAdminMemberships(store)) {
        notices.push({ id: id('ntf'), userId, appRole: role, at, read: false, push: false,
          type: 'ops_clients_waiting_recap', occurrenceKey: `clients-waiting-recap:${day}:${reviewData}`,
          ...(reviewData ? { reviewData } : {}),
          title: 'Morning recaps sent', body: 'Shops received their missed client counts for yesterday.' });
      }
      queueInvalidate(store, { resource: 'notifications', userIds: [...new Set(notices.map(n => n.userId))] });
      await save(store, { appendNotifications: notices });
    });
    completedDay = day;
  };
}
