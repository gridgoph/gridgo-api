import { isCopyCustodyNotice } from './scan-copy-settings.js';
import { productShownSoon, waitingCapacity } from './clients-waiting.js';
import { expressKnockCopy } from './express-knock-copy.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { releaseSwitch } from './release-switches.js';
import { expressAvailability, nightPingsMuted, shopOpenForExpress } from './shop-availability.js';
import { playBelowTargetSql } from './play-optin.js';
import { knownPlayInstallSql } from './play-install.js';
import { listWebSubscriptions } from "./web-push.js";
import { seasonPushAllowed } from "./season-windows.js";
import { activeShopMemberIds, hasRole, notificationVisible } from "./notifications.js";
import { supplierCanWork } from "./supplier-verification.js";
import { acceptsExpressKnock, installChannelOf, pushMessageFor } from "./push.js";
import { releaseDeviceDecision } from "./release-channels.js";
import { availableDispatch, riderOfferVisible } from "./dispatch-policy.js";
export function retryAt(attempts, at) {
  return at + Math.min(3600000, 30000 * 2 ** Math.max(0, attempts - 1));
}
export function outboxVerdict(row, results, at) {
  if (Number(new Date(row.expiresAt)) <= at) return "expired";
  if (results.some((r) => r.ok)) return "delivered";
  if (results.some((r) => r.prune)) return "suppressed";
  return row.attempts >= 8 ? "failed" : "pending";
}
function liveKnocks(store, notification, at) {
  const shopId = notification.shopId || notification.userId;
  const ids = new Set(notification.knockIds || [notification.knockId]);
  return (store.expressKnocks || []).filter(k => k.supplierId === shopId && ids.has(k.id)
    && k.status === 'waiting' && Date.parse(k.expiresAt) > Date.parse(at)
    && (!k.facts || !productShownSoon(store, k.facts.productType)));
}

/**
 * A client's website browser (only web subscriptions have an endpoint) belongs
 * to an active client and has no app to update. The phone rules below then
 * decide the rest, so a browser never hears what the client's phone would not.
 */
function clientBrowserAccepts(store, device, notification) {
  const person = (store.users || []).find(u => u.id === device.userId);
  return !notification.releaseChannel
    && (person?.accountStatus ?? 'active') === 'active'
    && hasRole(store, device.userId, 'client');
}

export function deviceAcceptsNotification(store, device, notification, at) {
  if (isCopyCustodyNotice(notification) && device.appRole !== 'supplier') return false;
  if (device.endpoint && device.appRole === 'client' && !clientBrowserAccepts(store, device, notification)) return false;
  if (notification.type === 'clients_waiting_recap') {
    const profile = store.supplierProfiles?.find(p => p.userId === notification.shopId);
    if (!releaseSwitch(store.settings, 'clientsWaiting').enabled || !profile || profile.availability?.printerDemandPings === false
      || !supplierCanWork(store, notification.shopId) || Date.parse(notification.expiresAt) <= Date.parse(at || new Date().toISOString())) return false;
  }
  if (notification.type === 'printer_demand') {
    const instant = at || new Date().toISOString(), shopId = notification.shopId || notification.userId;
    const profile = store.supplierProfiles?.find(p => p.userId === shopId);
    const current = profile && expressAvailability(profile, store.settings, instant);
    const members = (store.shopMemberships || []).filter(m => m.shopId === shopId);
    const modern=notification.demandVersion>=2;
    if (!profile || (modern?profile.availability?.printerDemandPings===false:!profile.availability?.printerDemandPings || !current?.nightWindow)
      || supplierMatchBlockersFor(store, instant)(shopId, profile).some(code=>!modern||!['shop_closed','shop_missed_jobs','shop_payment_overdue','home_offline'].includes(code))
      || (!modern&&current?.nightWindow?.night !== notification.night) || Date.parse(notification.expiresAt) <= Date.parse(instant)
      || (members.length && !members.some(m => m.userId === notification.userId && m.role === 'owner' && m.status === 'active'))) return false;
    // Clients waiting (version 3) is for a closed shop: once it opens, the push is moot.
    if (notification.demandVersion === 3 && (!releaseSwitch(store.settings, 'clientsWaiting').enabled
      || shopOpenForExpress(profile, store.settings, instant) || nightPingsMuted(profile, instant))) return false;
    if (store.waitingMarket && notification.demandVersion === 3 && notification.demandProducts?.length) {
      const fits = waitingCapacity(store.waitingMarket, instant);
      if (!notification.demandProducts.every(product => fits(profile, product))) return false;
      const count = store.waitingCounts?.get(notification.id);
      if (store.waitingCounts && (!count || count.total !== notification.demandCount
        || Date.parse(count.first_expiry) <= Date.parse(instant))) return false;
    }
  }
  if (notification.type === 'express_knock') {
    // A capable phone enables Knock. The website already supports answering.
    if (!releaseSwitch(store.settings, 'knock').enabled || (!device.endpoint && !acceptsExpressKnock(device))) return false;
    const instant = at || new Date().toISOString();
    const instantMs = Date.parse(instant);
    const shopId = notification.shopId || notification.userId;
    if (!Number.isFinite(Date.parse(notification.expiresAt)) || Date.parse(notification.expiresAt) <= instantMs) return false;
    if (!liveKnocks(store, notification, instant).length) return false;
    const person = (store.users || []).find(u => u.id === notification.userId);
    if ((person?.accountStatus ?? 'active') !== 'active'
      || !supplierCanWork(store, shopId)
      || !activeShopMemberIds(store, shopId).includes(notification.userId)
      || (store.shopTeamMemberSettings || []).some(m => m.shopId === shopId && m.userId === notification.userId && m.jobAlerts === false)) return false;
  }
  if (notification.type === 'shop_express_offer') {
    const order = store.orders?.find(order => order.id === notification.orderId);
    if (!order || order.state !== 'supplier_assigned' || order.shopAcceptance?.status !== 'pending'
      || order.supplierId !== (notification.shopId || notification.userId)
      || order.shopAcceptance.deadlineAt !== notification.expressOffer?.acceptBy
      || Date.parse(order.shopAcceptance.deadlineAt) <= Date.parse(at || new Date().toISOString())) return false;
  }
  if (notification.type === 'express_file_replacement_sent' && notification.appRole === 'supplier') {
    const order = store.orders?.find(order => order.id === notification.orderId);
    const deadline = order?.expressOrder?.fileReplacementAnswerBy
      ?? (order?.shopAcceptance?.status === 'pending' ? order.shopAcceptance.deadlineAt : null);
    if (!deadline || deadline !== notification.expiresAt || Date.parse(deadline) <= Date.parse(at || new Date().toISOString())) return false;
  }
  if (notification.type === 'play_optin'  && (device.platform !== 'android'
    || device.appRole !== notification.appRole || installChannelOf(device) === 'play')) return false;
  if (notification.type === "order_call_incoming" &&
      Date.parse(notification.callExpiresAt) <= Date.parse(at || new Date().toISOString())) return false;
  if (notification.type === "dispatch_available"
      && (!availableDispatch((store.orders || []).find(order => order.id === notification.orderId), store)
        || !riderOfferVisible((store.orders || []).find(order => order.id === notification.orderId), notification.userId, at || new Date().toISOString()))) return false;
  if (notification.type === "season_window" && !seasonPushAllowed(store, device, notification, at || undefined)) return false;
  // A Play or TestFlight install must not hear about an APK before its store has it, and vice versa.
  // Within a store, the release fan-out decided each device (src/release-channels.js).
  if (notification.releaseChannel) {
    if (installChannelOf(device) !== notification.releaseChannel) return false;
    if (releaseDeviceDecision(notification, device) === false) return false;
  }
  // A removed membership must not strand the only installed app without the
  // generic access-change notice. This exception never carries an order/case.
  if (
    device.userId === notification.userId &&
    notification.type === "role_changed" &&
    !notification.orderId &&
    !notification.approvalCaseId
  )
    return notificationVisible(store, notification, notification.userId);
  return (
    device.userId === notification.userId &&
    (!device.appRole ||
      !notification.appRole ||
      device.appRole === notification.appRole) &&
    notificationVisible(
      store,
      notification,
      notification.userId,
      device.appRole,
    )
  );
}
/**
 * Written inside the domain mutation, after notification rows exist. No token
 * material is copied. Returns how many outbox rows were written so `save()`
 * knows whether a post-commit drain is worth kicking.
 */
export async function enqueueNotificationPushes(
  database,
  store,
  notifications,
  at = undefined,
) {
  let queued = 0;
  const webSubscriptions = notifications.length ? await listWebSubscriptions(database, { userIds: [...new Set(notifications.map(row => row.userId))] }) : [];
  // A device only ever accepts its own user's notification, so each
  // notification checks that user's devices, not the whole registry: a release
  // fan-out stays linear in recipients rather than recipients × devices.
  const devicesByUser = new Map();
  if (notifications.length) for (const device of store.deviceTokens || []) {
    if (!devicesByUser.has(device.userId)) devicesByUser.set(device.userId, []);
    devicesByUser.get(device.userId).push(device);
  }
  // Batch outbox writes without changing notification or destination order.
  const targets = [];
  for (const n of notifications) {
    if (n.push === false || !notificationVisible(store, n, n.userId)) continue;
    for (const d of webSubscriptions)
      if (d.userId === n.userId && deviceAcceptsNotification(store, d, n, at)) targets.push([n.id, d.id, n.userId, true]);
    for (const d of devicesByUser.get(n.userId) || [])
      if (deviceAcceptsNotification(store, d, n, at)) targets.push([n.id, d.id, n.userId, false]);
  }
  for (let i = 0; i < targets.length; i += 256) {
    const values = [];
    const tuples = targets.slice(i, i + 256).map(([notificationId, destinationId, userId, web]) => {
      const start = values.length + 1;
      values.push(notificationId, destinationId, userId);
      const destination = web ? `NULL,$${start + 1}` : `$${start + 1},NULL`;
      return `($${start},${destination},$${start + 2})`;
    });
    queued += (await database.query(
      `INSERT INTO notification_push_outbox(notification_id,device_id,web_subscription_id,user_id)
       VALUES ${tuples.join(',')} ON CONFLICT DO NOTHING`, values,
    ))?.rowCount || 0;
  }
  return queued;
}
/**
 * Multi-process lease; a crash is retried after the lease, bounded
 * at-least-once transport.
 *
 * `drain()` is single-flight per process. A call that lands while a drain is
 * running returns at once and asks the running drain to make one more pass
 * when it finishes, so a row committed after the running drain's last claim is
 * still sent immediately instead of waiting for the next lifecycle tick. The
 * SQL lease (`status='sending'`, `FOR UPDATE SKIP LOCKED`) keeps other
 * processes from double-sending.
 */
/**
 * The notification a push is built from, with its delivery-time expiry. The
 * inbox row itself stays immutable.
 */
export function pushedNotification(store, n, deliveryAt) {
  if (n.type === 'express_knock' && n.knockCount > 1) {
    const waiting = liveKnocks(store, n, deliveryAt);
    // A group has no single knockId in the inbox. Keep its list routing
    // and omit single-job actions even if just one client still waits.
    if (waiting.length && waiting.length < n.knockCount) return {
      ...n, ...expressKnockCopy(waiting), expiresAt: waiting.map(k => k.expiresAt).sort().at(-1),
    };
  }
  if (n.type === 'printer_demand'&&!(n.demandVersion>=2)) {
    const profile = store.supplierProfiles.find(p => p.userId === (n.shopId || n.userId));
    const { nightWindow } = expressAvailability(profile, store.settings, deliveryAt);
    // A retry must honor shortened hours without extending the issued
    // deadline when hours are later expanded.
    return { ...n, expiresAt: new Date(Math.min(Date.parse(n.expiresAt), Date.parse(nightWindow.endsAt))).toISOString() };
  }
  // A rider offer push lives only as long as the reservation it announces.
  if (n.type === 'dispatch_available') {
    const expiresAt = (store.orders || []).find(order => order.id === n.orderId)?.dispatchOffer?.expiresAt;
    if (expiresAt) return { ...n, expiresAt };
  }
  return n;
}

export function createOutboxWorker({
  database,
  loadStore,
  delivery,
  webDelivery = null,
  clock = () => Date.now(),
}) {
  let busy = false;
  let again = false;
  return async function drain() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        await drainOnce();
      } while (again);
    } finally {
      busy = false;
      again = false;
    }
  };
  async function drainOnce() {
    await database.query(
      `UPDATE notification_push_outbox SET status='expired',updated_at=now() WHERE status IN ('pending','sending') AND expires_at<=now()`,
    );
    if (!delivery.configured && !webDelivery?.configured) return;
    async function processRow(row, store, webSubscriptions) {
      // A slow earlier send may outlive a batch lease. Renew only if this
      // attempt still owns the row; another worker's newer claim wins.
      const lease = await database.query(
        "UPDATE notification_push_outbox SET next_attempt_at=now()+interval '5 minutes' WHERE id=$1 AND status='sending' AND attempts=$2 RETURNING id",
        [row.id, row.attempts],
      );
      if (!lease.rowCount) return;
      const n = store.notifications.find((n) => n.id === row.notification_id);
      const isWeb = Boolean(row.web_subscription_id);
      const d = isWeb ? webSubscriptions.find(d => d.id === row.web_subscription_id)
        : store.deviceTokens.find((d) => d.id === row.device_id);
      let results = [];
      let status = "suppressed";
      const deliveryAt = new Date(clock()).toISOString();
      if (
        n &&
        d &&
        d.userId === row.user_id &&
        n.push !== false &&
        deviceAcceptsNotification(store, d, n, deliveryAt)
      ) {
        // Recheck opt-in/dismissal/campaign changes after the broadcast and
        // before retries. No stale campaign push after a Play build is seen.
        if (n.type === 'play_optin') {
          const allowed = await database.query(`SELECT 1 FROM tester_program_settings s
            LEFT JOIN tester_program_play_optins p ON p.app=s.app AND p.user_id=$1
            WHERE s.app=$2 AND s.campaign_enabled AND s.production_approved_at IS NULL
              AND ${playBelowTargetSql()}
              AND p.opted_in_at IS NULL AND COALESCE(p.dismiss_count,0)<3
              AND NOT ${knownPlayInstallSql('$1', '$2')}`, [n.userId, n.appRole]);
          if (!allowed.rowCount) {
            await database.query("UPDATE notification_push_outbox SET status='suppressed',updated_at=now() WHERE id=$1 AND status='sending' AND attempts=$2", [row.id, row.attempts]);
            return;
          }
        }
        try {
          const notification = pushedNotification(store, n, deliveryAt);
          results = await (isWeb ? webDelivery : delivery).send(pushMessageFor(notification, process.env, { at: deliveryAt }), [d]);
        } catch {
          results = [{ deviceId: d.id, ok: false, prune: false, code: "transport_error" }];
        }
        status = outboxVerdict(
          { attempts: row.attempts, expiresAt: row.expires_at },
          results,
          clock(),
        );
      }
      await database.query(
        `UPDATE notification_push_outbox SET status=$2,next_attempt_at=$3,updated_at=now(),last_code=$4 WHERE id=$1 AND status='sending' AND attempts=$5`,
        [
          row.id,
          status,
          new Date(retryAt(row.attempts, clock())).toISOString(),
          results[0]?.code || null,
          row.attempts,
        ],
      );
      if (isWeb && d && results.length) {
        await database.transaction(async () => {
          if (results.some(r => r.prune)) {
            await database.query('DELETE FROM web_push_subscriptions WHERE id=$1 AND user_id=$2', [d.id, row.user_id]);
          } else {
            await database.query(`UPDATE web_push_subscriptions SET
              last_success_at=CASE WHEN $3 THEN now() ELSE last_success_at END,
              last_failure_at=CASE WHEN $3 THEN last_failure_at ELSE now() END,
              last_failure_code=CASE WHEN $3 THEN NULL ELSE $4 END WHERE id=$1 AND user_id=$2`,
              [d.id, row.user_id, results.some(r => r.ok), results[0]?.code || null]);
          }
        });
      }
      if (!isWeb && results.some((r) => r.prune))
        await database.transaction(() =>
          database.query(
            "DELETE FROM device_tokens WHERE id=$1 AND user_id=$2 AND token=$3",
            [d.id, row.user_id, d.token],
          ),
        );
    }
    while (true) {
      const claimed = await database.transaction(
        () =>
          database.query(
            `WITH due AS (SELECT id FROM notification_push_outbox WHERE status IN ('pending','sending') AND ((device_id IS NOT NULL AND $1) OR (web_subscription_id IS NOT NULL AND $2)) AND next_attempt_at<=now() AND expires_at>now() ORDER BY id LIMIT 25 FOR UPDATE SKIP LOCKED) UPDATE notification_push_outbox o SET status='sending',attempts=attempts+1,next_attempt_at=now()+interval '5 minutes',updated_at=now() FROM due WHERE o.id=due.id RETURNING o.*`,
            [delivery.configured, Boolean(webDelivery?.configured)],
          ),
        { lockKey: "gridgo-push-outbox-claim" },
      );
      if (!claimed.rows.length) break;
      // One snapshot per claimed batch, read after the claim so ownership,
      // membership and deletion rechecks still see every commit that
      // preceded this attempt.
      const store = await loadStore(database, claimed.rows);
      const webSubscriptions = claimed.rows.some(row => row.web_subscription_id) ? await listWebSubscriptions(database, { ids: claimed.rows.map(row => row.web_subscription_id).filter(Boolean) }) : [];
      let next = 0;
      async function worker() {
        while (next < claimed.rows.length) {
          const row = claimed.rows[next++];
          await processRow(row, store, webSubscriptions);
        }
      }
      const outcomes = await Promise.allSettled(
        Array.from({ length: Math.min(10, claimed.rows.length) }, worker),
      );
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure) throw failure.reason;
    }
  }
}
