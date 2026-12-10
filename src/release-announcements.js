import { firstmateRefusal } from "./tracker.js";
import { INSTALL_CHANNELS } from "./push.js";
import { DEFAULT_RELEASE_TRACK, PUBLIC_RELEASE_TRACK, RELEASE_TRACKS, parseBuildNumber, parseStoreTracks, releaseTrackMap } from "./release-channels.js";

const APPS = new Map([["client", "Client"], ["supplier", "Supplier"], ["rider", "Rider"]]);
const VERSION = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

/**
 * The APK copy is the format released apps recognise to open the APK download,
 * so the store notices must never match it. A testing track's notice says so,
 * so a tester can tell it from the public release.
 */
const COPY = {
  apk: (label, version) => ({ title: `GRIDGO ${label} ${version} is ready`, body: "Update now for the latest fixes and features." }),
  play: (label, version, track) => track === PUBLIC_RELEASE_TRACK.play
    ? { title: `GRIDGO ${label} ${version} is on the Play Store`, body: "Update from the Play Store for the latest fixes and features." }
    : { title: `GRIDGO ${label} ${version} is ready for Play testers`, body: "Update from the Play Store to try the latest fixes and features." },
  ios: (label, version, track) => track === PUBLIC_RELEASE_TRACK.ios
    ? { title: `GRIDGO ${label} ${version} is on the App Store`, body: "Update from the App Store for the latest fixes and features." }
    : { title: `GRIDGO ${label} ${version} is in TestFlight`, body: "Update in TestFlight for the latest fixes and features." },
};

/** The request's channel, track, build and store snapshot, or null when any is invalid. */
function parseRelease(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !APPS.has(body.app) || typeof body.version !== "string"
      || body.version.length > 29 || !VERSION.test(body.version) || body.version.trim() !== body.version) return null;
  // No channel is the APK workflow call that predates stores.
  const channel = body.channel === undefined ? "apk" : body.channel;
  if (!INSTALL_CHANNELS.includes(channel)) return null;
  if (channel === "apk") {
    // The APK notice keeps its exact pre-track meaning.
    if (body.track !== undefined || body.buildNumber !== undefined || body.storeTracks !== undefined) return null;
    return { app: body.app, version: body.version, channel, track: null, buildNumber: null, storeTracks: [] };
  }
  const track = body.track === undefined ? DEFAULT_RELEASE_TRACK[channel] : body.track;
  if (!RELEASE_TRACKS[channel].includes(track)) return null;
  const build = parseBuildNumber(body.buildNumber);
  const snapshot = parseStoreTracks(channel, body.storeTracks);
  if (!build.ok || typeof body.buildNumber === "string" || !snapshot.ok) return null;
  // A snapshot that contradicts the notice's own claim is a tooling error, never a send.
  const own = snapshot.value.find(entry => entry.track === track);
  if (own && build.value !== null && ((own.availableBuild ?? 0) < build.value)) return null;
  return { app: body.app, version: body.version, channel, track, buildNumber: build.value, storeTracks: snapshot.value };
}

/**
 * Record what each track has carried and fully made available, never moving
 * a watermark down: a stale or retried snapshot cannot hide a newer build.
 */
async function recordStoreTracks(database, { app, channel, track, buildNumber, storeTracks }) {
  const entries = [...storeTracks];
  if (!entries.some(entry => entry.track === track)) entries.push({ track, carriedBuild: buildNumber, availableBuild: buildNumber });
  else if (buildNumber !== null) {
    const own = entries.find(entry => entry.track === track);
    own.carriedBuild = Math.max(own.carriedBuild, buildNumber);
  }
  await database.query(`INSERT INTO release_store_tracks(app,channel,track,carried_build,available_build,updated_at)
    SELECT $1,$2,entry.track,entry.carried_build,entry.available_build,now()
      FROM jsonb_to_recordset($3::jsonb) AS entry(track text, carried_build integer, available_build integer)
    ON CONFLICT (app,channel,track) DO UPDATE SET
      carried_build=GREATEST(release_store_tracks.carried_build,EXCLUDED.carried_build),
      available_build=GREATEST(release_store_tracks.available_build,EXCLUDED.available_build),
      updated_at=EXCLUDED.updated_at`,
  [app, channel, JSON.stringify(entries.map(entry => ({ track: entry.track, carried_build: entry.carriedBuild, available_build: entry.availableBuild })))]);
  // One primary-key range read: at most four rows.
  return releaseTrackMap((await database.query("SELECT track,carried_build,available_build FROM release_store_tracks WHERE app=$1 AND channel=$2", [app, channel])).rows);
}

export function isReleaseAnnouncementRoute(pathname) {
  return pathname === "/release-announcements" || pathname === "/firstmate/release-announcements";
}

/** Both credentials share the same durable idempotency key and transaction. */
export async function routeReleaseAnnouncement({ req, res, pathname, send, readBody, database, enqueueMutation, broadcast, env = process.env }) {
  if (!isReleaseAnnouncementRoute(pathname)) return false;
  const expected = pathname.startsWith("/firstmate/") ? env.FIRSTMATE_TRACKER_TOKEN : env.RELEASE_ANNOUNCE_TOKEN;
  // Reuse the firstmate SHA-256 + timingSafeEqual bearer check, without its route-specific copy.
  const refusal = firstmateRefusal(req, String(expected || "").trim());
  if (refusal) { send(res, refusal.status, { error: refusal.error }); return true; }
  if (req.method !== "POST") { send(res, 405, { error: "method_not_allowed" }); return true; }
  const release = parseRelease(await readBody(req));
  if (!release) {
    send(res, 400, { error: "invalid_release_announcement" });
    return true;
  }
  const { app, version, channel, track, buildNumber } = release;
  const result = await enqueueMutation(async () => {
    // Once production (or the App Store) is recorded, a testing notice must
    // say where production is now: a stale record would count a production
    // install on a newer build as a tester.
    const publicTrack = PUBLIC_RELEASE_TRACK[channel];
    if (publicTrack && track !== publicTrack && !release.storeTracks.some(entry => entry.track === publicTrack)
        && (await database.query("SELECT 1 FROM release_store_tracks WHERE app=$1 AND channel=$2 AND track=$3", [app, channel, publicTrack])).rowCount) {
      return { status: 400, error: "invalid_release_announcement" };
    }
    // A retry still refreshes the track snapshot; it never sends twice.
    const tracks = channel === "apk" ? new Map() : await recordStoreTracks(database, release);
    const previous = await database.query("SELECT announcement FROM release_announcements WHERE app=$1 AND version=$2 AND channel=$3 AND track=$4", [app, version, channel, track ?? ""]);
    if (previous.rows.length) return { status: 200, announcement: previous.rows[0].announcement };
    const announcement = await broadcast({
      app, audience: `${app}s`, ...COPY[channel](APPS.get(app), version, track),
      release: { app, channel, track, buildNumber, tracks },
      actor: { role: "system" }, reason: "Published app release",
    });
    const record = { ...announcement, app, version, ...(buildNumber ? { buildNumber } : {}) };
    await database.query("INSERT INTO release_announcements(app,version,channel,track,announcement) VALUES ($1,$2,$3,$4,$5::jsonb)", [app, version, channel, track ?? "", JSON.stringify(record)]);
    return { status: 201, announcement: record };
  });
  if (result.error) send(res, result.status, { error: result.error });
  else send(res, result.status, { announcement: result.announcement });
  return true;
}
