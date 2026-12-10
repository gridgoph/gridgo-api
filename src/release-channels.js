/**
 * Which installs may hear about an app release (docs/RELEASE_ANNOUNCEMENTS_API.md#tracks).
 *
 * Google Play promotes one bundle from track to track and an App Store build
 * is a TestFlight build first, so no build knows its track. The server decides
 * per device from two facts it does know: the build number the phone reports,
 * and the highest build each store track has carried (in any rollout state)
 * and fully made available, as the release tooling reports them.
 *
 * The rule: production (Play) and the App Store serve everyone, so their
 * notice reaches every install of that store not already on the build. A
 * testing notice for build C reaches a device only when every track that
 * could have given it its installed build now gives everyone at least C. A
 * device is eligible for at least one of those tracks, so its store can give
 * it C now, and a production install (its build was carried by production)
 * never hears of a build production does not yet give to everyone.
 */

export const RELEASE_TRACKS = Object.freeze({
  play: Object.freeze(["internal", "alpha", "beta", "production"]),
  ios: Object.freeze(["testflight", "app_store"]),
});

/** A store notice without a track is the one the tooling sent before tracks existed. */
export const DEFAULT_RELEASE_TRACK = Object.freeze({ play: "alpha", ios: "testflight" });

/** The production track of each store: anyone with the app can update from it. */
export const PUBLIC_RELEASE_TRACK = Object.freeze({ play: "production", ios: "app_store" });

/** Where a notice sends the person. Apps map each value to a fixed destination. */
export function releaseStoreTarget(channel, track = null) {
  if (channel === "apk") return "apk_download";
  if (channel === "play") return "play_store";
  if (channel === "ios") return track === "app_store" ? "app_store" : "testflight";
  return null;
}

/** Every (channel, track, storeTarget) a notice may carry; anything else is refused. */
export function validReleaseFields({ releaseChannel, releaseTrack, storeTarget }) {
  if (releaseChannel === "apk") return releaseTrack === undefined && storeTarget === "apk_download";
  if (typeof releaseChannel !== "string" || !Object.hasOwn(RELEASE_TRACKS, releaseChannel)) return false;
  const tracks = RELEASE_TRACKS[releaseChannel];
  // Notices written before tracks carry none; their target is the channel's default.
  const track = releaseTrack ?? DEFAULT_RELEASE_TRACK[releaseChannel];
  return tracks.includes(track) && storeTarget === releaseStoreTarget(releaseChannel, track);
}

const BUILD = /^[1-9][0-9]{0,8}$/;

/**
 * A store build number: Android versionCode or iOS CFBundleVersion, a whole
 * number from 1 to 999999999, as a JSON number or a string of digits.
 * `undefined`/`null` is "not reported".
 */
export function parseBuildNumber(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 999_999_999) return { ok: true, value };
  if (typeof value === "string" && BUILD.test(value)) return { ok: true, value: Number(value) };
  return { ok: false };
}

export function installChannelOf(record) {
  return record?.installChannel || "apk";
}

/**
 * `tracks` is this app's store state for the notice's channel:
 * `Map<track, { carriedBuild, availableBuild }>`, already including the
 * notice's own track. `release` is `{ channel, track, buildNumber }`;
 * `buildNumber` is null when the caller did not say which build it is.
 */
export function releaseReachesDevice(device, release, tracks) {
  if (installChannelOf(device) !== release.channel) return false;
  if (release.channel === "apk") return true;
  const installed = Number.isSafeInteger(device.buildNumber) ? device.buildNumber : null;
  const target = release.buildNumber;
  if (installed !== null && target !== null && installed >= target) return false;
  // Everyone with the app may install from production or the App Store,
  // testers included, so its notice needs no track evidence.
  if (release.track === PUBLIC_RELEASE_TRACK[release.channel]) return true;
  const known = new Set([...tracks.keys(), release.track]);
  // Tracks that carried a build at least as new as the installed one could
  // have given it that build. A track with no recorded build might have.
  let sources = installed === null ? [] : [...known].filter(track => {
    const carried = tracks.get(track)?.carriedBuild ?? null;
    return carried === null || carried >= installed;
  });
  // Unreported, or newer than anything recorded: any known track may be its source.
  if (sources.length === 0) sources = [...known];
  return sources.every(track => track === release.track
    || (target !== null && (tracks.get(track)?.availableBuild ?? 0) >= target));
}

/** Integer columns read back as numbers; a missing row reads as no record. */
export function releaseTrackMap(rows) {
  return new Map(rows.map(row => [row.track, {
    carriedBuild: row.carried_build === null ? null : Number(row.carried_build),
    availableBuild: row.available_build === null ? null : Number(row.available_build),
  }]));
}

/**
 * Validate the optional `storeTracks` snapshot: Play's or App Store Connect's
 * tracks for this app, as `[{ track, carriedBuild, availableBuild }]`.
 */
export function parseStoreTracks(channel, value) {
  if (value === undefined) return { ok: true, value: [] };
  const tracks = Object.hasOwn(RELEASE_TRACKS, channel) ? RELEASE_TRACKS[channel] : null;
  if (!tracks || !Array.isArray(value) || value.length > tracks.length) return { ok: false };
  const seen = new Set();
  const parsed = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false };
    if (Object.keys(entry).some(key => !["track", "carriedBuild", "availableBuild"].includes(key))) return { ok: false };
    if (!tracks.includes(entry.track) || seen.has(entry.track)) return { ok: false };
    seen.add(entry.track);
    const carried = parseBuildNumber(entry.carriedBuild);
    const available = parseBuildNumber(entry.availableBuild);
    if (!carried.ok || !available.ok || typeof entry.carriedBuild === "string" || typeof entry.availableBuild === "string") return { ok: false };
    if (available.value !== null && (carried.value === null || available.value > carried.value)) return { ok: false };
    parsed.push({ track: entry.track, carriedBuild: carried.value, availableBuild: available.value });
  }
  return { ok: true, value: parsed };
}

/**
 * The device decisions a release notice was fanned out with, held beside the
 * in-memory notification while its transaction enqueues pushes. It is never
 * persisted: the outbox rows written from it are the durable decision.
 */
const decidedDevices = new WeakMap();

/** `decisions` is `[deviceId, reached]` for every registration the fan-out judged. */
export function rememberReleaseDevices(notification, decisions) {
  decidedDevices.set(notification, new Map(decisions));
}

/**
 * `null` when no decision is held: a delivery retry reads the record afresh,
 * and a browser push subscription is never one of the judged registrations.
 */
export function releaseDeviceDecision(notification, device) {
  const decisions = decidedDevices.get(notification);
  return decisions?.has(device.id) ? decisions.get(device.id) : null;
}
