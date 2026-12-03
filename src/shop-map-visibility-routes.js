import { askPriceStatus } from './express-ask-price.js';
import { expressPriceProducts } from './express.js';
import { appendAudit } from './audit.js';
import { identityHasMembership } from './authorization-context.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';

import { shopMapVisibility } from './shop-map-visibility.js';

const audiences = ['clients', 'shops', 'riders'];
const route = /^\/ops\/shops(?:\/([^/]+))?\/map-visibility$/;
const action = 'shop_map_visibility.update';
const fail = (status, code) => { throw Object.assign(new Error(code), {status, code}); };
export const isShopMapVisibilityPath = pathname => route.test(pathname);

function shopHistory(store, supplierId) {
  return (store.auditLog || []).filter(row => row.action === action && row.entityId === supplierId)
    .sort((a, b) => b.after.version - a.after.version)
    .slice(0, 100)
    .map(({id, at, actorId, actorName, actorRole, reason, before, after}) =>
      ({id, at, actorId, actorName, actorRole, reason, before, after}));
}

export async function routeShopMapVisibility({req, url, store, user, readBody, now, id}) {
  const match = route.exec(url.pathname);
  if (!match) return null;
  if (!user) fail(401, 'unauthorized');
  const role = identityHasMembership(user, 'super_admin') ? 'super_admin'
    : identityHasMembership(user, 'ops_admin') ? 'ops_admin' : null;
  if (!role) fail(403, 'forbidden');
  if (!['GET', 'PATCH'].includes(req.method) || (!match[1] && req.method !== 'GET')) fail(405, 'method_not_allowed');

  const profiles = store.supplierProfiles || [];
  if (!match[1]) {
    const product = url.searchParams.get('product');
    const noPricesYet = url.searchParams.get('noPricesYet');
    if ((product != null && !expressPriceProducts().some(config => config.code === product))
      || (noPricesYet != null && !['true', 'false'].includes(noPricesYet))) fail(400, 'invalid_express_price_filter');
    const at = now();
    const shops = profiles.map(profile => {
      const askPrice = askPriceStatus(store, profile.userId, at);
      const flag = product == null ? askPrice.noPricesYet : askPrice.products.find(row => row.product.code === product).noPricesYet;
      return { supplierId: profile.userId, shopName: profile.shopName, mapVisibility: shopMapVisibility(profile),
        noPricesYet: flag, expressPricing: askPrice.products };
    }).filter(shop => noPricesYet == null || shop.noPricesYet === (noPricesYet === 'true'));
    return { status: 200, body: { shops } };
  }
  let supplierId;
  try { supplierId = decodeURIComponent(match[1]); }
  catch { fail(400, 'invalid_supplier_id'); }
  if (supplierId.includes('\0')) fail(400, 'invalid_supplier_id');
  const profile = profiles.find(row => row.userId === supplierId);
  if (!profile) fail(404, 'supplier_profile_not_found');
  const response = (mutated = false) => ({status: 200, mutated, body: {
    supplierId, mapVisibility: shopMapVisibility(profile), history: shopHistory(store, supplierId),
  }});
  if (req.method === 'GET') return response();

  const body = await readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => !['expectedVersion', 'reason', ...audiences].includes(key))
    || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1
    || (body.reason != null && (typeof body.reason !== 'string' || body.reason.trim().length > 2000))) {
    fail(400, 'invalid_shop_map_visibility');
  }
  const changes = audiences.filter(key => Object.hasOwn(body, key));
  if (!changes.length || changes.some(key => typeof body[key] !== 'boolean')) fail(400, 'invalid_shop_map_visibility');
  const before = shopMapVisibility(profile);
  if (body.expectedVersion !== before.version) fail(409, 'shop_map_visibility_stale');
  if (changes.every(key => body[key] === before[key])) return response();

  const after = {...before, version: before.version + 1};
  for (const key of changes) after[key] = body[key];
  profile.mapVisibility = after;
  const at = now();
  appendAudit(store, {actor: {...user, role}, action, entityType: 'supplier_profile', entityId: supplierId,
    reason: body.reason?.trim() || null, before, after}, {at, id});
  const admins = privilegedAdminMemberships(store);
  const approvalCaseId = (store.approvalCases || []).find(row => row.kind === 'supplier' && row.userId === supplierId)?.id;
  for (const recipient of admins) {
    (store.notifications ||= []).push({id: id('ntf'), userId: recipient.userId, appRole: recipient.role,
      type: 'shop_map_visibility_updated', title: 'Shop map visibility updated',
      body: 'Staff changed who can discover a shop.', at, read: false, approvalCaseId,
      occurrenceKey: `shop-map-visibility:${supplierId}:${after.version}`});
  }
  queueInvalidate(store, {resource: 'catalog'});
  queueInvalidate(store, {resource: 'notifications', userIds: admins.map(row => row.userId)});
  return response(true);
}
