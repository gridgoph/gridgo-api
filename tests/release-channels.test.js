import test from "node:test";
import assert from "node:assert/strict";
import {
  parseBuildNumber, parseStoreTracks, releaseReachesDevice, releaseStoreTarget, validReleaseFields,
  rememberReleaseDevices, releaseDeviceDecision,
} from "../src/release-channels.js";
import { assertStrangerSafeMessage, announcementPushMessage, pushMessageFor } from "../src/push.js";
import { deviceAcceptsNotification } from "../src/push-outbox.js";

const tracks = (entries) => new Map(Object.entries(entries).map(([track, [carriedBuild, availableBuild]]) => [track, { carriedBuild, availableBuild }]));
const reaches = (device, release, state) => releaseReachesDevice(device, { app: "rider", ...release }, state);
const play = (buildNumber) => ({ installChannel: "play", ...(buildNumber ? { buildNumber } : {}) });
const ios = (buildNumber) => ({ installChannel: "ios", ...(buildNumber ? { buildNumber } : {}) });

test("the APK notice keeps its exact audience: unreported and apk installs only", () => {
  const release = { channel: "apk", track: null, buildNumber: null };
  assert.equal(reaches({}, release, new Map()), true);
  assert.equal(reaches({ installChannel: null }, release, new Map()), true);
  assert.equal(reaches({ installChannel: "apk", buildNumber: 999 }, release, new Map()), true);
  assert.equal(reaches(play(1), release, new Map()), false);
  assert.equal(reaches(ios(1), release, new Map()), false);
  // A store notice never reaches an APK or unreported install.
  for (const device of [{}, { installChannel: "apk", buildNumber: 1 }]) {
    assert.equal(reaches(device, { channel: "play", track: "production", buildNumber: 5 }, tracks({ production: [5, 5] })), false);
  }
});

test("before production exists every Play install hears the testing notice, old builds included", () => {
  // The tooling that predates tracks sends neither track nor build.
  const legacy = { channel: "play", track: "alpha", buildNumber: null };
  const state = tracks({ alpha: [null, null] });
  assert.equal(reaches(play(), legacy, state), true);
  assert.equal(reaches(play(110), legacy, state), true);
  const current = { channel: "play", track: "alpha", buildNumber: 112 };
  assert.equal(reaches(play(), current, tracks({ alpha: [112, 112] })), true);
  assert.equal(reaches(play(111), current, tracks({ alpha: [112, 112] })), true);
  assert.equal(reaches(play(112), current, tracks({ alpha: [112, 112] })), false, "already installed");
  assert.equal(reaches(play(113), current, tracks({ alpha: [113, 112] })), false, "already newer");
});

test("a production install never hears a testing notice", () => {
  // Production fully serves 115; closed testing serves 120 and now 121.
  const state = tracks({ alpha: [121, 121], production: [115, 115] });
  const testing = { channel: "play", track: "alpha", buildNumber: 121 };
  for (const build of [100, 110, 115]) assert.equal(reaches(play(build), testing, state), false, `production build ${build}`);
  // An old build that reports no number could be either: it is treated as production.
  assert.equal(reaches(play(), testing, state), false);
  // A build production never carried came from testing.
  assert.equal(reaches(play(118), testing, state), true);
  assert.equal(reaches(play(120), testing, state), true);
  // The legacy notice without a build is equally safe once production exists.
  assert.equal(reaches(play(), { channel: "play", track: "alpha", buildNumber: null }, state), false);
  assert.equal(reaches(play(110), { channel: "play", track: "alpha", buildNumber: null }, state), false);
  assert.equal(reaches(play(118), { channel: "play", track: "alpha", buildNumber: null }, state), true);
});

test("a staged production rollout counts as production for its installs, and is not yet a public notice", () => {
  // 125 is rolling out to part of production; 115 is the last full release.
  const state = tracks({ alpha: [126, 126], production: [125, 115] });
  assert.equal(reaches(play(125), { channel: "play", track: "alpha", buildNumber: 126 }, state), false);
  assert.equal(reaches(play(124), { channel: "play", track: "alpha", buildNumber: 126 }, state), false);
  // Notifying production of 125 needs it fully available: the call itself says so.
  const full = tracks({ alpha: [126, 126], production: [125, 125] });
  assert.equal(reaches(play(115), { channel: "play", track: "production", buildNumber: 125 }, full), true);
});

test("a production notice reaches production installs, testers behind it and old builds, never installs already on it", () => {
  const state = tracks({ alpha: [121, 121], production: [121, 121] });
  const notice = { channel: "play", track: "production", buildNumber: 121 };
  assert.equal(reaches(play(115), notice, state), true);
  assert.equal(reaches(play(), notice, state), true);
  assert.equal(reaches(play(121), notice, state), false);
  assert.equal(reaches(play(122), notice, state), false);
  // Production serves everyone, testers included, even when closed testing lags behind it.
  const lagging = tracks({ alpha: [119, 119], production: [121, 121] });
  assert.equal(reaches(play(118), notice, lagging), true);
  assert.equal(reaches(play(), notice, lagging), true);
  assert.equal(reaches(ios(100), notice, lagging), false);
});

test("an internal-only build is announced only to installs that already run internal-only builds", () => {
  const state = tracks({ internal: [130, 130], alpha: [126, 126], production: [121, 121] });
  const internal = { channel: "play", track: "internal", buildNumber: 130 };
  assert.equal(reaches(play(129), internal, state), true);
  assert.equal(reaches(play(126), internal, state), false, "may be a closed-testing tester");
  assert.equal(reaches(play(121), internal, state), false);
  assert.equal(reaches(play(), internal, state), false);
});

test("TestFlight and the App Store follow the same rule; an App Store install never hears a TestFlight notice", () => {
  const state = tracks({ testflight: [44, 44], app_store: [40, 40] });
  const beta = { channel: "ios", track: "testflight", buildNumber: 44 };
  assert.equal(reaches(ios(40), beta, state), false);
  assert.equal(reaches(ios(), beta, state), false);
  assert.equal(reaches(ios(42), beta, state), true);
  const store = { channel: "ios", track: "app_store", buildNumber: 44 };
  const released = tracks({ testflight: [44, 44], app_store: [44, 44] });
  assert.equal(reaches(ios(40), store, released), true);
  assert.equal(reaches(ios(), store, released), true);
  assert.equal(reaches(ios(44), store, released), false);
  // Before the App Store exists, TestFlight works as it always did.
  const legacy = { channel: "ios", track: "testflight", buildNumber: null };
  assert.equal(reaches(ios(), legacy, tracks({ testflight: [null, null] })), true);
  assert.equal(reaches(play(), legacy, tracks({ testflight: [null, null] })), false);
});

test("an installed build newer than anything recorded is treated as unknown", () => {
  const state = tracks({ alpha: [121, 121], production: [115, 115] });
  assert.equal(reaches(play(500), { channel: "play", track: "production", buildNumber: 501 }, tracks({ alpha: [121, 121], production: [501, 501] })), true);
  // Unknown with production known: never a testing notice.
  assert.equal(reaches(play(500), { channel: "play", track: "alpha", buildNumber: null }, state), false);
});

test("build numbers and store snapshots are strict", () => {
  assert.deepEqual(parseBuildNumber(undefined), { ok: true, value: null });
  assert.deepEqual(parseBuildNumber(null), { ok: true, value: null });
  assert.deepEqual(parseBuildNumber(112), { ok: true, value: 112 });
  assert.deepEqual(parseBuildNumber("112"), { ok: true, value: 112 });
  for (const bad of [0, -1, 1.5, 1e9, "0", "012", " 1", "1a", "", true, {}, []]) assert.equal(parseBuildNumber(bad).ok, false, JSON.stringify(bad));
  assert.deepEqual(parseStoreTracks("play", undefined), { ok: true, value: [] });
  assert.deepEqual(parseStoreTracks("play", [{ track: "production", carriedBuild: 5, availableBuild: 4 }, { track: "alpha", carriedBuild: null, availableBuild: null }]).value,
    [{ track: "production", carriedBuild: 5, availableBuild: 4 }, { track: "alpha", carriedBuild: null, availableBuild: null }]);
  for (const bad of [
    null, {}, [{ track: "app_store", carriedBuild: 1, availableBuild: 1 }],
    [{ track: "alpha", carriedBuild: 1, availableBuild: 2 }], [{ track: "alpha", carriedBuild: null, availableBuild: 2 }],
    [{ track: "alpha", carriedBuild: "1", availableBuild: null }], [{ track: "alpha", carriedBuild: 1, availableBuild: 1, url: "x" }],
    [{ track: "alpha", carriedBuild: 1, availableBuild: 1 }, { track: "alpha", carriedBuild: 1, availableBuild: 1 }],
  ]) assert.equal(parseStoreTracks("play", bad).ok, false, JSON.stringify(bad));
  assert.equal(parseStoreTracks("apk", []).ok, false);
});

test("release push fields are fixed values, and old notices without a track stay valid", () => {
  assert.equal(releaseStoreTarget("apk"), "apk_download");
  assert.equal(releaseStoreTarget("play", "alpha"), "play_store");
  assert.equal(releaseStoreTarget("play", "production"), "play_store");
  assert.equal(releaseStoreTarget("ios", "testflight"), "testflight");
  assert.equal(releaseStoreTarget("ios", "app_store"), "app_store");
  assert.equal(validReleaseFields({ releaseChannel: "ios", storeTarget: "testflight" }), true);
  assert.equal(validReleaseFields({ releaseChannel: "ios", releaseTrack: "app_store", storeTarget: "testflight" }), false);
  assert.equal(validReleaseFields({ releaseChannel: "apk", releaseTrack: "alpha", storeTarget: "apk_download" }), false);
  const message = announcementPushMessage({ title: "t", body: "b", releaseChannel: "ios", releaseTrack: "app_store" });
  assert.deepEqual(message.data, { type: "announcement", releaseChannel: "ios", releaseTrack: "app_store", storeTarget: "app_store" });
  assert.doesNotThrow(() => assertStrangerSafeMessage(message));
  assert.deepEqual(announcementPushMessage({ title: "t", body: "b", releaseChannel: "apk" }).data,
    { type: "announcement", releaseChannel: "apk", storeTarget: "apk_download" });
  assert.throws(() => assertStrangerSafeMessage({ data: { type: "announcement", releaseChannel: "play", releaseTrack: "https://x", storeTarget: "play_store" } }));
  const signedIn = pushMessageFor({ id: "ntf_1", type: "announcement", at: "2026-12-10T00:00:00.000Z", releaseChannel: "play", releaseTrack: "production", storeTarget: "play_store", releaseBuild: 9 });
  assert.deepEqual(signedIn.data, { notificationId: "ntf_1", type: "announcement", at: "2026-12-10T00:00:00.000Z", releaseChannel: "play", releaseTrack: "production", storeTarget: "play_store" });
});

test("the outbox sends a release notice only to the devices its fan-out chose", () => {
  const store = { users: [{ id: "u1", role: "rider" }], userRoleMemberships: [{ userId: "u1", role: "rider" }], deviceTokens: [], notifications: [], orders: [] };
  const notification = { id: "ntf_1", userId: "u1", appRole: "rider", type: "announcement", releaseChannel: "play", releaseTrack: "alpha", storeTarget: "play_store", at: "2026-12-10T00:00:00.000Z" };
  const tester = { id: "dev_tester", userId: "u1", appRole: "rider", installChannel: "play", buildNumber: 120 };
  const production = { id: "dev_prod", userId: "u1", appRole: "rider", installChannel: "play", buildNumber: 110 };
  assert.equal(releaseDeviceDecision(notification, tester), null);
  rememberReleaseDevices(notification, [["dev_tester", true], ["dev_prod", false]]);
  assert.equal(deviceAcceptsNotification(store, tester, notification), true);
  assert.equal(deviceAcceptsNotification(store, production, notification), false);
  assert.equal(releaseDeviceDecision(notification, tester), true);
  // A registration the fan-out never judged (a browser push subscription) keeps its existing routing.
  assert.equal(releaseDeviceDecision(notification, { id: "wps_1" }), null);
  // A retry reads the record afresh: the channel still gates, the outbox row already chose the device.
  const reread = { ...notification };
  assert.equal(deviceAcceptsNotification(store, production, reread), true);
  assert.equal(deviceAcceptsNotification(store, { ...tester, installChannel: "apk" }, reread), false);
});
