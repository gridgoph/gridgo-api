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
