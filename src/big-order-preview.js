import { defaultAddProductsServices } from './add-products.js';
import { identityHasMembership } from './authorization-context.js';
import { designPreview } from './design-preview.js';

// Deliberately independent of live catalogue edits, including a full service PUT.
// Use the canonical IDs, print units and subcategories for older listing formats.
const initial = new Map([
  ['ap_flyers', 1000], ['ap_brochures', 1000], ['ap_stickers', 1000],
  ['ap_business_cards', 500], ['ap_shirts', 50], ['ap_document_printing', 1000], ['ap_plans', 100],
]);

export function previewServices(overrides) {
  return defaultAddProductsServices().filter(service => initial.has(service.id)).map(service => {
    const row = overrides.find(o => o.service_id === service.id);
    return { ...service, version: row?.version ?? 1,
      bigOrderLimit: { unit: service.bigOrderLimit.unit, quantity: row?.quantity ?? initial.get(service.id) } };
  });
}

// Test Operations cannot open the deal routes. Do not deliver private request
// alerts to that desk or let a live request be assigned there.
export async function previewStaff(database) {
  const { rows } = await database.query(`
    SELECT DISTINCT a.user_id FROM design_preview_accounts a
    JOIN users u ON u.id = a.user_id AND u.account_status = 'active'
    JOIN user_role_memberships m ON m.user_id = a.user_id AND m.role IN ('super_admin','ops_admin')
    JOIN platform_settings s ON s.singleton AND s.settings#>>'{designPreview,enabled}' = 'true'
    WHERE a.enabled AND (NOT u.review_data OR m.role = 'super_admin')`);
  return new Set(rows.map(row => row.user_id));
}

// Resolve inside the current transaction. Do not attach preview access to a
// user, a catalogue row or a settings object that a store save could persist.
async function enrolled(database, user, role) {
  return !!(database && user && (!user.actorUserId || user.actorUserId === user.id)
    && identityHasMembership(user, role) && await designPreview(database, user, role));
}

// Ordinary order reads need the viewer's access, never today's limit values.
export async function previewOrderAccess(database, user, orders) {
  const role = ['super_admin', 'ops_admin'].find(r => identityHasMembership(user, r));
  return !!role && orders.some(order => order?.bigOrderDecision) && enrolled(database, user, role);
}

export async function bigOrderPreview(database, user, role = 'client') {
  if (!await enrolled(database, user, role)) return null;
  const { rows } = await database.query('SELECT service_id, quantity, version FROM preview_big_order_limits');
  return { services: previewServices(rows),
    canEdit: role === 'super_admin' && !!user.id && user.id === process.env.GRIDGO_CEO_USER_ID };
}

export async function savePreviewLimit(database, service, nextLimit) {
  const { rowCount } = await database.query(`
    INSERT INTO preview_big_order_limits (service_id, quantity, version) VALUES ($1,$2,$3+1)
    ON CONFLICT (service_id) DO UPDATE SET quantity = EXCLUDED.quantity, version = EXCLUDED.version
    WHERE preview_big_order_limits.version = $3`, [service.id, nextLimit.quantity, service.version]);
  if (!rowCount) throw Object.assign(new Error('big_order_limit_stale'), { status: 409, code: 'big_order_limit_stale' });
  return { ...service, version: service.version + 1, bigOrderLimit: nextLimit };
}
