import { identityHasMembership } from './authorization-context.js';
import { designPreview } from './design-preview.js';
import { documentPapers } from './paper-eligibility.js';
import { marketSummary, tiers } from './market-prices.js';
import { loadMarketPolicy, marketOwnerJoin } from './market-policy.js';
import { queueInvalidate } from './notifications.js';

function fail(status = 400, code = 'invalid_market_prices') {
  throw Object.assign(new Error(code), { status, code });
}
function checkedEntries(obj, allowed) {
  if (
    !obj ||
    typeof obj !== 'object' ||
    Array.isArray(obj) ||
    !Object.keys(obj).length ||
    Object.keys(obj).some((k) => !allowed.includes(k))
  )
    fail();
  return Object.entries(obj);
}
export function marketPatch(current, body) {
  checkedEntries(body, ['expectedVersion', 'reason', 'rates', 'enabled']);
  if (
    typeof body.reason !== 'string' ||
    !body.reason.trim() ||
    body.reason.length > 500 ||
    !Number.isSafeInteger(body.expectedVersion) ||
    (!('enabled' in body) && !('rates' in body))
  )
    fail();
  if (body.expectedVersion !== current.version) fail(409, 'market_prices_stale');
  const rates = structuredClone(current.rates);
  if ('enabled' in body && typeof body.enabled !== 'boolean') fail();
  if ('rates' in body)
    for (const [paper, edits] of checkedEntries(body.rates, documentPapers)) {
      const row = (rates[paper] ||= {});
      for (const [tier, amount] of checkedEntries(edits, tiers)) {
        if (amount === null) delete row[tier];
        else if (Number.isSafeInteger(amount) && amount > 0 && amount % 100 === 0) row[tier] = amount;
        else fail();
      }
      if (!Object.keys(row).length) delete rates[paper];
    }
  return { version: current.version + 1, enabled: body.enabled ?? current.enabled, rates };
}

export async function refreshPreviewMaps(database, store, identity) {
  const { rows } = await database.query(
    `SELECT a.user_id FROM design_preview_accounts a
      JOIN users u ON u.id=a.user_id AND u.account_status='active'
      JOIN user_role_memberships m ON m.user_id=a.user_id AND m.role='client'
      WHERE a.enabled AND u.review_data=$1`,
    [identity.reviewData === true],
  );
  queueInvalidate(store, { resource: 'availability', userIds: rows.map((r) => r.user_id) });
}

export async function routeMarketPrices({ req, store, identity, user, database, readBody, now, audit }) {
  if (!user) fail(401, 'unauthorized');
  if (
    user.actorPinStaffId ||
    req.headers['x-gridgo-worker-token'] ||
    !(await designPreview(database, identity, user.role))
  )
    fail(404, 'not_found');
  // Super Admin approval is the assigned database membership. There is no
  // admin approval case (those are reserved for applicants).
  if (
    req.headers['x-gridgo-shop-id'] ||
    user.role !== 'super_admin' ||
    user.id !== identity.id ||
    !identityHasMembership(user, 'super_admin') ||
    (user.actorUserId && user.actorUserId !== identity.id)
  )
    fail(403, 'forbidden');
  if (!['GET', 'PATCH'].includes(req.method)) fail(405, 'method_not_allowed');
  const canEdit = Boolean(identity.id && identity.id === process.env.GRIDGO_CEO_USER_ID);
  const mutated = req.method === 'PATCH';
  if (mutated && !canEdit) fail(403, 'forbidden');
  await loadMarketPolicy(database, store);
  const audience = identity.reviewData === true;
  const policy = store.marketPolicies.find((p) => p.reviewData === audience);
  if (!policy) fail(404, 'not_found');
  if (mutated) {
    const input = await readBody(req);
    const { version, enabled, rates } = policy;
    const before = { version, enabled, rates };
    const after = marketPatch(before, input);
    const update = await database.query(
      `
      UPDATE preview_market_prices SET enabled=$1, rates=$2, version=version+1
      WHERE review_data=$3 AND version=$4`,
      [after.enabled, after.rates, audience, version],
    );
    if (!update.rowCount) fail(409, 'market_prices_stale');
    Object.assign(policy, after);
    audit(store, {
      actor: user,
      action: 'market_prices.updated',
      entityType: 'preview_market_prices',
      entityId: audience ? 'review' : 'ordinary',
      reason: input.reason.trim(),
      before,
      after,
    });
    await refreshPreviewMaps(database, store, identity);
  }
  const shops = [];
  for (const { userId: shopId, shopName } of store.supplierProfiles) {
    if (!policy.shops.has(shopId)) continue;
    const { marketCount } = marketSummary(store, shopId, now());
    if (marketCount) shops.push({ shopId, shopName, marketCount });
  }
  const { version, enabled, rates } = policy;
  return { status: 200, body: { marketPrices: { version, enabled, rates, canEdit, shops } }, mutated };
}

// Cheap due probe outside the domain lock. Check again inside it. A shop
// which has filled every gap needs at most one new check per day.
const due = `
  SELECT p.user_id, recipient.user_id AS owner_id, u.review_data FROM supplier_profiles p
  JOIN users u ON u.id=p.user_id AND u.account_status='active'
  ${marketOwnerJoin}
  JOIN platform_settings s ON s.singleton AND s.settings#>'{designPreview,enabled}'='true'::jsonb
  JOIN preview_market_prices m ON m.review_data=u.review_data AND m.enabled
  JOIN approval_cases a ON a.user_id=p.user_id AND a.kind='supplier' AND a.status='approved'
  LEFT JOIN preview_market_shops r ON r.shop_id=p.user_id
  WHERE p.paper_preferences#>'{services,documents}'='true'::jsonb
    AND p.paper_preferences->'marketEnabled' IS DISTINCT FROM 'false'::jsonb
    AND (r.reminded_at IS NULL OR r.reminded_at <= $1::timestamptz - interval '168 hours')
    AND (r.checked_at IS NULL OR r.checked_at <= $1::timestamptz - interval '24 hours')`;
export async function marketReminderDue(db, at) {
  return (await db.query(due + ' LIMIT 1', [at])).rowCount > 0;
}
export async function queueMarketReminders(db, store, { at, id }) {
  if (!db.inWriteTransaction()) throw new Error('market_reminders_require_transaction');
  const { rows } = await db.query(due, [at]);
  if (!rows.length) return false;
  await loadMarketPolicy(db, store);
  let changed = false;
  for (const { user_id: shopId, owner_id: userId, review_data } of rows) {
    const { marketCount } = marketSummary(store, shopId, at);
    const saved = await db.query(
      `INSERT INTO preview_market_shops(shop_id, checked_at, reminded_at)
      VALUES($1,$2,$3) ON CONFLICT(shop_id) DO UPDATE SET checked_at=EXCLUDED.checked_at,
      reminded_at=COALESCE(EXCLUDED.reminded_at,preview_market_shops.reminded_at)
      WHERE preview_market_shops.checked_at IS NULL OR preview_market_shops.checked_at <= EXCLUDED.checked_at - interval '24 hours'`,
      [shopId, at, marketCount ? at : null],
    );
    if (!marketCount || !saved.rowCount) continue;
    store.notifications.push({
      id: id('ntf'),
      userId,
      shopId,
      ...(review_data ? { reviewData: true } : {}),
      appRole: 'supplier',
      type: 'market_price_reminder',
      title: 'You’re using GRIDGO market prices',
      body: 'Set your own rates in Paper and prices so clients see your prices.',
      read: false,
      at,
    });
    changed = true;
  }
  return changed;
}
