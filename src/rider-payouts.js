import { adjustedDeliverySplit } from './delivery-pin-policy.js';
import { notifyAdmins } from './domain-events.js';
import { hasRole, queueInvalidate } from './notifications.js';
import { deliverySplit } from './operational-model.js';
import { formatMinorPhp } from './payout-copy.js';
import { payoutQrProjection } from './payout-qr.js';
import { paymentReferenceValue, resolvePayoutReceipt } from './payout-receipt.js';
import { isReviewData } from './review-data.js';
import { riderPayoutAccount, riderPayoutQr } from './rider-starter.js';
import { manilaClock, shopMoneySettings } from './shop-money-settings.js';

const DAY_MS = 86_400_000;
const FAILED_COPY = "We couldn't pay you today. Check your payout QR.";
const STAFF = new Set(['ops_admin', 'super_admin']);

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code });
}

function groupRows(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const value = row[key];
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(row);
  }
  return groups;
}

export async function creditRiderDelivery(db, store, order, rider, { at, audit }) {
  if (order.cash) return;
  if (!db.inWriteTransaction()) throw new Error('rider_earnings_requires_transaction');
  const { riderPayoutMinor: amount } = adjustedDeliverySplit(order, deliverySplit(order.deliveryFeeMinor, order.riderCommissionBps ?? 10000));
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('invalid_rider_earnings');
  if (amount === 0) return;
  const inserted = await db.query(`INSERT INTO rider_delivery_earnings (order_id, rider_id, review_data, completed_at, amount_minor, commission_free)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (order_id) DO NOTHING`,
  [order.id, rider.id, isReviewData(order), at, amount, Boolean(order.riderCommissionFree)]);
  if (!inserted.rowCount) return;
  audit(store, { actor: rider, action: 'rider.earnings_credited', entityType: 'order', entityId: order.id,
    orderId: order.id, detail: { amountMinor: amount, commissionFree: Boolean(order.riderCommissionFree) } });
  queueInvalidate(store, { resource: 'payouts', id: order.id, userIds: [rider.id] });
}

// An unresolved delivery or damage report can implicate the rider. A staff
// finding can add rider fault on other issue types or clear a preliminary hold.
const riderDisputeOpen = `EXISTS (SELECT 1 FROM issues i WHERE i.order_id=e.order_id
  AND i.status NOT IN ('resolved','dismissed')
  AND (i.data#>>'{faultDecision,fault}' = 'rider' OR
    (i.kind IN ('delivery','damage') AND i.data#>>'{faultDecision,status}' IS DISTINCT FROM 'approved')))`;
const removedOrder = 'EXISTS (SELECT 1 FROM order_removals r WHERE r.order_id=e.order_id)';
const earningState = `CASE WHEN p.status='paid' THEN 'paid'
  WHEN ${riderDisputeOpen} THEN 'on_hold'
  WHEN p.status='failed' THEN 'failed' ELSE 'to_be_paid' END`;

function cutoff(settings, at) {
  const { date } = manilaClock(at);
  const { payoutTime } = shopMoneySettings(settings);
  return { date, cutoffAt: new Date(`${date}T${payoutTime}:00+08:00`).toISOString(), payoutTime, timeZone: 'Asia/Manila' };
}

async function nextCutoff(db, settings, at, reviewData) {
  const clock = cutoff(settings, at);
  const today = clock.cutoffAt > at && !(await db.query(
    'SELECT 1 FROM rider_payout_runs WHERE payout_date=$1 AND review_data=$2', [clock.date, reviewData])).rowCount;
  return { ...clock, nextCutoffAt: today ? clock.cutoffAt : new Date(Date.parse(clock.cutoffAt) + DAY_MS).toISOString() };
}

export async function riderPayoutWorkDue(db, at) {
  const { rows: [row] } = await db.query('SELECT settings FROM platform_settings WHERE singleton');
  const plan = cutoff(row?.settings, at);
  return at >= plan.cutoffAt && (await db.query('SELECT count(*) AS n FROM rider_payout_runs WHERE payout_date=$1',
    [plan.date])).rows[0].n < 2;
}

async function readRun(db, date, reviewData) {
  const { rows: [row] } = await db.query(`SELECT r.*,
    (SELECT count(*)::int FROM rider_payouts p WHERE p.payout_date=r.payout_date AND p.review_data=r.review_data) AS payout_count
    FROM rider_payout_runs r WHERE r.payout_date=$1 AND r.review_data=$2`, [date, reviewData]);
  return row && { date: row.payout_date, cutoffAt: row.cutoff_at, createdAt: row.created_at, simulated: row.review_data, payoutCount: row.payout_count };
}

function payoutNotice(store, { row, order, type, title, body, at, id }) {
  if (body) store.notifications.push({ id: id('ntf'), userId: row.rider_id, appRole: 'rider',
    type, title, body, at, read: false, reviewData: row.review_data });
  notifyAdmins(store, type, title, order, `${type}:${row.id}`, { createId: id, at });
  queueInvalidate(store, { resource: 'payouts', id: order?.id, userIds: [row.rider_id] });
}

export async function runRiderPayouts(db, store, { at, reviewData, id, audit, actor }) {
  if (!db.inWriteTransaction()) throw new Error('rider_payout_requires_transaction');
  const plan = cutoff(store.settings, at);
  const existing = await readRun(db, plan.date, reviewData);
  if (existing || at < plan.cutoffAt) return { run: existing ?? null, mutated: false };
  const { rows } = await db.query(`WITH due AS (
    SELECT e.* FROM rider_delivery_earnings e WHERE e.review_data=$1 AND e.completed_at < $2 AND e.last_payout_id IS NULL
    UNION ALL
    SELECT e.* FROM rider_payouts p JOIN rider_delivery_earnings e ON e.last_payout_id=p.id
    WHERE p.review_data=$1 AND p.status='failed' AND p.decided_at < $3 AND e.completed_at < $2
  )
    SELECT e.order_id, e.rider_id, e.amount_minor FROM due e
    WHERE NOT ${riderDisputeOpen} AND NOT ${removedOrder}
    ORDER BY e.completed_at, e.order_id`, [reviewData, plan.cutoffAt, `${plan.date}T00:00:00+08:00`]);
  await db.query('INSERT INTO rider_payout_runs (payout_date, review_data, cutoff_at, created_at) VALUES ($1,$2,$3,$4)',
    [plan.date, reviewData, plan.cutoffAt, at]);
  const orders = new Map(store.orders.map(order => [order.id, order]));
  for (const [rider, deliveries] of groupRows(rows, 'rider_id')) {
    const payoutId = id('rpo');
    const account = riderPayoutAccount(store, rider);
    const qr = account?.consentWording && riderPayoutQr(store, account);
    const amount = deliveries.reduce((total, delivery) => total + BigInt(delivery.amount_minor), 0n);
    const orderIds = deliveries.map(delivery => delivery.order_id);
    const order = orders.get(orderIds[0]);
    const { rows: [row] } = await db.query(`INSERT INTO rider_payouts
      (id, payout_date, review_data, rider_id, status, amount_minor, qr_file_id, account_name, account_holder, account_version, failure_code, decided_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [payoutId, plan.date, reviewData, rider, qr ? 'pending' : 'failed', amount.toString(),
      qr ? qr.fileId : null, qr ? account.accountName : null, qr ? account.holder : null, qr ? account.version : null,
      qr ? null : 'missing_payout_qr', qr ? null : at]);
    await db.query(`INSERT INTO rider_payout_items (payout_id, order_id, review_data, rider_id)
      SELECT $1, e.order_id, e.review_data, e.rider_id FROM rider_delivery_earnings e WHERE e.order_id=ANY($2::text[])`, [payoutId, orderIds]);
    await db.query('UPDATE rider_delivery_earnings SET last_payout_id=$1 WHERE order_id=ANY($2::text[])', [payoutId, orderIds]);
    if (qr) (qr.references ||= []).push({ type: 'rider_payout', id: payoutId, field: 'qr', riderId: rider, reviewData });
    audit(store, { actor, action: 'rider.payout_prepared', entityType: 'rider_payout', entityId: payoutId,
      orderId: orderIds[0], detail: { riderId: rider, amountMinor: row.amount_minor, deliveryCount: deliveries.length,
        cutoffAt: plan.cutoffAt, status: row.status, failureCode: row.failure_code, simulated: reviewData } });
    payoutNotice(store, { row, order, at, id, type: qr ? 'rider_payout_ready' : 'rider_payout_failed',
      title: qr ? 'Rider payout ready' : 'Rider payout deferred', body: qr ? null : FAILED_COPY });
  }
  return { run: await readRun(db, plan.date, reviewData), mutated: true };
}

async function walletSummary(db, rider, settings, at) {
  const simulated = isReviewData(rider);
  const { rows } = await db.query(`WITH earnings AS (
    SELECT e.amount_minor, ${earningState} AS state
    FROM rider_delivery_earnings e LEFT JOIN rider_payouts p ON p.id=e.last_payout_id
    WHERE e.rider_id=$1 AND e.review_data=$2 AND NOT ${removedOrder}
  )
  SELECT state, sum(amount_minor)::bigint AS amount, count(*)::int AS count FROM earnings GROUP BY state`, [rider.id, simulated]);
  const empty = () => ({ amountMinor: 0, deliveryCount: 0 });
  const result = { toBePaid: empty(), onHold: empty(), paid: empty(), failed: empty() };
  const key = { to_be_paid: 'toBePaid', on_hold: 'onHold', paid: 'paid', failed: 'failed' };
  for (const row of rows) {
    result[key[row.state]] = { amountMinor: row.amount, deliveryCount: row.count };
  }
  result.toBePaid.amountMinor += result.failed.amountMinor;
  if (!Number.isSafeInteger(result.toBePaid.amountMinor)) throw new Error('rider_wallet_total_overflow');
  result.toBePaid.deliveryCount += result.failed.deliveryCount;
  return { ...await nextCutoff(db, settings, at, simulated), ...result, simulated };
}

export function riderPayoutWallet(db, rider, settings, at, deliveries) {
  return db.snapshot(async () => {
    const payouts = await walletSummary(db, rider, settings, at);
    if (!deliveries.length) return { payouts, deliveries };
    const { rows } = await db.query(`SELECT e.order_id, e.last_payout_id, e.review_data, ${earningState} AS state
      FROM rider_delivery_earnings e LEFT JOIN rider_payouts p ON p.id=e.last_payout_id
      WHERE e.rider_id=$1 AND e.order_id=ANY($2::text[]) AND NOT ${removedOrder}`, [rider.id, deliveries.map(row => row.orderId)]);
    const byOrder = new Map(rows.map(row => [row.order_id, row]));
    return { payouts, deliveries: deliveries.map(delivery => {
      const earning = byOrder.get(delivery.orderId);
      return earning ? { ...delivery, payoutStatus: earning.state, payoutId: earning.last_payout_id, simulated: earning.review_data } : delivery;
    }) };
  });
}

async function payoutItems(db, rows) {
  if (!rows.length) return new Map();
  const { rows: items } = await db.query(`SELECT i.payout_id, e.order_id, e.completed_at, e.amount_minor, e.commission_free,
    ${riderDisputeOpen} AS held, ${removedOrder} AS removed
    FROM rider_payout_items i JOIN rider_delivery_earnings e ON e.order_id=i.order_id
    WHERE i.payout_id=ANY($1::text[]) ORDER BY e.completed_at, e.order_id`, [rows.map(row => row.id)]);
  return groupRows(items, 'payout_id');
}

function payoutBlocker(row, items, qr) {
  if (row.status !== 'pending') return null;
  if (items.some(item => item.removed)) return 'rider_payout_order_removed';
  if (items.some(item => item.held)) return 'rider_dispute_open';
  return qr ? null : 'missing_payout_qr';
}

function projectPayout(store, row, items, staff) {
  const qr = riderPayoutQr(store, { riderId: row.rider_id, qrFileId: row.qr_file_id });
  return {
    id: row.id, status: row.status, date: row.payout_date, cutoffAt: row.cutoff_at,
    createdAt: row.created_at, simulated: row.review_data, deliveryCount: items.length, amountMinor: row.amount_minor,
    orders: items.map(item => ({ orderId: item.order_id, completedAt: item.completed_at,
      amountMinor: item.amount_minor, commissionFree: item.commission_free,
      onHold: row.status !== 'paid' && item.held })),
    paidAt: row.status === 'paid' ? row.decided_at : null, reference: row.reference, receiptFileId: row.receipt_file_id,
    failedAt: row.status === 'failed' ? row.decided_at : null, failureCode: row.failure_code,
    failureMessage: row.failure_code ? FAILED_COPY : null,
    ...(staff ? {
      rider: { id: row.rider_id, name: store.users.find(user => user.id === row.rider_id)?.name ?? null },
      payoutAccount: row.qr_file_id ? { accountName: row.account_name, holder: row.account_holder,
        version: row.account_version, qr: payoutQrProjection(qr) } : null,
      blockedReason: payoutBlocker(row, items, qr),
      failureReason: row.failure_reason, decidedBy: row.decided_by,
    } : {}),
  };
}

const SELECT_PAYOUT = `SELECT p.*, r.cutoff_at, r.created_at FROM rider_payouts p
  JOIN rider_payout_runs r USING (payout_date, review_data)`;
const readPage = (params, name, min, max, fallback) => {
  const value = params.get(name);
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) fail(400, 'invalid_payout_page');
  return Number(value);
};

async function listPayouts({ db, store, user, url, staff, testOperations, at }) {
  const limit = readPage(url.searchParams, 'limit', 1, 100, 50);
  const offset = readPage(url.searchParams, 'offset', 0, 1_000_000, 0);
  const status = url.searchParams.get('status');
  if (status !== null && !['pending', 'paid', 'failed'].includes(status)) fail(400, 'invalid_payout_status');
  const scope = testOperations ? true : staff && url.searchParams.get('includeReviewData') !== '1' ? false : null;
  const { rows } = await db.query(`${SELECT_PAYOUT}
    WHERE ($1::text IS NULL OR p.rider_id=$1) AND ($2::boolean IS NULL OR p.review_data=$2)
      AND ($3::text IS NULL OR p.status=$3)
    ORDER BY p.payout_date DESC, p.id DESC LIMIT $4 OFFSET $5`, [staff ? null : user.id, scope, status, limit + 1, offset]);
  const page = rows.slice(0, limit);
  const byPayout = await payoutItems(db, page);
  return { payouts: page.map(row => projectPayout(store, row, byPayout.get(row.id), staff)),
    nextOffset: rows.length > limit ? offset + limit : null,
    ...await nextCutoff(db, store.settings, at, staff ? testOperations : isReviewData(user)) };
}

async function decidePayout(db, store, user, { match, body, at, testOperations, id, audit }) {
  if (!db.inWriteTransaction()) throw new Error('rider_payout_requires_transaction');
  let { rows: [row] } = await db.query(`${SELECT_PAYOUT} WHERE p.id=$1 AND (NOT $2 OR p.review_data)`, [match[1], testOperations]);
  if (!row) fail(404, 'rider_payout_not_found');
  if ((body?.simulated ?? false) !== row.review_data) fail(409, 'rider_payout_scope_mismatch');

  const paid = match[2] === 'mark-paid';
  const status = paid ? 'paid' : 'failed';
  const reference = paid ? paymentReferenceValue(body.reference) : null;
  const receiptFileId = typeof body.receiptFileId === 'string' ? body.receiptFileId.trim() : null;
  const reason = !paid && typeof body.reason === 'string' ? body.reason.trim() : null;
  if (paid && !reference) fail(400, 'payout_reference_required');
  if (paid && !receiptFileId) fail(400, 'payout_receipt_required');
  if (paid && body.amountMinor !== row.amount_minor) fail(409, 'rider_payout_amount_changed');
  if (!paid && (!reason || reason.length > 2000)) fail(400, 'reason_required');

  const items = (await payoutItems(db, [row])).get(row.id);
  const replayed = row.status === status && (paid
    ? row.reference === reference && row.receipt_file_id === receiptFileId
    : row.failure_reason === reason);
  if (replayed) return { body: { payout: projectPayout(store, row, items, true), replayed } };
  if (row.status !== 'pending') fail(409, 'rider_payout_closed');
  const qr = riderPayoutQr(store, { riderId: row.rider_id, qrFileId: row.qr_file_id });
  const blocker = payoutBlocker(row, items, qr);
  if (paid && blocker) fail(409, blocker);
  const receipt = paid ? resolvePayoutReceipt(store, receiptFileId, user) : null;
  if (paid && (await db.query(`SELECT 1 FROM rider_payouts WHERE review_data=$1 AND status='paid'
    AND upper(reference)=upper($2)`, [row.review_data, reference])).rowCount) fail(409, 'payout_reference_conflict');

  await db.query(`UPDATE rider_payouts SET status=$2, decided_at=$3, decided_by=$4,
    reference=$5, receipt_file_id=$6, failure_code=$7, failure_reason=$8 WHERE id=$1`,
  [row.id, status, at, user.id, reference, receipt?.fileId ?? null, paid ? null : 'transfer_failed', reason]);
  if (receipt) (receipt.references ||= []).push({ type: 'rider_payout', id: row.id, field: 'receipt', riderId: row.rider_id, reviewData: row.review_data });
  ({ rows: [row] } = await db.query(`${SELECT_PAYOUT} WHERE p.id=$1`, [row.id]));
  const order = store.orders.find(order => order.id === items[0].order_id);
  audit(store, { actor: user, action: `rider.payout_${status}`, entityType: 'rider_payout', entityId: row.id,
    orderId: order?.id, reason, detail: { riderId: row.rider_id, amountMinor: row.amount_minor, deliveryCount: items.length,
      reference, receiptFileId: row.receipt_file_id, simulated: row.review_data } });
  const count = `${items.length} ${items.length === 1 ? 'delivery' : 'deliveries'}`;
  const paidMessage = row.review_data ? `Test payout recorded for ${count}. Ref: ${reference}.`
    : `GRIDGO paid you ${formatMinorPhp(row.amount_minor)} for ${count}. Ref: ${reference}.`;
  payoutNotice(store, { row, order, at, id, type: `rider_payout_${status}`, title: paid ? 'Rider payout recorded' : 'Rider payout deferred',
    body: paid ? paidMessage : FAILED_COPY });
  return { mutated: true, body: { payout: projectPayout(store, row, items, true), replayed: false } };
}

export async function routeRiderPayouts({ req, url, db, store, user, readBody, now, testOperations, id, audit }) {
  const { pathname } = url;
  const mine = req.method === 'GET' && pathname === '/me/rider-payouts';
  const list = req.method === 'GET' && pathname === '/ops/rider-payouts';
  const run = req.method === 'POST' && pathname === '/ops/rider-payouts/run';
  const match = req.method === 'POST' && /^\/ops\/rider-payouts\/([^/]+)\/(mark-paid|mark-failed)$/.exec(pathname);
  if (!mine && !list && !run && !match) return null;
  if (!user) fail(401, 'unauthorized');
  if (!hasRole(store, user.id, user.role) || (mine ? user.role !== 'rider' : !STAFF.has(user.role))) fail(403, 'forbidden');
  const at = now();
  if (mine || list) return { body: await db.snapshot(() => listPayouts({ db, store, user, url, staff: list, testOperations, at })) };
  const body = await readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_rider_payout');
  if (run) {
    if (Object.keys(body).length) fail(400, 'invalid_rider_payout_run');
    const result = await runRiderPayouts(db, store, { at, reviewData: testOperations, id, audit, actor: user });
    return { mutated: result.mutated, body: { run: result.run } };
  }
  return decidePayout(db, store, user, { match, body, at, testOperations, id, audit });
}
