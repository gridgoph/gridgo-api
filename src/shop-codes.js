import { loadMarketPolicy } from './market-policy.js';
import { directoryRestriction } from './paper-express.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { paperProduct } from './paper-eligibility.js';
import { appendDirectAudit, loadShopCodeCatalogue } from './postgres-store.js';
import { designPreview } from './design-preview.js';
import { selectedShop, assertActiveShop } from './shop-team.js';
import { identityHasMembership } from './authorization-context.js';
import { buildShopProfile } from './shop-profile.js';
import { manilaDay, shopPaused } from './shop-availability.js';
import { shopLink } from './shop-sign-qr.js';
import { shopQrSvg, shopSignPdf, shopSignSvg } from './shop-sign.js';
import { requestClientKey, tooManyRequests } from './support-rate-limit.js';

const signStates = ['not_ordered', 'requested', 'printing', 'installed'];
const scanRoute = /^\/shop-codes\/([^/]+)(\/scan)?$/;
const ownerRoute = /^\/me\/shop-code(?:\/(sign|sign\.pdf|sign\.svg|qr\.svg))?$/;
const staffRoute = /^\/ops\/shop-codes(?:\/(signs\.pdf$|[A-Z]{2}-[0-9]{4})(?:\/(sign\.pdf|sign\.svg))?)?$/;
const fail = (status, code) => {
  throw Object.assign(new Error(code), { status, code });
};
export const isShopCodeRoute = (path) => scanRoute.test(path) || ownerRoute.test(path) || staffRoute.test(path);

export function canonicalShopCode(raw) {
  const match = /^([a-zA-Z]{2})[- ]?([0-9]{4})$/.exec(String(raw).trim());
  return match ? match[1].toUpperCase() + '-' + match[2] : null;
}

function readableCode(segment) {
  let code;
  try {
    code = canonicalShopCode(decodeURIComponent(segment));
  } catch {
    /* malformed path */
  }
  if (!code) fail(404, 'shop_code_not_found');
  return code;
}

export function scanLock(path) {
  // The only shared write is the scan count for one permanent sign.
  const segment = scanRoute.exec(path)[1];
  let code;
  try {
    code = canonicalShopCode(decodeURIComponent(segment));
  } catch {
    /* route handles malformed paths */
  }
  return 'shop-code-scan:' + (code ?? 'invalid');
}

// Allowlist fields: no photos, stored coordinates, applicant details or shop net prices.
function openCounter(store, supplierId, viewer, location, at) {
  const shop = store.supplierProfiles.find((row) => row.userId === supplierId);
  // A late opening may extend the published hours, never override a hold.
  if (!shop || shop.isClosed || shopPaused(shop, at)) return null;
  const profile = buildShopProfile(store, supplierId, { viewer, location, at })?.profile;
  if (!profile || profile.printerType !== 'shop' || !profile.fulfillment.pickup || !profile.hours.isOpenNow)
    return null;
  const services = profile.services
    .filter((s) => Number.isSafeInteger(s.fromPriceMinor))
    .filter(service => {
      const type = paperProduct(service);
      if (!viewer.paperPreview || !type) return true;
      return !directoryRestriction(approvedCatalogView(store),supplierId,type,null,at);
    })
    .map(({ serviceKey, name, fromPriceMinor, unit, packageQty }) => ({
      serviceKey,
      name,
      fromPriceMinor,
      unit,
      packageQty,
    }));
  if (!services.length) return null;
  return {
    supplierId,
    name: profile.name,
    closesAt: profile.hours.closesAt,
    distanceMeters: profile.distanceMeters,
    services,
  };
}

async function resolveCode(db, code, client, at, paperPreview) {
  const review = client?.reviewData === true;
  const {
    rows: [target],
  } = await db.query(
    `
    SELECT c.target_shop_id AS id, c.paused, p.shop_lat AS lat, p.shop_lng AS lng,
           p.visible_to_clients AND p.home_printer IS NULL AS visible,
           u.account_status='active' AND a.status='approved' AS active
      FROM shop_codes c
      JOIN users original ON original.id=c.shop_id AND original.review_data=$2
      JOIN users u ON u.id=c.target_shop_id
      LEFT JOIN supplier_profiles p ON p.user_id=u.id
      LEFT JOIN approval_cases a ON a.user_id=u.id AND a.kind='supplier'
     WHERE c.code=$1 AND u.review_data=$2`,
    [code, review],
  );
  if (!target) fail(404, 'shop_code_not_found');
  // Never use a hidden or residential location as a distance oracle.
  if (!target.visible) return { code, status: 'unavailable', nearest: null };
  const viewer = { role: 'client', reviewData: review, paperPreview };
  if (!target.paused && target.active) {
    const store = await loadShopCodeCatalogue(db, [target.id]);
    if (paperPreview) await loadMarketPolicy(db,store);
    const shop = openCounter(store, target.id, viewer, null, at);
    if (shop) return { code, status: 'open', shop };
  }
  if (target.lat == null || target.lng == null) return { code, status: 'unavailable', nearest: null };
  const { rows } = await db.query(
    `
    SELECT p.user_id AS id FROM supplier_profiles p
    JOIN users u ON u.id=p.user_id
    JOIN approval_cases a ON a.user_id=u.id AND a.kind='supplier' AND a.status='approved'
    WHERE p.user_id<>$1 AND p.home_printer IS NULL AND p.visible_to_clients AND NOT p.is_closed
      AND u.account_status='active' AND u.review_data=$2 AND p.pickup_available
      AND NOT EXISTS (SELECT FROM shop_codes s WHERE s.shop_id=p.user_id AND s.paused)`,
    [target.id, review],
  );
  const store = await loadShopCodeCatalogue(
    db,
    rows.map((r) => r.id),
  );
  if (paperPreview) await loadMarketPolicy(db,store);
  const location = { lat: Number(target.lat), lng: Number(target.lng) };
  const nearest =
    rows
      .map((r) => openCounter(store, r.id, viewer, location, at))
      .filter((s) => s && Number.isFinite(s.distanceMeters))
      .sort((a, b) => a.distanceMeters - b.distanceMeters)[0] ?? null;
  return { code, status: 'unavailable', nearest };
}

async function recordScan(db, result, client, at) {
  // Anonymous scans retain a daily count only. The first signed-in scan within
  // a day of activation can attribute a new client once across all shops.
  await db.query(
    `
    INSERT INTO shop_code_daily_scans(code,day,review_data,scans) VALUES($1,$2,$3,1)
    ON CONFLICT(code,review_data,day) DO UPDATE SET scans=shop_code_daily_scans.scans+1`,
    [result.code, manilaDay(at), client?.reviewData === true],
  );
  if (client && result.shop) {
    await db.query(
      `
      INSERT INTO shop_code_first_visits(client_id,code,shop_id,visited_at,review_data)
      SELECT id,$2,$3,$4,$5 FROM users WHERE id=$1 AND review_data=$5
        AND created_at BETWEEN $4::timestamptz-interval '24 hours' AND $4
        AND NOT EXISTS (SELECT FROM orders WHERE client_id=$1)
      ON CONFLICT (client_id) DO NOTHING`,
      [client.id, result.code, result.shop.supplierId, at, client.reviewData === true],
    );
  }
}

async function readCodes(db, { review, at, ownerId = null, code = null }) {
  const { rows } = await db.query(
    `
    SELECT c.code, c.shop_id AS "shopId", p.shop_name AS "shopName",
      destination.id AS "targetShopId", dest.shop_name AS "targetShopName",
      c.paused, c.version, c.sign_status AS "signStatus",
      (SELECT COALESCE(sum(scans),0)::bigint FROM shop_code_daily_scans d
        WHERE d.code=c.code AND d.review_data=$2
          AND d.day BETWEEN date_trunc('week',$1::date::timestamp)::date AND $1::date) AS scans,
      (SELECT count(*) FROM shop_code_first_visits v WHERE v.review_data=$2 AND v.shop_id=c.shop_id) AS arrivals,
      (SELECT count(*) FROM orders o WHERE o.supplier_id=c.shop_id AND o.review_data=$2
        AND EXISTS (SELECT FROM shop_codes sign WHERE sign.code=o.data->'inStore'->>'shopCode')
        AND NOT EXISTS (SELECT FROM order_removals removed WHERE removed.order_id=o.id)) AS orders
    FROM shop_codes c JOIN users u ON u.id=c.shop_id
    LEFT JOIN supplier_profiles p ON p.user_id=c.shop_id
    LEFT JOIN users destination ON destination.id=c.target_shop_id AND destination.review_data=$2
    LEFT JOIN supplier_profiles dest ON dest.user_id=destination.id
    WHERE u.review_data=$2 AND ($3::text IS NULL OR (c.shop_id=$3 AND u.account_status='active'
      AND EXISTS (SELECT FROM approval_cases WHERE kind='supplier' AND user_id=c.shop_id AND status='approved')
      AND EXISTS (SELECT FROM user_role_memberships WHERE role='supplier' AND user_id=c.shop_id)))
      AND ($4::text IS NULL OR c.code=$4) ORDER BY c.code`,
    [manilaDay(at), review, ownerId, code],
  );
  return rows.map(({ scans, arrivals, orders, targetShopId, targetShopName, ...row }) => ({
    ...row,
    shopName: row.shopName || 'Print shop',
    url: shopLink(row.code),
    stats: { scansThisWeek: scans, orders, newUsers: arrivals },
    ...(ownerId ? {} : { targetShopId, targetShopName }),
  }));
}

async function updateCode(db, actor, current, changes, at, reason) {
  const before = {
    targetShopId: current.targetShopId,
    paused: current.paused,
    signStatus: current.signStatus,
    version: current.version,
  };
  const after = { ...before, ...changes, version: current.version + 1 };
  const result = await db.query(
    `
    UPDATE shop_codes SET paused=$1,sign_status=$2,target_shop_id=COALESCE($3,target_shop_id),updated_at=$4,version=version+1
    WHERE code=$5 AND version=$6`,
    [after.paused, after.signStatus, after.targetShopId, at, current.code, current.version],
  );
  if (!result.rowCount) fail(409, 'shop_code_stale');
  await appendDirectAudit(
    db,
    {
      actor,
      action: actor.role === 'supplier' ? 'shop_code.sign_requested' : 'shop_code.update',
      entityType: 'shop_code',
      entityId: current.code,
      before,
      after,
      reason,
    },
    at,
  );
}

async function manage(db, actor, row, body, at, review) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !Number.isSafeInteger(body.expectedVersion) ||
    body.expectedVersion < 1 ||
    typeof body.reason !== 'string' ||
    !body.reason.trim() ||
    body.reason.length > 500 ||
    Object.keys(body).some(
      (key) => !['expectedVersion', 'reason', 'paused', 'signStatus', 'targetShopId'].includes(key),
    )
  ) {
    fail(400, 'invalid_shop_code_change');
  }
  const { reason, expectedVersion, ...changes } = body;
  if (
    !Object.keys(changes).length ||
    ('paused' in changes && typeof changes.paused !== 'boolean') ||
    ('signStatus' in changes && !signStates.includes(changes.signStatus)) ||
    ('targetShopId' in changes &&
      (typeof changes.targetShopId !== 'string' ||
        !changes.targetShopId.trim() ||
        changes.targetShopId.length > 200 ||
        changes.targetShopId.includes('\0')))
  )
    fail(400, 'invalid_shop_code_change');
  if (row.version !== expectedVersion) fail(409, 'shop_code_stale');
  if ('targetShopId' in changes) {
    const valid = await db.query(
      `
      SELECT 1 FROM users u
      JOIN supplier_profiles p ON p.user_id=u.id
      JOIN user_role_memberships m ON m.user_id=u.id AND m.role='supplier'
      JOIN approval_cases a ON a.user_id=u.id AND a.kind='supplier' AND a.status='approved'
      WHERE u.id=$1 AND u.account_status='active' AND u.review_data=$2 AND p.home_printer IS NULL`,
      [changes.targetShopId, review],
    );
    if (!valid.rowCount) fail(400, 'invalid_shop_code_target');
  }
  if (Object.keys(changes).some((key) => row[key] !== changes[key])) {
    await updateCode(db, actor, row, changes, at, reason.trim());
  }
}

function file(kind, rows) {
  if (!rows.length) fail(404, 'shop_code_not_found');
  const pdf = kind.endsWith('.pdf');
  return {
    contentType: pdf ? 'application/pdf' : 'image/svg+xml',
    filename: kind === 'signs.pdf' ? 'shop-signs.pdf' : rows[0].code + '-' + kind,
    bytes: pdf ? shopSignPdf(rows) : kind === 'qr.svg' ? shopQrSvg(rows[0].code) : shopSignSvg(rows[0]),
  };
}

export async function routeShopCode({ db, req, path, at, identity, store, body }) {
  const scan = scanRoute.exec(path);
  const owner = ownerRoute.exec(path);
  const staff = staffRoute.exec(path);
  const role = req.headers['x-gridgo-role'] || identity?.role;
  if (identity) {
    if (!(await designPreview(db, identity, role))) fail(404, 'not_found');
    if (req.headers['x-gridgo-worker-token']) fail(403, 'shop_owner_required');
  } else {
    if (!scan) fail(401, 'unauthorized');
    const {
      rows: [policy],
    } = await db.query(
      "SELECT settings->'shopSignPagesEnabled' AS enabled FROM platform_settings WHERE singleton",
    );
    if (policy?.enabled !== true) fail(404, 'not_found');
  }
  if (scan) {
    if (
      identity &&
      (role !== 'client' || !identityHasMembership(identity, 'client') || req.headers['x-gridgo-shop-id'])
    )
      fail(403, 'forbidden');
    if (req.method !== (scan[2] ? 'POST' : 'GET')) fail(405, 'method_not_allowed');
    const key = identity?.id || requestClientKey(req);
    if (tooManyRequests('shop-code:' + key, 60, 60000)) fail(429, 'rate_limited');
    const result = await resolveCode(db, readableCode(scan[1]), identity, at,
      Boolean(identity && req.headers['x-gridgo-paper-preview'] === '1'));
    if (scan[2]) await recordScan(db, result, identity, at);
    return { body: result };
  }
  const query = { review: identity.reviewData === true, at };
  let actor = { id: identity.id, role, name: identity.name };
  if (owner) {
    if (role !== 'supplier') fail(403, 'forbidden');
    const member = selectedShop(store, identity, req.headers['x-gridgo-shop-id']);
    assertActiveShop(member);
    if (member.role !== 'owner') fail(403, 'shop_owner_required');
    query.ownerId = member.shopId;
    actor = { ...actor, actorUserId: identity.id, shopRole: 'owner' };
  } else {
    if (
      !staff ||
      !['ops_admin', 'super_admin'].includes(role) ||
      !identityHasMembership(identity, role) ||
      req.headers['x-gridgo-shop-id']
    )
      fail(403, 'forbidden');
    if (staff[1] && staff[1] !== 'signs.pdf') query.code = staff[1];
    if (req.method === 'PATCH' && role !== 'super_admin') fail(403, 'forbidden');
  }
  const rows = await readCodes(db, query);
  if (req.method === 'GET' && staff && !staff[1]) return { body: { shopCodes: rows } };
  if (req.method === 'GET' && staff?.[1] === 'signs.pdf' && !staff[2]) return file('signs.pdf', rows);
  const current = rows[0];
  if (!current) fail(404, 'shop_code_not_found');
  const download = owner?.[1] || staff?.[2];
  if (req.method === 'GET' && download?.includes('.')) return file(download, rows);
  if (req.method === 'GET' && !download) return { body: { shopCode: current } };
  if (req.method === 'POST' && owner?.[1] === 'sign') {
    if (current.signStatus === 'not_ordered') {
      await updateCode(db, actor, current, { signStatus: 'requested' }, at, 'Official counter sign requested');
    }
  } else if (req.method === 'PATCH' && staff && query.code && !download) {
    await manage(db, actor, current, body, at, query.review);
  } else fail(405, 'method_not_allowed');
  const [shopCode] = await readCodes(db, query);
  return { body: { shopCode } };
}
