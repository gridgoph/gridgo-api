import crypto from 'node:crypto';
import webpush from 'web-push';
import { hasRole, hasSupplierAppAccess } from './notifications.js';

const REVIEW_DATA_PREFIX = '[Review data] '; // src/push.js

// Subscription URLs are caller input. Only browser push services may receive
// server requests; no redirects, arbitrary ports or credential-bearing URLs.
export function validPushEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.hash && !u.port
      && (u.hostname === 'fcm.googleapis.com'
        || u.hostname === 'updates.push.services.mozilla.com'
        || u.hostname === 'web.push.apple.com'
        || u.hostname.endsWith('.notify.windows.com'));
  } catch { return false; }
}
function keyBytes(value, length) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)
    && Buffer.from(value, 'base64url').length === length;
}
export function validSubscription(subscription) {
  if (!validPushEndpoint(subscription?.endpoint)
    || !keyBytes(subscription?.keys?.auth, 16)
    || !keyBytes(subscription?.keys?.p256dh, 65)) return false;
  try {
    crypto.ECDH.convertKey(Buffer.from(subscription.keys.p256dh, 'base64url'), 'prime256v1');
    return true;
  } catch { return false; }
}

export async function loadVapid(database, env = process.env) {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject } = env;
  if (publicKey || privateKey || subject) {
    if (!publicKey || !privateKey || !subject) throw new Error('web_push_configuration_invalid');
    const key = crypto.createECDH('prime256v1');
    key.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    if (key.getPublicKey().toString('base64url') !== publicKey) throw new Error('web_push_configuration_invalid');
    webpush.getVapidHeaders('https://web.push.apple.com', subject, publicKey, privateKey, 'aes128gcm');
    return { publicKey, privateKey, subject };
  }
  return database.transaction(async () => {
    const existing = (await database.query('SELECT public_key, private_key, subject FROM web_push_vapid WHERE singleton')).rows[0];
    if (existing) return { publicKey: existing.public_key, privateKey: existing.private_key, subject: existing.subject };
    const keys = { ...webpush.generateVAPIDKeys(), subject: 'https://gridgo-api.talasora.com' };
    await database.query('INSERT INTO web_push_vapid(public_key, private_key, subject) VALUES ($1,$2,$3)', [keys.publicKey, keys.privateKey, keys.subject]);
    return keys;
  });
}

export async function listWebSubscriptions(database, { ids, userIds } = {}) {
  const where = ids ? ' WHERE id = ANY($1::text[])' : userIds ? ' WHERE user_id = ANY($1::text[])' : '';
  return (await database.query(`SELECT * FROM web_push_subscriptions${where}`, ids ? [ids] : userIds ? [userIds] : [])).rows.map(row => ({
    id: row.id, userId: row.user_id, appRole: row.app_role,
    endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth },
  }));
}

export async function unregisterWebSubscription(database, userId, endpoint) {
  return database.query('DELETE FROM web_push_subscriptions WHERE user_id=$1 AND endpoint=$2', [userId, endpoint]);
}

/** A closed account keeps its users row, so the foreign key never removes its browsers. */
export async function removeClientWebSubscriptions(database, userId) {
  return database.query("DELETE FROM web_push_subscriptions WHERE user_id=$1 AND app_role='client'", [userId]);
}

/**
 * `role` is the role the request selected (X-GRIDGO-Role). Only an explicit
 * `client` registers a client browser; every other caller keeps the shop
 * contract, so a person who is both never changes role by accident.
 */
export async function routeWebPush({ database, store, user, role, method, pathname, body, userAgent, delivery }) {
  if (!user) return { status: 401, body: { error: 'unauthorized' } };
  // Only a shop or client workspace may register. Turning alerts off works from
  // any workspace, because the dashboard signs out of staff ones too.
  if (role && !['client', 'supplier'].includes(role) && pathname !== '/web-push/unsubscribe') {
    return { status: 403, body: { error: 'forbidden' } };
  }
  const appRole = role === 'client' ? 'client' : 'supplier';
  if (!(appRole === 'client' ? hasRole(store, user.id, 'client') : hasSupplierAppAccess(store, user.id))) {
    return { status: 403, body: { error: 'forbidden' } };
  }
  if (method === 'GET' && pathname === '/web-push/public-key') {
    return delivery.configured
      ? { status: 200, body: { publicKey: delivery.publicKey } }
      : { status: 503, body: { error: 'web_push_unavailable' } };
  }
  if (method === 'POST' && pathname === '/web-push/unsubscribe') {
    if (!validPushEndpoint(body?.endpoint)) return { status: 400, body: { error: 'invalid_web_push_endpoint' } };
    await unregisterWebSubscription(database, user.id, body.endpoint);
    return { status: 200, body: { ok: true } };
  }
  if (method === 'POST' && pathname === '/web-push/subscribe') {
    if (!delivery.configured) return { status: 503, body: { error: 'web_push_unavailable' } };
    if (!validSubscription(body?.subscription)) return { status: 400, body: { error: 'invalid_web_push_subscription' } };
    const s = body.subscription;
    // A new id on replacement invalidates queued work, including when a shared
    // browser switches away and then back to the same account (ABA ownership).
    const refreshed = await database.query(`UPDATE web_push_subscriptions SET user_agent=$5, updated_at=now()
      WHERE endpoint=$1 AND user_id=$2 AND p256dh=$3 AND auth=$4 AND app_role=$6 RETURNING id`,
      [s.endpoint, user.id, s.keys.p256dh, s.keys.auth, String(userAgent || '').slice(0, 512), appRole]);
    if (refreshed.rowCount) return { status: 200, body: { ok: true } };
    await database.query('DELETE FROM web_push_subscriptions WHERE endpoint=$1', [s.endpoint]);
    await database.query(`INSERT INTO web_push_subscriptions(id, endpoint, p256dh, auth, user_id, user_agent, app_role)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [crypto.randomUUID(), s.endpoint, s.keys.p256dh, s.keys.auth, user.id, String(userAgent || '').slice(0, 512), appRole]);
    return { status: 200, body: { ok: true } };
  }
  return { status: 404, body: { error: 'not_found' } };
}

/** The page a click opens, from allowlisted data only, never an input URL. */
function clickPath(appRole, { orderId, type } = {}) {
  const order = orderId && !/^\.\.?$/.test(orderId) ? encodeURIComponent(orderId) : null;
  // gridgo-client-web routes: `order/:id/details` and `alerts`. A group notice
  // reaches members who may not open the host's order (notificationVisible).
  if (appRole === 'client' && type?.startsWith('group_')) return '/alerts';
  if (appRole === 'client') return order ? `/order/${order}/details` : '/alerts';
  return order ? `/supplier/jobs/${order}` : '/supplier';
}

/**
 * A browser may be shared, so a client browser never shows a name. The phone's
 * approved knock answer names the shop; here it uses the ordinary private words.
 */
function clientBrowserMessage(message) {
  if (message.data?.type !== 'express_knock_answer') return message;
  const prefix = message.title?.startsWith(REVIEW_DATA_PREFIX) ? REVIEW_DATA_PREFIX : '';
  return { ...message, title: `${prefix}GRIDGO update`, body: 'Open GRIDGO for the latest update.' };
}

export function createWebPushDelivery({ vapid = null, sendNotification = webpush.sendNotification.bind(webpush) } = {}) {
  return {
    configured: Boolean(vapid), publicKey: vapid?.publicKey,
    async send(source, [subscription]) {
      if (!vapid || !validSubscription(subscription)) return [{ ok: false, code: 'web_push_configuration_invalid' }];
      const client = subscription.appRole === 'client';
      const message = client ? clientBrowserMessage(source) : source;
      const url = clickPath(subscription.appRole, message.data);
      // As on the client's phone, a ringing call is delivered now or never.
      const ttl = client && message.transient ? 0
        : Number.isFinite(message.ttlSeconds) ? Math.min(3600, message.ttlSeconds) : 3600;
      // Web Push accepts up to 32 URL-safe characters for replacing a
      // pending message. Keep the shop identifier out of provider headers.
      const topic = message.collapseKey && ['express_knock', 'printer_demand'].includes(message.data?.type)
        ? crypto.createHash('sha256').update(message.collapseKey).digest('base64url').slice(0, 32) : null;
      // The browser can also replace an already displayed alert. Older
      // workers ignore tag and keep routing by notificationId.
      const payload = JSON.stringify({ title: message.title, body: message.body, data: message.data, url,
        ...(topic ? { tag: `gridgo-desk:${topic}` } : {}) });
      try {
        await sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, payload,
          { vapidDetails: vapid, ...(topic ? { topic } : {}),
            TTL: ttl, timeout: 10000, urgency: 'normal' });
        return [{ ok: true, prune: false, code: null }];
      } catch (error) {
        const status = Number(error?.statusCode);
        return [{ ok: false, prune: status === 404 || status === 410,
          code: Number.isInteger(status) && status >= 100 && status <= 599 ? `web_push_${status}` : 'web_push_transport_error' }];
      }
    },
  };
}
