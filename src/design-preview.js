// Access follows the authenticated identity, never the selected shop's owner.
// Never put the roster, or an inferred preview flag, on a persisted user.
const mobile = ['client', 'supplier'];
const validMinimum = n => Number.isSafeInteger(n) && n >= 0;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const validLimits = limits => record(limits) && Object.keys(limits).length === 2
  && validMinimum(limits.android) && validMinimum(limits.ios);

export function validateDesignPreview(value) {
  if (!record(value) || typeof value.enabled !== 'boolean'
    || Object.keys(value).some(key => key !== 'enabled' && (!mobile.includes(key) || !validLimits(value[key])))) {
    throw Object.assign(new Error('invalid_design_preview'), {status: 400, code: 'invalid_design_preview'});
  }
  return value;
}

export async function designPreview(database, identity, role = identity?.role) {
  if (!identity?.id || identity.actorPinStaffId || (identity.accountStatus ?? 'active') !== 'active') return null;
  // One indexed lookup. The short identity read does not load platform settings.
  // Recheck membership and standing, even for the unenrolled /auth/me probe.
  const {rows: [access]} = await database.query(`
    SELECT s.settings->'designPreview' AS policy
    FROM design_preview_accounts a
    JOIN users u ON u.id = a.user_id AND u.account_status = 'active'
    JOIN platform_settings s ON s.singleton
    WHERE a.user_id = $1 AND a.enabled
      AND (EXISTS (SELECT 1 FROM user_role_memberships m WHERE m.user_id = a.user_id AND m.role = $2)
        OR ($2 = 'supplier' AND EXISTS (
          SELECT 1 FROM shop_memberships m WHERE m.user_id = a.user_id AND m.status = 'active'
        )))`, [identity.id, role]);
  if (access?.policy?.enabled !== true) return null;
  const limits = mobile.includes(role) && access.policy[role];
  return {enabled: true, minimumBuilds: validLimits(limits) ? limits : {android: 0, ios: 0}};
}

export async function withDesignPreview(database, identity, role, body) {
  if (body.shop?.worker) return body;
  const preview = await designPreview(database, identity, role);
  if (!preview) return body;
  return {...body, user: {...body.user, designPreview: preview}};
}

// SQL expressions supplied by the caller are column names and bind slots only.
// Check current participants even when a scoped read omits their user rows.
export const previewAccountSql = (account, review) => `EXISTS (
  SELECT 1 FROM users participant JOIN design_preview_accounts tester ON tester.user_id=participant.id
  WHERE participant.id=(${account}) AND participant.review_data=${review}
    AND participant.account_status='active' AND tester.enabled)`;

// The supplier ID identifies the shop even after a transfer or manager
// registration. Any current owner in the shop's audience can qualify it.
// For private shop actions, require that membership for the signed-in person.
export const previewShopSql = (shop, review, owner = null) => `EXISTS (
  SELECT 1 FROM users preview_shop
  JOIN shop_memberships ownership ON ownership.shop_id=preview_shop.id
  WHERE preview_shop.id=(${shop}) AND preview_shop.account_status='active'
    AND preview_shop.review_data=${review}
    AND ownership.role='owner' AND ownership.status='active'
    ${owner ? `AND ownership.user_id=${owner}` : ''}
    AND ${previewAccountSql('ownership.user_id', 'preview_shop.review_data')})`;

// Call after checking the signed-in person's own design preview access.
export async function previewShopEligible(database, shopId, user) {
  const params = [shopId, user.reviewData === true];
  const supplier = user.role === 'supplier';
  if (supplier) params.push(user.actorUserId ?? user.id);
  const result = await database.query(`SELECT 1 WHERE ${previewShopSql('$1', '$2', supplier ? '$3' : null)}`, params);
  return result.rowCount > 0;
}
