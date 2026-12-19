import { isClaimedDevice, unclaimedDeviceTokens } from "./push.js";
import { releaseReachesDevice, releaseStoreTarget, rememberReleaseDevices } from "./release-channels.js";

export const ANNOUNCEMENT_AUDIENCES = new Map([
  ["everyone", null],
  ["clients", ["client"]],
  ["suppliers", ["supplier"]],
  ["riders", ["rider"]],
  ["ops", ["ops_admin", "super_admin"]],
]);

/**
 * An app-release notice reaches only the installs src/release-channels.js
 * lets it reach. An account whose installs of this app are all elsewhere gets
 * no inbox row; one with no registered install keeps the APK notice it always had.
 */
function releaseInstalls(devicesByUser, userId, release) {
  const installs = (devicesByUser.get(userId) || []).filter(device => !device.appRole || device.appRole === release.app);
  const decisions = installs.map(device => [device.id, releaseReachesDevice(device, release, release.tracks)]);
  const reached = decisions.some(([, reaches]) => reaches);
  return { decisions, receives: reached || (release.channel === "apk" && installs.length === 0) };
}

/**
 * Shared inbox/audit boundary. The caller saves and delivers after commit.
 * `release` is `{ app, channel, track, buildNumber, tracks }` for an app-release notice.
 */
export function appendAnnouncement(store, { audience, title, body, imageUrl = null, app = null, release = null, actor, reason = null, recipientIds = null, type = "announcement" }, { id, at, audit }) {
  const roles = ANNOUNCEMENT_AUDIENCES.get(audience);
  const decided = new Map();
  // hasRole, for every candidate at once: one pass over the memberships.
  const audienceIds = new Set(roles === null ? [] : (store.userRoleMemberships || []).filter(m => roles.includes(m.role)).map(m => m.userId));
  // One pass over the registry, rather than a scan of it per recipient.
  const devicesByUser = new Map();
  if (release) for (const device of store.deviceTokens || []) {
    if (!isClaimedDevice(device)) continue;
    if (!devicesByUser.has(device.userId)) devicesByUser.set(device.userId, []);
    devicesByUser.get(device.userId).push(device);
  }
  const named = recipientIds ? new Set(recipientIds) : null;
  const recipients = store.users.filter(candidate => {
    if (named && !named.has(candidate.id)) return false;
    if (roles !== null && !audienceIds.has(candidate.id)) return false;
    if (!release) return true;
    const { decisions, receives } = releaseInstalls(devicesByUser, candidate.id, release);
    if (receives) decided.set(candidate.id, decisions);
    return receives;
  });
  const fields = release ? {
    releaseChannel: release.channel,
    ...(release.track ? { releaseTrack: release.track } : {}),
    storeTarget: releaseStoreTarget(release.channel, release.track),
  } : {};
  const announcementId = id("anc");
  for (const recipient of recipients) {
    const notification = {
      id: id("ntf"), userId: recipient.id, type,
      ...(roles ? { audienceRoles: roles } : {}),
      ...(app ? { appRole: app } : {}),
      orderId: null, announcementId, title, body, ...fields,
      ...(release?.buildNumber ? { releaseBuild: release.buildNumber } : {}),
      ...(imageUrl ? { imageUrl } : {}), read: false, at,
    };
    if (release) rememberReleaseDevices(notification, decided.get(recipient.id));
    store.notifications.push(notification);
  }
  // Fresh anonymous installs have no appRole. Never guess their installed app.
  const unclaimed = (recipientIds ? [] : unclaimedDeviceTokens(store)).filter(device => (app ? device.appRole === app : audience === "everyone")
    && (!release || releaseReachesDevice(device, release, release.tracks)));
  audit(store, {
    actor, action: "announcement.broadcast", entityType: "announcement", entityId: announcementId,
    detail: { audience, title, ...fields, notifiedUsers: recipients.length, unclaimedDevices: unclaimed.length, hasImage: Boolean(imageUrl) },
    reason,
  });
  return {
    announcement: { id: announcementId, audience, title, body, imageUrl, ...fields, at, notifiedUsers: recipients.length, unclaimedDevices: unclaimed.length },
    unclaimed,
  };
}
