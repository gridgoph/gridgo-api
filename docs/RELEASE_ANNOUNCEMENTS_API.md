# App release announcements

`POST /release-announcements` accepts a server-only `Authorization: Bearer`
credential from `RELEASE_ANNOUNCE_TOKEN`. Unset/empty configuration returns
`404 not_found`; missing or incorrect credentials return `401 unauthorized`.
The token comparison uses the same constant-time digest comparison as firstmate.
The token never goes into the mobile bundle, response, audit, or request log.

`POST /firstmate/release-announcements` accepts the same body using
`FIRSTMATE_TRACKER_TOKEN` instead. It shares the same idempotency record; it is
for manual triggering or safely retrying a failed workflow call, not forcing
another broadcast for an already accepted version.

```json
{ "app": "rider", "version": "1.0.112", "channel": "play", "track": "alpha", "buildNumber": 112,
  "storeTracks": [
    { "track": "production", "carriedBuild": 108, "availableBuild": 108 },
    { "track": "alpha", "carriedBuild": 112, "availableBuild": 112 }
  ] }
```

`app` is exactly `client`, `supplier`, or `rider`. `version` is three unsigned
integer components (up to nine digits each), without leading zeros, prefixes,
whitespace, or prerelease suffixes. `channel` is optional and is exactly `apk`,
`play`, or `ios`; omitting it means `apk`, so the existing APK workflow body
keeps its meaning. An APK notice takes no other field.

A store notice (`play` or `ios`) also takes:

| Field | Values | Absent means |
|---|---|---|
| `track` | `play`: `internal`, `alpha` (closed testing), `beta` (open testing), `production`. `ios`: `testflight`, `app_store` | `alpha` for `play`, `testflight` for `ios`: what the tooling sent before tracks |
| `buildNumber` | the announced build (Android `versionCode`, iOS `CFBundleVersion`), a JSON integer 1–999999999 | unknown build: see [Tracks](#tracks) |
| `storeTracks` | the store's current state for this app: at most one entry per track of the channel, each `{ track, carriedBuild, availableBuild }` | no snapshot; the recorded state is used |

In `storeTracks`, `carriedBuild` is the highest build the track offers to any
of its users in any rollout state (a staged or halted rollout counts) and
`availableBuild` the highest build it gives **everyone** on the track (a
completed, fully rolled-out release); either may be `null`, and
`availableBuild` never exceeds `carriedBuild`. A notice is the caller's claim
that its track now gives everyone `buildNumber`, so a snapshot entry for the
notice's own track must not say less. Once a `production` (Play) or
`app_store` (iOS) record exists for the app, a testing notice must include a
`storeTracks` entry for that public track; without one it is refused, because a
promotion the server has not seen would make a production install on a newer
build look like a tester. Invalid bodies return
`400 invalid_release_announcement`. Other methods return `405` after auth.

The first call returns `201 { announcement }`. Later calls for the same
`(app, version, channel, track)` return `200 { announcement }` containing the
original record and counts, without adding inbox rows, audit records, or push
sends; they still record their snapshot. The APK notice and each store track's
notice for one version are separate records, each sent at most once, so a
build announced to closed testing is announced again when it reaches
production. History lives in `release_announcements`, independently of
recipient inbox retention. The domain transaction/advisory lock covers the
deduplication record, the track record, inbox, audit, and claimed-device
outbox. Concurrent requests and both routes share it. Migrations
`1791849600000`, `1792153000000` and `1796880000000` must run before
deployment; no schema is created at boot. The last one keys an existing Play
notice as `alpha` and an existing iOS notice as `testflight`, so their retries
stay no-ops.

The `announcement` record carries `releaseChannel`, `releaseTrack` (store
notices only) and `storeTarget` (see below) beside `app`, `version`,
`buildNumber` (when given), the copy and the counts. Records written before
channels existed have none of these and were APK notices; store records
written before tracks have no `releaseTrack`.

### Production notices

Google Play production promotion and App Store release stay manual. Once a
version is live there, the release tooling's scheduled store check (or
firstmate, through `POST /firstmate/release-announcements`) sends the same
body with `"track": "production"` or `"track": "app_store"`, the build number
and a snapshot. Send it only when the release is fully available: a staged
Play rollout or an App Store phased release is announced when it completes.

## Install channels

Each app reports how it was installed as `installChannel`, and its installed
store build as `buildNumber`, on `POST /devices` (signed in or not; see
[Operational model: `POST /devices`](OPERATIONAL_MODEL_V2_API.md#post-devices)):

| `installChannel` | Install | Receives |
|---|---|---|
| `apk` | APK download from GRIDGO | the APK notice, when the APK workflow publishes the release |
| `play` | Google Play, any track | Play notices, per [Tracks](#tracks) |
| `ios` | TestFlight or the App Store | iOS notices, per [Tracks](#tracks) |

A registration that reports no channel — every build released before this field —
counts as `apk`, so current APK users keep receiving the APK notice exactly as
before. An old Play build that reports nothing is also treated as `apk` and may
receive one or two early APK notices until it updates to a build that reports
`play`. A registration without `buildNumber` has an unknown build. Each
re-registration replaces both stored values.

A release notice is pushed only to that app's devices whose channel matches
(`apk` includes devices that report nothing) and, for a store notice, that its
track reaches. Inbox rows follow the same rule per account: an account
receives the notice when at least one registered install of that app is
reached, and only those installs are pushed. An account with no registered
install of the app receives only the APK notice, as before. An account none of
whose installs is reached receives no row.

## Tracks

Google Play promotes one bundle from track to track, and an App Store build is
a TestFlight build first, so no build can know its track. GRIDGO never asks the
phone; it decides per device from the build the phone reports and, per app and
store, the highest build each track has carried and made available
(`release_store_tracks`, from `storeTracks` and from each notice). Recorded
values only ever rise. The rule (`src/release-channels.js`):

1. An install already on the announced build or newer is never told.
2. **Production and the App Store** serve everyone, testers included: their
   notice reaches every install of that store below the build, and every
   install whose build is unknown.
3. **A testing notice** (`internal`, `alpha`, `beta`, `testflight`) for build
   C reaches a device only when **every** track that could have given it its
   installed build now gives everyone at least C. A track could have given
   build X when it has carried X or a newer build (or has carried nothing
   recorded). An unknown build, or one newer than anything recorded, could
   have come from any recorded track. The notice's own track always counts as
   serving C.

So a production install never hears a testing notice: production carried its
build and does not give everyone the testing build. Before any production
record exists, the only recorded track is the testing one, so every Play
install (old builds included) hears its notice exactly as before tracks.

| Device build | Recorded tracks | Notice | Reached |
|---|---|---|---|
| unknown | `alpha` only | `alpha` 112 | yes (as before tracks) |
| 110 | `alpha` 121, `production` 115 | `alpha` 121 | no: production carried 110 |
| 118 | `alpha` 121, `production` 115 | `alpha` 121 | yes: only testing carried 118 |
| unknown | `alpha` 121, `production` 115 | `alpha` 121 | no: could be production |
| 120 | `alpha` 124, `production` carried 121, available 115 (staged) | `alpha` 124 | no: may be a staged production install |
| 110, 118 or unknown | `production` available 121 | `production` 121 | yes |
| 126 | `internal` 130, `alpha` 126 | `internal` 130 | no: may be a closed-testing tester |

Limits that err towards silence, never towards a wrong store: a tester whose
build was later promoted to production misses testing notices until a
testing-only build reaches them (Play installs it on its own); an `internal`
notice reaches only installs already on an internal-only build; a notice
without `buildNumber` cannot skip installs already on it. Play does not report
who leaves a testing programme, so a former tester still on a testing-only
build keeps hearing testing notices until production passes that build.

The rule is only as fresh as the recorded production state. Every store notice
from the tooling carries `storeTracks`, read from the store right before the
call, so the decision uses the store as it is at send time; once production is
recorded, a testing notice without the public track's entry is refused.

Recorded builds only ever rise: a stale or retried snapshot can never hide a
newer build. The cost is that a wrong value (a tooling bug, or a staged
rollout that was halted and withdrawn) stays too high, which errs towards
silence: installs up to that build count as possibly production and miss
testing notices. No route lowers it. The repair is a reviewed manual statement
against the API database, for example
`UPDATE release_store_tracks SET carried_build = 115, updated_at = now() WHERE app = 'rider' AND channel = 'play' AND track = 'production';`
(keep `available_build` at or below `carried_build`), recorded with its reason
in the operations log; the next store call then raises it again from the
store's real state.

Fan-out cost: one primary-key read of at most four track rows per notice, one
pass over the app's memberships and device registrations, and outbox rows
checked against each recipient's own devices only. No per-device query and no
store call happen inside the API.

The shared staff-announcement machinery writes one `announcement` notification
per matching membership (clients/suppliers/riders), with the matching `appRole`.
Claimed-device delivery uses the existing after-commit outbox and its retry
policy. A user with several apps receives the notice only in the matching app
where its device registration identifies that app. Legacy claimed devices
without `appRole` retain the existing membership-based fallback.

Signed-out devices whose retained `appRole` matches the release also receive
an anonymous announcement after commit, under the same channel and track rule.
Fresh anonymous registrations do not record an app identity, so unidentified
devices are excluded from all release broadcasts: sending a client update to
an unknown supplier/rider install would advertise the wrong app. Ordinary
staff `everyone` announcements still reach all unclaimed devices. Anonymous
delivery remains best effort, without durable retry.

Copy is fixed per channel and track (shown for Rider; each app uses its own label):

| Channel | Track | Title | Body |
|---|---|---|---|
| `apk` | — | `GRIDGO Rider 1.0.112 is ready` | `Update now for the latest fixes and features.` |
| `play` | `internal`, `alpha`, `beta` | `GRIDGO Rider 1.0.112 is ready for Play testers` | `Update from the Play Store to try the latest fixes and features.` |
| `play` | `production` | `GRIDGO Rider 1.0.112 is on the Play Store` | `Update from the Play Store for the latest fixes and features.` |
| `ios` | `testflight` | `GRIDGO Rider 1.0.112 is in TestFlight` | `Update in TestFlight for the latest fixes and features.` |
| `ios` | `app_store` | `GRIDGO Rider 1.0.112 is on the App Store` | `Update from the App Store for the latest fixes and features.` |

The APK copy is unchanged. The three mobile apps recognize this exact APK title
format on an `announcement` tap and open their existing fixed APK download URL,
even when signed out. The store titles deliberately do not match that format,
so a released build that predates channels opens its inbox instead of the APK
download.

### Notification data

Release notices add fixed fields to the push `data`, to the inbox
notification (`GET /notifications`) and to the announcement record:

| `releaseChannel` | `releaseTrack` | `storeTarget` | The app opens |
|---|---|---|---|
| `apk` | — | `apk_download` | its existing fixed APK download URL, as today |
| `play` | `internal`, `alpha`, `beta`, `production` | `play_store` | the Google Play listing for its own package, `ph.gridgo.<app>` (`market://details?id=ph.gridgo.<app>`, falling back to `https://play.google.com/store/apps/details?id=ph.gridgo.<app>`) |
| `ios` | `testflight` | `testflight` | the TestFlight app (`itms-beta://`), never the APK download |
| `ios` | `app_store` | `app_store` | its own App Store page (`itms-apps://apps.apple.com/app/id<its App Store id>`) |

Signed-in devices receive `{ notificationId, type: "announcement", at,
releaseChannel, releaseTrack, storeTarget }`; signed-out devices receive
exactly `{ type: "announcement", releaseChannel, releaseTrack, storeTarget }`.
An APK notice and a store notice recorded before tracks carry no
`releaseTrack`; read its absence as `alpha` on `play` and `testflight` on
`ios`. The inbox row also carries `releaseBuild` when the notice named its
build. The values are only ever those in the table. No URL comes from a
payload: the app maps `storeTarget` to its own fixed destination. An app should
act on a release notice only when `releaseChannel` matches its own install
channel, and treat an unknown `storeTarget` as "open the inbox" — which is
what released builds do with `app_store`. Staff announcements carry none of
these fields.

## App contract

The client, supplier and rider apps implement the same contract:

1. **Report the build.** Every `POST /devices` body (signed in or not) adds
   `buildNumber`: the installed store build as a string of digits, from
   `expo-application`'s `nativeBuildVersion` (add `expo-application` to the
   app's `package.json` as a direct dependency; today it is only present
   transitively, and adding it needs a new native build) (Android `versionCode`, iOS
   `CFBundleVersion`). Omit it on web, in development builds whose value is
   not a release build number, and whenever it does not match
   `^[1-9][0-9]{0,8}$`; never send `0`. `installChannel` stays `apk`, `play`
   or `ios` from the build (`EXPO_PUBLIC_APP_DISTRIBUTION`) and platform, as
   today. No build needs to know its Play track or whether it came from
   TestFlight: the installed `expo-application` (57) reports `APP_STORE` for
   both TestFlight and App Store installs, so the server decides by build.
2. **Open the right store.** Add `app_store` to the known store targets, mapped
   to `itms-apps://apps.apple.com/app/id<App Store id>` with the
   `https://apps.apple.com/app/id<App Store id>` fallback, belonging to the
   `ios` channel. `play_store` and `testflight` keep their destinations. An
   unknown target still opens the inbox.
3. **Label by track.** Treat a missing `releaseTrack` as `alpha` (Play) or
   `testflight` (iOS). Where the inbox or an update banner names the store,
   say "Play testing" for `internal`/`alpha`/`beta`, "Play Store" for
   `production`, "TestFlight" and "App Store" for the iOS tracks.
4. **Hide what is already installed.** An inbox row whose `releaseBuild` is at
   most the installed build is already satisfied: show it as read or hide it,
   never as an update to take.
5. **Keep the APK behaviour.** The legacy APK title match and `apk_download`
   destination are unchanged.

## Release workflow and rollout

Each app's `android-release.yml` calls this route only on a push to `main`,
after both the server upload and GitHub Release succeed, using the version from
`steps.config.outputs.version`. That APK call needs no `channel`. Manual
dispatches and PRs do not broadcast. The request has a 15-second timeout and
refuses redirects. An unset repository secret produces a notice and a
job-summary entry. HTTP/network failures produce a warning and a job-summary
entry while leaving the published release successful.

Store notices come from each app's scheduled store check
(`store-release-notices.yml`), which reads the store and calls this route with
`"channel": "play"` or `"channel": "ios"` only once the build is available. The
tooling contract for tracks:

- **Every store call** sends `track`, `buildNumber` and `storeTracks`. For Play,
  read the tracks of the app in one read-only edit (`edits.tracks.list`, the
  edit deleted afterwards, as the check already does): per track,
  `carriedBuild` is the highest version code in any release whose status is
  `completed`, `inProgress` or `halted`, and `availableBuild` the highest in a
  `completed` release without `userFraction`. For iOS, `testflight` carries
  and makes available the highest build in external TestFlight testing
  (valid, not expired, approved); `app_store` carries the build of any App
  Store version that is live or rolling out in a phased release, and makes
  available the build of a version that is live with its phased release
  finished or not used.
- **Testing notices** keep their current trigger (a pending upload artifact
  whose track has fully made the build available) and add the fields above.
- **Production notices** are new: on each scheduled run, when `production`
  (Play) or `app_store` (iOS) makes available a build higher than the last
  one the check announced there, send that track's notice for that build's
  version. The route deduplicates, so a repeated run is a no-op. Firstmate can
  send the same body by hand through the firstmate route.

Firstmate installs the same `RELEASE_ANNOUNCE_TOKEN` value as an API environment
variable and as a GitHub repository secret in `gridgo-client`, `gridgo-supplier`,
and `gridgo-rider`. Keep the existing API `FIRSTMATE_TRACKER_TOKEN` for manual
calls. Deploy the API migration/code and configure the tokens before promoting
the mobile workflows. This feature does not configure any secret itself.

**Promotion checklist step.** Before the first Play production promotion of
an app, and before its first App Store release, send one store call for that
app whose `storeTracks` includes the `production` (or `app_store`) entry, as
the store reports it — through the updated tooling or by hand through the
firstmate route (a testing notice for the current testing build, which
deduplicates if already sent, records its snapshot). Until a production record
exists every Play install counts as a tester, which is today's behaviour; the
server cannot see a promotion on its own.

Rollout order: deploy this API first; it keeps every existing body's meaning.
Then ship the app builds that report `buildNumber` and the tooling that sends
`storeTracks`, **before the first Play production promotion or App Store
release**. Once a production record exists, a testing notice from the old tooling
(no `storeTracks`) is refused rather than sent against a possibly stale
production state.

**Older API image on the new schema.** Between the migration and the container
replacement, or after an image-only rollback, the previous image inserts a store
notice without a track. A database trigger records it as `alpha` (Play) or
`testflight` (iOS), the track it always meant, so the notice is sent as before
and a retry on the new image does not send it again. That image does not apply
the track rule: once a production record exists, do not send testing notices
while it is running.
