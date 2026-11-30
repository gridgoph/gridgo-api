import { createHash } from 'node:crypto';
import { commissionFreeDates, commissionFreeState, riderCommissionFreeEnabled } from './rider-commission-policy.js';
import { deliverySplit } from './operational-model.js';
import { postCash } from './cash-ledger.js';
import { queueInvalidate, queueOrderInvalidate } from './notifications.js';
import { notifyAdmins } from './domain-events.js';
import { identityHasMembership } from './authorization-context.js';
import { isReviewData } from './review-data.js';

// Independent of rider profiles/memberships; retained if that role is removed.
export const riderPersonKey = subject => createHash('sha256').update(subject).digest('hex');
const periodFromRow = row => row && ({ commissionFreeStartDate: row.start_date, commissionFreeEndDate: row.end_at });
const hasRider = (store, userId) => (store.userRoleMemberships || []).some(m => m.userId === userId && m.role === 'rider');

export async function readCommissionFree(db, user, settings, at) {
  const row = user?.clerkUserId && (await db.query('SELECT start_date,end_at FROM rider_commission_periods WHERE person_key=$1', [riderPersonKey(user.clerkUserId)])).rows[0];
  return commissionFreeState(periodFromRow(row), settings, at);
}

/** Called only at successful rider delivery, inside its domain transaction. */
export async function completeRiderCommission({ db, store, order, user, at, id, audit }) {
  if (!db.inWriteTransaction()) throw new Error('rider_commission_requires_transaction');
  if (!user.clerkUserId || isReviewData(order) || isReviewData(user)) return;
  const leg = order.cashProgress?.redelivery?.paidAt ? order.cashProgress.redelivery : null;
  const target = leg || order;
  if (target.riderCommissionFree) return;
  const key = riderPersonKey(user.clerkUserId);
  const dates = commissionFreeDates(at);
  const inserted = await db.query(`INSERT INTO rider_commission_periods(person_key,first_completed_at,start_date,end_at)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING person_key`, [key, at, dates.commissionFreeStartDate, dates.commissionFreeEndDate]);
  const period = await readCommissionFree(db, user, store.settings, at);
  if (inserted.rowCount) {
    audit(store, { actor: user, action: 'rider.commission_free_started', entityType: 'user', entityId: user.id,
      orderId: order.id, detail: { commissionFreeStartDate: period.commissionFreeStartDate, commissionFreeEndDate: period.commissionFreeEndDate } });
    notifyAdmins(store, 'rider_commission_free_started', 'Rider commission-free period started', order,
      `rider-free-start:${user.id}:${period.commissionFreeStartDate}`, { createId: id, at });
    queueInvalidate(store, { resource: 'identity', id: user.id });
  }
  if (!period.enabled || period.state !== 'active') return;
  const feeMinor = leg ? leg.feeMinor : order.deliveryFeeMinor;
  const previousRateBps = target.riderCommissionBps ?? 10000;
  const previous = deliverySplit(feeMinor, previousRateBps);
  target.riderCommissionFree = { version: 1, completedAt: at, previousRateBps,
    commissionFreeStartDate: period.commissionFreeStartDate, commissionFreeEndDate: period.commissionFreeEndDate };
  Object.assign(target, deliverySplit(feeMinor, 10000));
  // Collection may have committed before signed delivery. Preserve its custody
  // journal and credit only the delivery commission, never the service fee.
  if (order.cash && !leg && previous.platformDeliveryShareMinor) {
    if (!order.cashProgress?.collectedAt) throw new Error('rider_commission_cash_collection_required');
    await postCash(db, { key: `commission-free:${order.id}`, kind: 'commission_free_credit', orderId: order.id,
      riderId: user.id, actorId: user.id,
      entries: [['gridgo_revenue', previous.platformDeliveryShareMinor], [`wallet:${user.id}`, -previous.platformDeliveryShareMinor]],
      evidence: { amountMinor: previous.platformDeliveryShareMinor, previousRateBps, completedAt: at } });
  }
  if (!leg) for (const job of store.orderJobs || []) {
    if (job.orderId === order.id && job.state !== 'cancelled') Object.assign(job, deliverySplit(job.deliveryFeeMinor, 10000));
  }
  audit(store, { actor: user, action: 'rider.commission_free_applied', entityType: 'order', entityId: order.id,
    orderId: order.id, detail: { ...target.riderCommissionFree, riderCommissionBps: 10000, ...(leg ? { redeliveryId: leg.id } : {}) } });
  notifyAdmins(store, 'rider_commission_free_applied', 'Rider delivery commission waived', order,
    `rider-free-delivery:${leg?.id || order.id}`, { createId: id, at });
  queueOrderInvalidate(store, order, ['orders', 'dispatch']);
}

export async function routeRiderCommissionFree({ req, url, db, store, user, now }) {
  const own = url.pathname === '/me/rider-commission-free';
  const admin = /^\/ops\/riders\/([^/]+)\/commission-free$/.exec(url.pathname);
  if ((!own && !admin) || req.method !== 'GET') return null;
  if (!user) return { status: 401, body: { error: 'unauthorized' } };
  if (own ? !identityHasMembership(user, 'rider') : !['ops_admin', 'super_admin'].includes(user.role)) {
    return { status: 403, body: { error: 'forbidden' } };
  }
  const target = own ? user : store.users.find(u => u.id === admin[1]);
  if (!target || !hasRider(store, target.id)) return { status: 404, body: { error: 'rider_not_found' } };
  return { status: 200, body: { commissionFree: await readCommissionFree(db, target, store.settings, now()) } };
}

export async function commissionReminderDue(db, at) {
  return (await db.query(`SELECT 1 FROM rider_commission_periods p CROSS JOIN platform_settings s
    WHERE reminder_queued_at IS NULL AND end_at >= $1 AND end_at < $2
    AND COALESCE((s.settings->>'riderCommissionFreeEnabled')::boolean,$3) LIMIT 1`,
  [...reminderWindow(at), riderCommissionFreeEnabled()])).rowCount > 0;
}

function reminderWindow(at) {
  const start = Date.parse(`${commissionFreeDates(at).commissionFreeStartDate}T00:00:00+08:00`);
  return [new Date(start + 86400000).toISOString(), new Date(start + 2 * 86400000).toISOString()];
}

export async function queueCommissionReminders(db, store, { at, id }) {
  if (!db.inWriteTransaction()) throw new Error('rider_commission_requires_transaction');
  const rows = (await db.query(`SELECT person_key FROM rider_commission_periods WHERE reminder_queued_at IS NULL
    AND end_at >= $1 AND end_at < $2`, reminderWindow(at))).rows;
  const usersByPerson = new Map(store.users.filter(u => u.clerkUserId && hasRider(store, u.id))
    .map(u => [riderPersonKey(u.clerkUserId), u]));
  let changed = false;
  for (const row of rows) {
    const user = usersByPerson.get(row.person_key);
    const period = user && await readCommissionFree(db, user, store.settings, at);
    if (!period?.enabled || period.state !== 'active') continue;
    await db.query('UPDATE rider_commission_periods SET reminder_queued_at=$2 WHERE person_key=$1 AND reminder_queued_at IS NULL', [row.person_key, at]);
    store.notifications.push({ id: id('ntf'), userId: user.id, appRole: 'rider', type: 'rider_commission_free_ending',
      title: 'Your commission-free period ends tomorrow',
      body: 'You keep 100% of delivery fees until tomorrow, 11:59 PM Manila time. Your regular rider rate applies after that.', read: false, at });
    notifyAdmins(store, 'ops_rider_commission_free_ending', 'Rider commission-free reminder queued', null,
      `rider-free-reminder:${user.id}:${period.commissionFreeStartDate}`, { createId: id, at });
    queueInvalidate(store, { resource: 'identity', id: user.id });
    changed = true;
  }
  return changed;
}
