# Spotify Session Observer

A minimal native Android app (Kotlin) for one feasibility question. This is an
independent experiment, not affiliated with or endorsed by Spotify.

> Can Spotify playback be observed through Android broadcasts alone, without
> polling the Spotify Web API — reliably enough to feed a listening engine?

A foreground service registers a `BroadcastReceiver` dynamically, listens to the
three media broadcasts documented by Spotify for Android, parses every documented
intent extra, and appends each event to a normalized NDJSON session file. The
activity is a viewer: it binds to the service, shows recording and backup status,
and can show or share the detailed session activity.

## Scope

In scope:

- Dynamic `BroadcastReceiver` registration (no manifest receiver).
- `com.spotify.music.metadatachanged`
- `com.spotify.music.playbackstatechanged`
- `com.spotify.music.queuechanged`
- Parsing of all documented extras, including the common `timeSent` extra.
- A versioned, language-neutral playback-event contract (`schema_version` 1).
- One NDJSON file per observation session, with a header record describing the
  device, app, Spotify version, timezone, and parsing assumptions.
- Export by share sheet (no storage permission) or `adb pull`.
- Optional private Supabase Storage backup of closed captures.
- Chronological (arrival-order) event log with event time, receipt time, and latency.
- Clear and copy-log actions.
- A foreground service that keeps observation alive while the UI is closed, with
  a persistent low-importance notification and a Stop action.
- Plain JVM unit tests for parsing, normalization, serialization and file framing.

Explicitly out of scope:

- Spotify Web API requests, OAuth, tokens, or account data.
- Hosted processing or a listening-history database.
- Recommendation logic, session analytics, or production observability.
- Guaranteed delivery across every OEM battery manager or vendor.
- Derived events such as "skip" or "completed": see
  [Why events are observational](#why-events-are-observational-not-interpreted).

The app uses the `INTERNET` permission for opt-in backup. The
only runtime permission is `POST_NOTIFICATIONS`, requested for the
foreground-service notification; declining it leaves the service running without
a visible notification. Storage needs no permission: sessions live in
app-specific external storage.

## Documented broadcasts and extras

Source: [Spotify Android media notifications](https://developer.spotify.com/documentation/android/tutorials/android-media-notifications)
and [Android broadcasts guide](https://developer.android.com/develop/background-work/background-tasks/broadcasts).

| Broadcast | Extra | Type | Meaning |
| --- | --- | --- | --- |
| `metadatachanged` | `id` | String | Spotify URI for the track |
| `metadatachanged` | `artist` | String | Track artist |
| `metadatachanged` | `album` | String | Album name |
| `metadatachanged` | `track` | String | Track name |
| `metadatachanged` | `length` | Integer | Track length in **milliseconds** (observed; the linked page says seconds) |
| `playbackstatechanged` | `playing` | Boolean | `true` while playing |
| `playbackstatechanged` | `playbackPosition` | Integer | Current position in milliseconds |
| `queuechanged` | — | — | No action-specific extras |
| all three | `timeSent` | Long | `System.currentTimeMillis()` when Spotify posted the broadcast |

`timeSent` is what makes real latency measurement possible:

```
deliveryLatencyMs = receivedAtMs - timeSentMs
```

A negative value is not clamped; it exposes clock skew or a malformed broadcast.
If `timeSent` is absent or zero, the log shows `timeSent: (missing)` and
`latency n/a`. Every documented extra is still listed for its event type, with
`(missing)` when Spotify did not include it.

This is end-to-end delivery latency from Spotify's broadcast post to the
receiver callback. It includes binder/system scheduling and, on Android 14+,
any interval in which the app was cached and its broadcasts were queued. It is
not a measurement of audio latency.

Spotify can post sticky media broadcasts. Registering the receiver can therefore
immediately replay the last snapshot with an old `timeSent`; the resulting large
latency is real information about broadcast staleness, not a bug.

Older Spotify SDK documentation described `trackUri` / `trackDuration` instead
of `id` / `length`. They are not in the currently linked page and are not
mapped to typed fields. They still appear verbatim in the `raw` object of the
export, so a Spotify build emitting the older keys is visible rather than
silently discarded.

**Observed unit mismatch:** the linked page says `length` is seconds, but the
Spotify Android build tested here sends **milliseconds**. A 3:52 track arrived
as `232146`, not `232`. The log shows the raw milliseconds plus a readable
duration (for example `length: 232146 ms (3:52)`), and the export keeps the raw
value.

Example from the first device run:

```text
#7  metadatachanged  latency 503 ms
    ...
    track: Something In The Way
    length: 232146 ms (3:52)
```

## Keys observed beyond the documentation

A v0.2.0 session on 2026-12-01 (Nothing A015, Android 16 / SDK 36, Spotify
9.2.2.2593) carried extras that Spotify's page does not describe:

| Key | Appears in | Relation to a documented key |
| --- | --- | --- |
| `albumId` | metadata and playback state | extra album URI |
| `duration` | metadata and playback state | equal to `length` in 15/15 events |
| `playstate` | playback state | equal to `playing` in 11/11 events |
| `position` | metadata and playback state | equal to `playbackPosition` in 15/15 events |

Two more deviations from the documentation were confirmed:

- `metadatachanged` also carries `playbackPosition` / `position`.
- `playbackstatechanged` carries full track metadata (`id`, `track`, `artist`,
  `album`, `albumId`, `length`), not just `playing` and position.

The typed view ignores the aliases — but not track identity, which is taken from
any broadcast that carries it (see `track` above) — and every extra is preserved
in `raw`. That keeps the normalized core small while the extra keys stay
available for analysis and for detecting when Spotify changes them again.

## Normalized event contract (v1)

One file per session. UTF-8, LF-terminated NDJSON: one complete JSON object per
line, no wrapping array, no pretty printing. The first line is always a
`session_header`, every received broadcast adds one `playback_event` line, and a
`session_end` line is appended when the session is closed.

Consumers must parse line by line and ignore keys and `type` values they do not
know. This is what makes additive changes safe without a version bump.

### Common keys

| Key | Type | Notes |
| --- | --- | --- |
| `kind` | string | `session_header`, `playback_event`, or `session_end` |
| `schema` | string | Always `spotify.playback-event` |
| `schema_version` | int | `1` |
| `session_id` | string | UTC stamp plus random suffix, e.g. `20261201T101500Z-4f2a`; also the file name stem |

### `session_header`

| Key | Type | Notes |
| --- | --- | --- |
| `started_at` | string | ISO-8601 with offset, e.g. `2026-12-01T10:15:00.500+01:00` |
| `started_at_ms` | int | Same instant as epoch milliseconds |
| `zone_id` | string | IANA zone, e.g. `Europe/Berlin` |
| `app` | object | `version_name`, `version_code` of this observer |
| `device` | object | `manufacturer`, `model`, `android_release`, `sdk_int` |
| `spotify` | object | `version_name`, `version_code` of `com.spotify.music`; omitted when the package is not visible |
| `assumptions` | object | `track_duration_unit` and `playback_position_unit`, both `ms` in this build |

The header is what makes a real session interpretable later: field drift can be
correlated with a Spotify version, and the duration unit is an explicit
per-session assumption rather than a silent conversion.

### `playback_event`

| Key | Type | Notes |
| --- | --- | --- |
| `seq` | int | 1-based, monotonic within the session; equals the line's event ordinal |
| `type` | string | `metadata_changed`, `playback_state_changed`, `queue_changed`, `unknown_broadcast` |
| `received_at` | string | ISO-8601 with offset |
| `received_at_ms` | int | Epoch milliseconds |
| `posted_at_ms` | int | `timeSent`; omitted when Spotify did not send it |
| `delivery_latency_ms` | int | `received_at_ms - posted_at_ms`; may be negative; omitted when `posted_at_ms` is absent |
| `track` | object | Present when the broadcast carried track fields: always for `metadata_changed`, and for `playback_state_changed` when Spotify includes them |
| `playback` | object | Present only for `playback_state_changed` |
| `raw` | object | Every extra as a string, keys sorted |

`track`:

| Key | Type | Notes |
| --- | --- | --- |
| `uri` | string | Spotify URI from `id` |
| `name` | string | From `track` |
| `artist` | string | |
| `album` | string | |
| `duration_ms` | int | Raw `length` value; omitted when absent or `0`; unit recorded in the header `assumptions` |

`playback`:

| Key | Type | Notes |
| --- | --- | --- |
| `is_playing` | bool | `false` and `0` are preserved, never treated as missing |
| `position_ms` | int | Raw `playbackPosition` |

`track` can appear on consecutive records, because Spotify puts track metadata in
playback state broadcasts too. `type` is the change signal — never the presence
of `track` — so a consumer counting track changes must key on
`metadata_changed`, not on whether a `track` object exists.

Identity is taken from any broadcast that carries it, not from `metadata_changed`
alone. A session usually starts mid-track and may never see a metadata broadcast
for its first track; without this, that segment would be unattributable.

### `session_end`

| Key | Type | Notes |
| --- | --- | --- |
| `ended_at` | string | ISO-8601 with offset |
| `ended_at_ms` | int | |
| `event_count` | int | Number of `playback_event` lines written |
| `reason` | string | `user_clear`, `service_stopped`, or (captures before 0.3.0) `activity_destroyed` |

The end record is absent when the file was exported or the process was killed
before the session closed. A missing end record means "the session was still
open, or the app did not get to finish" — not "the session was empty";
`event_count` is recoverable by counting lines.

A session ends when you choose **More options → Clear activity → Start new session** (`user_clear`) or **Stop** in the
notification (`service_stopped`). Pressing Back or Home no longer ends it: the
foreground service keeps observing. Force-stopping the app, or installing a new
build over it, kills the process without a record.

Before 0.3.0 the receiver lived in the activity, so a Back press produced
`reason: "activity_destroyed"`; older captures still carry that value.

### Rules

- Absent values are **omitted**, never `null`. A key that is present always has
  a value. `track` and `playback` objects are omitted entirely when every member
  would be absent.
- Units live in key names (`_ms`). There is no bare `length` or `duration`.
- `raw` preserves the received strings exactly, including keys this build does
  not parse, so undocumented drift is never lost.
- Strings are escaped so a record can never contain a raw newline. One line is
  always one record.
- Key order is fixed by the serializer, so two runs over the same events produce
  byte-identical output.

### Why events are observational, not interpreted

The contract records what was received, not what it means. It does not emit
`skip`, `completed`, `replay`, or `started` events.

The observer cannot distinguish "the user skipped at 4 s" from "a broadcast was
coalesced or dropped while the app was cached" — both look like a gap. Android 14+
in particular can merge or delay context-registered broadcasts. Deriving
behavior from absence would encode a platform bug as user intent. Skip and
completion classification belongs to Phase 2 analysis, where the rules can be
written against measured delivery behavior and revised without changing what
was captured. Segment attribution and its known limits are documented in
[`experiments/session-analytics/README.md`](../session-analytics/README.md);
keep derived skip/completed decisions there, not in this observer schema.

### Compatibility

- Adding an optional key, or a new `type` value, is backward compatible.
- Renaming, removing, or changing the unit of an existing key requires a
  `schema_version` bump.
- Only one version exists today; there is no migration code.

### Example

```json
{"kind":"session_header","schema":"spotify.playback-event","schema_version":1,"session_id":"20261201T101500Z-4f2a","started_at":"2026-12-01T10:15:00.500+01:00","started_at_ms":1764573300500,"zone_id":"Europe/Berlin","app":{"version_name":"0.2.3","version_code":6},"device":{"manufacturer":"Google","model":"Pixel 7","android_release":"14","sdk_int":34},"spotify":{"version_name":"8.9.1","version_code":123456789},"assumptions":{"track_duration_unit":"ms","playback_position_unit":"ms"}}
{"kind":"playback_event","schema":"spotify.playback-event","schema_version":1,"session_id":"20261201T101500Z-4f2a","seq":1,"type":"metadata_changed","received_at":"2026-12-01T10:15:04.503+01:00","received_at_ms":1764573304503,"posted_at_ms":1764573304000,"delivery_latency_ms":503,"track":{"uri":"spotify:track:4uLU6hMCjMI75M1A2tKUQC","name":"Something In The Way","artist":"Nirvana","album":"Nevermind","duration_ms":232146},"raw":{"album":"Nevermind","artist":"Nirvana","id":"spotify:track:4uLU6hMCjMI75M1A2tKUQC","length":"232146","timeSent":"1764573304000","track":"Something In The Way"}}
{"kind":"playback_event","schema":"spotify.playback-event","schema_version":1,"session_id":"20261201T101500Z-4f2a","seq":2,"type":"playback_state_changed","received_at":"2026-12-01T10:15:04.505+01:00","received_at_ms":1764573304505,"posted_at_ms":1764573304001,"delivery_latency_ms":504,"playback":{"is_playing":true,"position_ms":0},"raw":{"playing":"true","playbackPosition":"0","timeSent":"1764573304001"}}
```

## Where sessions are stored and how to export them

File: `getExternalFilesDir(null)/sessions/<session_id>.ndjson`, falling back to
`filesDir/sessions/` when external storage is unavailable. App-private external
storage needs no permission on any supported release.

Three ways to get a file off the device:

1. **Share** — **More options → Share session file** opens the share sheet with the current
   session file through a `FileProvider`. No storage permission, no network
   permission. The session keeps recording while the sheet is open; the file is
   already flushed up to that moment.
2. **adb** —
   ```bash
   adb pull /sdcard/Android/data/com.afshar.spotifyobserver/files/sessions/
   ```
3. **Device Explorer** in Android Studio, same path.

Confirming **Clear activity** closes the current file with a `session_end` record and starts a
new one. A file is only created when the first event arrives, so opening the app
and leaving it idle leaves nothing behind.

The activity is `singleTask`, so launching it again reuses the running instance
instead of starting a second activity. Two instances would register two
receivers and record the same broadcasts twice, in two different session files.

The directory is bounded. At startup the app deletes sessions older than
**90 days**, then the oldest files until the directory is under **100 MB**; both
limits live in `SessionRetention`. Pruning runs before the new session starts, so
it can never touch the file being written. Retention is by age and size only, not
by export state — export anything you want to keep.

Validate a pulled file line by line:

```bash
node -e "require('fs').readFileSync(process.argv[1],'utf8').trim().split('\n').forEach((l,i)=>{const r=JSON.parse(l); if(r.seq!==undefined&&r.seq!==i)throw new Error('seq mismatch at line '+i+': '+r.seq)}); console.log('ok')" session.ndjson
```

## Build and run

New builds use the application ID `com.afshar.spotifyobserver`. Android installs this as a separate app from older `com.afshar.spotifysessionobserver` builds; existing captures, settings, and sign-in state stay with the old app and are not migrated automatically.

GitHub Actions verifies Observer changes on pull requests with an unsigned debug build, unit tests, and lint. On `main`, a new version builds and publishes the signed, Supabase-enabled release APK; pushes with an already published version verify unsigned builds and warm caches without restoring signing secrets or uploading APKs. To rebuild manually, open **Actions → Android Observer → Run workflow**, select **main**, and leave **warm_only** off. After build, unit tests, lint, and signature verification pass, download **spotify-observer-release.apk** directly under **Artifacts**. Downloads are available for seven days.

### CI build caching

The official Gradle setup action restores dependency distributions and the Gradle local task-output cache. Main builds write the cache; PRs read it only. All CI Gradle invocations enable `--build-cache`; Gradle invalidates outputs based on task inputs instead of reusing an entire working directory. Node dependencies use the existing npm lockfile cache. No signing keystore, APK artifact, or credentials are cached. To benchmark a warm build without publishing, run the workflow on `main` with **warm_only** enabled or rerun a cache-only main job at the same commit; compare step times and `FROM-CACHE` task counts. A changed input can legitimately require recompilation.

For GitHub Actions builds, configure these repository variables under
**Settings → Secrets and variables → Actions → Variables**:

| Variable | Value |
| --- | --- |
| `OBSERVER_PROJECT_REF` | The project ref from `https://<project-ref>.supabase.co` |
| `OBSERVER_PUBLISHABLE_KEY` | The Supabase `sb_publishable_…` key |

### Release signing

The workflow signs the release APK with a long-lived private key stored in
repository secrets. Never commit the keystore or its passwords.

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64 of the release keystore |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Key alias (`spotify-observer`) |
| `ANDROID_KEY_PASSWORD` | Key password |

Local release builds read the same values from `OBSERVER_KEYSTORE_PATH`,
`OBSERVER_KEYSTORE_PASSWORD`, `OBSERVER_KEY_ALIAS`, and
`OBSERVER_KEY_PASSWORD`; without them `assembleRelease` produces an unsigned
APK. Keep an encrypted backup of the keystore and password. Losing the key
means the next update needs an uninstall, which clears app-private captures and
sign-in state.

The first release install replaces any APK signed with an older debug key, so
Android may require one uninstall after syncing pending captures. Every later
release signed with this key updates in place.

CI always embeds the project ref and publishable key. Never add a Supabase secret key, `service_role` key, or account password to Actions. Backup stays off on the phone until you sign in.

Each fresh CI runner generates its own debug signing key. Android can reject an update over an installation signed with another key. **Stop recording, export your captures, and verify the exported files before uninstalling.** Uninstalling removes the app’s local captures.

```bash
bash fetch-app-remote.sh
./gradlew testDebugUnitTest
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Or open the project in Android Studio and run the `app` configuration.

## Device validation procedure

Requirements: Android 8.0 (API 26) or newer, Spotify for Android signed in, and
**Device Broadcast Status** enabled in Spotify's settings (Spotify documents that
it may be off by default for some accounts).

1. Launch **Spotify Session Observer**. The Recording card must show **Listening**
   and wait for the first playback event.
2. Switch to Spotify and, in one sitting, play a track, pause, resume, seek,
   skip forward, skip back, and change tracks in a queue.
3. Wait one minute, then return to the observer. On Android 14+ some broadcasts
   may arrive only now, with large latencies; that is platform delivery behavior.
4. Choose **More options → Share session file** and send the file to yourself, or `adb pull` the
   `sessions/` directory.
5. Run the line-by-line check above, then record, per session:
   - lines per `type` and whether every track change produced a
     `metadata_changed`
   - whether `playback_state_changed` precedes or follows its
     `metadata_changed` for the same track change
   - whether `queue_changed` fires on queue edits, autoplay transitions, and
     track changes
   - whether any documented extra was `(missing)` in `raw`
   - latency range, negative latencies, and gaps in `seq`
6. Tap **Stop** in the notification (or confirm **Clear activity** in the app) and confirm the
   file ends with a `session_end` record whose `event_count` matches the number
   of event lines. Pressing Back or Home leaves the service running.

That last check distinguishes a clean session from one cut short by the OS.

### Result — 2026-12-01, v0.2.0

Nothing A015 (Android 16, SDK 36), Spotify 9.2.2.2593, `Asia/Tehran`.

- 19 events (11 `playback_state_changed`, 4 `metadata_changed`, 4
  `queue_changed`), one session id, `seq` 1–19 contiguous, every line valid
  JSON.
- Latency: median 504 ms, min 8 ms. The three largest (8,428,501 /
  8,437,413 / 8,437,417 ms) are the sticky snapshot replay at app start, about
  2 h 20 m stale — the behaviour described above, now measured.
- No negative latencies and no missing documented extra.
- `duration_ms` confirmed in milliseconds (`205458` for a 3:25 track).
- Both clean track changes produced a `metadata_changed`, arriving ~15 ms after
  the `playback_state_changed` that introduced the track.
- Exported while the session was still running, so the file has no
  `session_end`; the `event_count` check is still outstanding.

### Result — 2026-12-01, second session (background)

`20261201T111212Z-733a.ndjson`, 16 minutes, same device and Spotify build.

- 34 events (30 `playback_state_changed`, 4 `metadata_changed`), `seq` 1–34
  contiguous — and **no `queue_changed`** across five track changes.
- 30 events arrived with 116–120 s of latency, in delivery bursts 1.5–3.5
  minutes apart; the last four dropped to 0.9–2.8 s. The app was cached while
  Spotify played, so the OS batched the broadcasts.
- The listening timeline survived intact: `posted_at_ms` deltas match position
  deltas within 6–114 ms over gaps of 143–220 s (about 0.05 %). Position
  reached 205,897 ms on a 206,160 ms track before the next track began, so this
  is continuous playback, not sampling.
- Every track change arrived as `playback_state_changed` (position ~0) →
  `metadata_changed` (+10–20 ms) → `playback_state_changed` (position ~25 ms).
- The session began mid-track with no `metadata_changed` for its first track;
  that identity existed only in `raw`. This is why v0.2.1 attaches `track` to
  playback state events.
- No end record: still exported while running.

### Result — 2026-12-01, v0.2.1 (closed normally)

`20261201T114208Z-f58b.ndjson`, 25 events, Nothing A015 / Android 16 / Spotify
9.2.2.2593.

- Closed by pressing **Back** (the process stayed cached afterwards, which is
  normal — the check is the record, not `pidof`).
- `session_end` present with `reason: "activity_destroyed"` and
  `event_count: 25`, matching the 25 event lines.
- Every `playback_state_changed` carried a typed `track`, including the first
  one (seq 3), which is the v0.2.1 change. On v0.2.0 this session's opening
  track would have had no typed identity until a `metadata_changed` arrived.
- Sticky replays are per-action and independent: at session start
  `queue_changed` was 57.6 s stale while `metadata_changed` was 69.7 s stale.
- Foreground delivery was 2–17 ms for live events, versus ~500 ms in the two
  earlier sessions (cold-start versus warm delivery).

### Result — 2026-12-01, v0.2.2 (12 min cached)

`20261201T124011Z-995b.ndjson`, same device, app backgrounded with Home while
Spotify kept playing.

- 22 events spanning 11.1 minutes of posted time; `session_end` present with
  `event_count: 22`; the process survived the whole window.
- Delivery was a **uniform deferral of about 117–120 s per broadcast**, not a
  hold-and-flush queue: the events posted around each track change arrived
  together, roughly two minutes after they were posted, with latency barely
  varying (median 117.6 s, max 139.3 s). The 10.3 s minimum is the launch event.
- Delivery moments were 176–282 s apart, which tracks the ~3 minute track
  changes rather than a fixed delivery interval.
- The launch burst also replayed sticky snapshots from the previous session —
  139 s old here, and 25.6 minutes old in the earlier launch.
- Spotify was confirmed `PLAYING` at launch and at close, so the window is real
  listening.

Consequence for a *cached* process: it is always about two minutes behind live.
That is fine for session analytics, which key off `posted_at_ms`, and not fine
for anything that has to react to a skip within seconds. The v0.3.0 foreground
service removes the deferral (see below).

### Result — 2026-12-01, v0.3.0 (foreground service)

- The service runs foreground with `foregroundServiceType=0x40000000`
  (`specialUse`) and posts its low-importance notification; both confirmed with
  `dumpsys`.
- The notification text shows the event count and the time of the last event, so
  a collector that stopped delivering is visible at a glance instead of looking
  healthy forever. It is refreshed at most every 15 seconds.
- With the activity backgrounded, delivery stayed **live**: events arrived about
  500 ms after `timeSent`, not the ~2 minutes measured from a cached process.
  That is the practical difference the service makes.
- Reopening the app reattached to the running session and showed
  "attached to a running session · 3 events already recorded".
- Found on device and fixed: `stopSelf()` does not destroy a service that is
  still bound to the open activity, so the notification's Stop appeared to do
  nothing while the UI was in front. Stop now ends the session, unregisters the
  receiver and removes the notification regardless of bindings. The fix is
  built and installed; the on-device re-check is pending because the device
  locked before the retest.

## Receiver export behavior

The app targets SDK 35. Spotify is a different app, so a context-registered
receiver would receive nothing with `RECEIVER_NOT_EXPORTED`. The service
registers it. Registration uses:

```kotlin
ContextCompat.registerReceiver(
    this,
    receiver,
    filter,
    ContextCompat.RECEIVER_EXPORTED,
)
```

Apps targeting Android 13+ must specify the export behavior when registering for
non-system broadcasts; apps targeting Android 14+ must specify it for
context-registered receivers generally. `ContextCompat` applies the correct
platform call on older releases. There is no manifest-declared receiver.

Because the receiver is exported, any app on the device can spoof these actions.
Treat the log as diagnostic data, not trusted provenance. The same applies to
the exported files.

The manifest declares a `queries` entry for `com.spotify.music` so the session
header can record Spotify's version on Android 11+. If the package is not
visible, the `spotify` block is simply omitted.

## Project layout

```
app/src/main/java/com/afshar/spotifysessionobserver/
  MainActivity.kt               UI: binds to the service, live log, share/clear
  ObserverService.kt            Foreground service: receiver, session, notification
  SpotifyBroadcastReceiver.kt   Intent -> extras map -> parser
  SpotifyEventParser.kt         Pure parsing of documented extras -> typed snapshots
  SpotifyEvent.kt               Parsed event model (display fields + typed view)
  SpotifyEventType.kt           Action -> event type
  SpotifyActions.kt             Broadcast action constants
  SpotifyEventFormatter.kt      Log block formatting
  PlaybackEventContract.kt      Schema id, version, type/reason constants, assumptions
  PlaybackRecords.kt            Contract records, normalizer, JSON serializer
  JsonObjectBuilder.kt          Deterministic JSON writer + string escaping
  PlaybackEventSink.kt          Sink interface, NDJSON file sink, deferred sink, memory sink
  PlaybackSessionRecorder.kt    Session lifecycle: lazy header, numbering, end record
  SessionFiles.kt               Session path, id, header environment metadata
  SessionRetention.kt           Age/size pruning of the sessions directory
app/src/test/java/com/afshar/spotifysessionobserver/
  SpotifyEventParserTest.kt       16 JVM tests for parsing rules
  SpotifyEventFormatterTest.kt     5 JVM tests for duration/unit rendering
  PlaybackRecordNormalizerTest.kt  6 JVM tests for contract mapping
  PlaybackRecordJsonTest.kt        9 JVM tests for the wire format
  NdjsonFileSinkTest.kt            5 JVM tests for line framing and appends
  DeferredFileSinkTest.kt          3 JVM tests for lazy file creation
  PlaybackSessionRecorderTest.kt   7 JVM tests for the session lifecycle
  SessionExportTest.kt             2 JVM tests for the whole export path
  SessionRetentionTest.kt          5 JVM tests for age and size pruning
  SessionFilesTest.kt              2 JVM tests for session ids
```

WorkManager schedules optional backup jobs. The app uses
`androidx.core:core-ktx` for the receiver flag
compatibility helper, window-inset APIs, `FileProvider` and
`PackageInfoCompat`.

## Limitations

- Broadcasts are fire-and-forget: no delivery guarantee and no ordering
  guarantee across senders.
- These are Spotify app implementation details, not a stable public API. Field
  names or availability can change between Spotify releases; missing extras are
  shown as `(missing)` and preserved in `raw` only when present.
- Android 14+ can queue context-registered broadcasts while the app is cached
  and may merge duplicate broadcasts. Returning to the observer can release a
  batch at once with large latencies. This is platform delivery behavior, not an
  app bug, and it is why the contract does not derive skips from gaps.
- Event order is not guaranteed. Live track changes arrived consistently as
  `playback_state_changed` (position ~0) → `metadata_changed` (+10–20 ms) →
  `playback_state_changed`, but that is Spotify behaviour, not a contract.
  Consumers must use `type`, not ordering or field presence, as the change
  signal.
- Identity and metadata can disagree. In one session the same URI
  (`spotify:track:1MJbrvXQMOKjabZyLibZS1`) was reported 21 ms apart as "Midadi"
  by Taham and by Sami Beigi, with different album IDs and a duration 210 ms
  apart. A Web API lookup later confirmed the URI belongs to the Taham-first
  release and the other fields described a second release of the same song, so
  the `id` was stale during a rapid skip. It reproduced on demand: four rapid
  skips produced the same URI as "Ba Ham Bashim" and "Baham Bashim", different
  album IDs, durations 1 ms apart. Another URI kept its ID across a change of
  album context ("Calling My Phone" single → "Destined 2 Win").
- `queue_changed` carries no extras and is not queue-specific. It appeared four
  times in the first session (startup and pause/resume) and **zero** times in a
  16-minute second session with five track changes, so it is neither a
  per-track-change marker nor a queue-edit signal.
- While the app is cached, delivery is deferred by about two minutes and does
  not accumulate: broadcasts posted around a track change arrived together
  117–120 s late, four clusters over a 12-minute session. Foreground delivery
  was 2–17 ms. `received_at_ms` therefore describes delivery, not listening;
  build timelines from `posted_at_ms`.
- `posted_at_ms` is the listening clock, and it is accurate: position deltas
  matched `timeSent` deltas within 6–114 ms over gaps of 143–220 s. Anything
  that reconstructs a session must build its timeline from `posted_at_ms`.
- Position updates are event-driven, not periodic. A 17 s stretch with
  `is_playing: true` produced no event. Listening duration has to be inferred
  between state transitions, not integrated from ticks.
- A foreground service keeps observation alive while the UI is closed; Android
  requires the persistent notification. Some OEM battery managers still kill
  foreground services, and a killed process leaves no `session_end`.
- Force-stopping the app, or installing a new build over it, also leaves the
  previous session without a `session_end` — an upgrade interrupts whatever was
  being observed (seen on v0.2.0 → v0.2.1).
- The in-memory log is not saved across process death; only the NDJSON file is.
- Files are written on the main thread (one small append per broadcast, flushed
  immediately). A slow or full filesystem pauses the UI and then stops the
  session and shows **Couldn’t save** in the Recording card.
- The share intent uses `text/plain` so more share targets accept it; the file
  name still ends in `.ndjson`.
- Delivery latency compares two wall-clock timestamps, so a clock adjustment
  between send and receipt can skew the result.
- Session files contain track titles, artist and album names, and Spotify URIs
  in plain text. They stay on the device unless explicitly shared or pulled, and
  are pruned after 90 days or when the directory exceeds 100 MB.

## Verification

Verified locally on 2026-12-01 with JDK 17, Gradle 8.9, AGP 8.7.3, Kotlin 2.0.21,
`compileSdk` / `targetSdk` 35, `minSdk` 26:

- `./gradlew testDebugUnitTest assembleDebug lintDebug` — `BUILD SUCCESSFUL`
- 60 JVM unit tests, 0 failures, 0 errors (16 parser, 5 formatter, 6 normalizer,
  9 wire format, 5 file sink, 3 deferred sink, 7 session lifecycle, 2 session id,
  5 retention, 2 end-to-end export)
- Debug APK: `app/build/outputs/apk/debug/app-debug.apk`, v0.3.1 (versionCode 8),
  2.3 MB
- `aapt2 dump xmltree` confirms `minSdkVersion=26`, `targetSdkVersion=35`,
  application id `com.afshar.spotifyobserver`,
  `foregroundServiceType=0x40000000` (`specialUse`) on the service, and four
  permissions: `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_SPECIAL_USE`,
  `POST_NOTIFICATIONS` (the only runtime permission) and AndroidX's internal
  `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`. That pre-backup APK had no `INTERNET` permission.
- `lintDebug`: 0 errors, 2 warnings, both deliberate and pre-existing — the
  `core-ktx` version pin for `compileSdk` 35, and the `-v26` adaptive-icon
  qualifier that AAPT requires.

A first device run (reported outside this environment) confirmed all three
broadcast types on v0.1.1 and exposed the `length` unit drift.

The contract and export path are unit-tested here and were validated in four
real sessions on 2026-12-01 (results above), including one closed with Back and
one left cached for 12 minutes. v0.2.1 added track identity on playback events;
v0.2.2 added lazy file creation and the retention cap; v0.2.3 pinned the activity
to `singleTask`; v0.3.0 moved observation into a foreground service; v0.3.1 shows
the event count and last-event time in the notification. Only
`service_stopped` was added to the contract, and adding a reason value is
backward compatible. Still outstanding: a second device or Spotify version, an
on-device check of the retention prune (Android blocks `utime` on `Android/data`,
so an aged file could not be staged; the cap is covered by unit tests only), and
a confirming tap on the fixed Stop action.

## Private capture backup

The default build records locally with backup off. Backup settings signs in with Supabase email/password and enables syncing all closed captures on this device. The Cloud backup card shows whether a backup is waiting for a connection, syncing, retrying, needs attention, or is backed up. **Sync now** queues the same network-constrained job. The percentage counts verified sessions in the current attempt, not bytes transferred. It advances only once the remote checksum matches and a receipt is saved on the device. Retries recalculate which sessions are still pending. Tapping **Stop** on the notification closes the recording and automatically queues backup if enabled. Other session closures and service startup also queue reconciliation. After process death an interrupted NDJSON file is backed up byte-for-byte, including any incomplete final line. With backup enabled the age and size limits apply only to copies confirmed by downloading and hashing the remote bytes. Pending files can push storage above 100 MiB. Turning backup off resumes ordinary retention.

### Manual restore gate

Before enabling live sync, configure a private Storage bucket named `observer-captures` with authenticated INSERT and SELECT policies limited to the signed-in owner's folder. For an existing private bucket, the policy predicates on `storage.objects` are:

```sql
create policy observer_insert on storage.objects for insert to authenticated
with check (bucket_id = 'observer-captures' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy observer_read on storage.objects for select to authenticated
using (bucket_id = 'observer-captures' and (storage.foldername(name))[1] = (select auth.uid())::text);
```

Review existing policies for broader grants. Do not grant update or delete to the app. Use the authenticated user's session and publishable key for the following check:

1. Stop observation and export one closed capture to an otherwise empty source folder. From the repo root run `sha256sum source/*.ndjson` and `npx tsx experiments/session-analytics/src/cli.ts source --health > before.json`. Check the report describes the expected capture.
2. Upload the exact bytes without upsert under `<user-id>/<session-id>-<sha256>.ndjson`. Download through authenticated Storage into an empty restore folder, using the original local filename.
3. Run `sha256sum restore/*.ndjson` and compare the digest. Run `npx tsx experiments/session-analytics/src/cli.ts restore --health > after.json` and `diff -u before.json after.json`. Require both comparisons to match.
4. After this passes, install the Supabase-enabled APK from GitHub Actions (or build locally with Gradle properties `observerProjectRef` and `observerPublishableKey`). Open **Set up backup** in the Cloud backup card (or **More options → Backup settings**) and sign in on the phone. Never supply an administrative key. The password is used only for sign-in. The rotating refresh token is stored in app-private preferences excluded from Android backup.

Backup settings shows the last sync status. Connection errors, throttling and server errors retry up to five attempts per sync. After that, check connectivity and device storage, then choose **Sync now**. For bucket or policy errors, correct the settings before retrying. For expired credentials, use **Sign in again** with the original account. Pending captures stay protected throughout a pause or failed sign-in.

## Listening history

Use **History** on the Observer home screen. Sign in with an
existing Supabase backup account that the project owner has enabled for
History. The **Spotify archive** tab shows reported playback duration and
can filter music or podcasts. Consecutive visible records for the same Spotify
item within five minutes of the newest record in the group share an expandable
card. Individual rows show timestamps to the second. **Hide plays under 5s**
filters what the app shows, without changing your raw data or pagination.
Load more if a page contains only brief plays.

The **Observer sessions** tab uses reconstructed
sessions; select a 5, 15, or 30 minute inactivity window to compare the
available runs. Tap a session for its individual played items. These estimates
are separate from published archive durations.

Track and episode rows can load optional, unmodified thumbnails through
[Spotify's oEmbed API](https://developer.spotify.com/documentation/embeds/reference/oembed)
and open the item on Spotify. The app sends only the public item URL to Spotify,
not its history timestamps or backup credentials. Missing artwork uses a local
placeholder. History is paged; rows and thumbnail cache are kept in memory.

See [the Supabase migration guide](../../supabase/README.md) for private access
and deployment notes. Uploading a new capture still does not trigger a history
reconstruction automatically.

## Listening dashboard

**Listening dashboard** is the home-screen entry for private listening
summaries. It shows 7-, 30-, and 90-day windows in UTC through now, each a
dense ascending series of UTC days. Every day keeps the two source quantities
separate in the underlying data and presents a combined, labeled total for
at-a-glance reading:

- **Reported** time comes from the latest finalized Spotify archive.
- **Estimated** time comes from supported Observer intervals in the latest
  15-minute reconstruction run.

Observer time counts only observations **strictly after** the per-media archive
cutoffs (the music cutoff and the podcast cutoff), so one playback event is
never double-counted against both the finalized export and a later capture.
Every value is attributed to its end UTC date. Gaps — for example while the
observer was dead or the app was cached — are left unfilled, never inferred
listening time. The dashboard is read-only and links out: to **Browse listening
history** for raw archive and reconstructed sessions, and to the archive
**Archive insights** screen for first-vs-familiar and Forgotten Favorites
detail. The hourly pipeline that produces it is documented in
[`supabase/observer-sync.md`](../../supabase/observer-sync.md).

## Archive insights

**Archive insights** is reached from the Listening dashboard and is a separate,
owner-only read surface over the latest finalized Spotify archive. It shows how much
reported listening time went to tracks already seen in that archive versus
first-observed tracks, a yearly new-to-you share, and up to 25 **Forgotten
Favorites** with sustained listening that had not appeared for at least 180
days before the archive cutoff.

- The app calls `observer_insights` and needs an explicit
  `listening_analytics.insights_readers` entry. History access does not imply
  insights, and the APK never contains an administrative key.
- Values come from a private snapshot refreshed when an archive is finalized.
  If no snapshot matches the latest archive, the screen reports that insights
  are not ready yet.
- “Forgotten” means absent from the available archive as of its cutoff, not
  unplayed today. The screen states the cutoff and opens a track in Spotify
  without queuing or saving it.
- Only aggregate overview data and a bounded track shortlist are returned; raw
  play history stays in the History screen.

Provision and troubleshoot access in
[the Supabase guide](../../supabase/README.md). Keep candidate lists private.

The Archive insights screen uses an editorial header and horizontal yearly
bars. Play and sustained-play counts are tucked into expandable sections,
separate from listening-time percentages. Worth revisiting displays the first
six items, with an option to reveal the rest of the shortlist. Cover previews
are fetched asynchronously via Spotify oEmbed with only the public item URL.
Downloaded thumbnails are cached on-device for up to 24 hours within an 8 MiB
limit; if no image is available, a local placeholder remains. The screen
displays the actual archive coverage, not an assumed start date: a legacy
snapshot reads **Archive through <cutoff>**, while a v2 snapshot with a coverage
start reads **Archive from <start> through <cutoff>**. Legacy and v2 also word
the first-vs-familiar definition differently, because only v2 excludes plays
with no recorded listening time and reports them separately as zero-recording
plays.

**Worth revisiting** also offers an optional **Check synced captures** action. It
reads the signed-in owner's synced Observer captures on demand and hides any
favorite observed in a capture after the archive cutoff, so the shortlist
reflects listening the archive has not yet seen. The check is read-only and
never changes the Spotify archive or the backup folder. Its result states how
many captures and distinct tracks were observed and the latest observation;
when only some captures could be checked it notes that the result is partial,
and a failed check offers a retry.

Favorites ranking is metric-specific. A legacy snapshot orders by sustained
days, then sustained listening time. The v2 metric orders by the most recent
sustained play first, so a favorite heard again more recently sorts ahead of an
older one; each card still states its sustained days, sustained play count and,
for v2, its count of plays with listening time.

From Observer home, **Stop recording** closes the current capture and queues its
backup under the usual settings. It does not stop Spotify playback. Observer
stays stopped until **Start recording** starts a new capture.

Archive insights reuses its last successful snapshot for up to an hour while
the app process is alive. **Refresh insights** requests a fresh snapshot; signing
out or changing the backup account clears the previous snapshot. Use **Layout**
to switch between Editorial and Quick read without fetching again.

Both layouts share the same gradient and typography. **Podcast insights** loads
only when opened and uses the same one-hour, account-bound cache. It reports
Spotify listening time, play records, distinct episode URIs, named shows,
annual listening time and the ten shows with the most time. Its cutoff is
specific to the podcast history. Pause and replay records do not imply
completions; recent Observer captures are not included.

### In-app updates

Install a signed Observer APK once, then use **Check for updates** on the home
screen. Observer checks public GitHub Releases on demand (no GitHub account or
Supabase request), downloads a newer APK, and verifies its SHA-256, package,
version and signing certificate against the expected release and installed app.
Stop recording before installing. Android may ask you to allow installs from
Observer on the first update, and still presents its normal confirmation screen.
Install on top of the existing signed app to keep its data. A debug APK signed
with a different key cannot update in place to the release channel.

Main's Android workflow publishes each new Android `versionCode` once as
`observer-android-<versionCode>`, using the existing release keystore and signed
`spotify-observer-release.apk`. This does not replace the Windows "Latest"
release or the usual Actions artifact. Bump `versionCode` and `versionName` in
`app/build.gradle.kts` for each public Observer update. Do not reuse a released
version or rotate the signing key without planning an Android migration.

Podcast Insights keeps the Spotify export separate from **Synced Observer captures**.
The second section reads the signed-in owner's existing private backup folder, so
new synced files appear on refresh without a database import. It scans the newest
120 backup-folder entries (up to 2 MiB per object and 12 MiB of new downloads
per refresh), verifies the SHA-256 in each object name, and shows the latest five
captures with a positive Spotify episode playback observation strictly after the
podcast archive cutoff. Capture variants and repeated events do not inflate the
capture or distinct-episode counts. This is observation evidence, not reconstructed
listening time or episode completion. No changes are made to Supabase or Spotify.

## Podcast picker

Open **Podcast picker** from Home before the drive. The screen leads with one
pick: the episode, a short description, and why it fits. **Tune this drive**
opens optional topic and time controls without changing the existing pick until
you ask for a new one. The time budget describes whether an episode fits this
drive or spans a few; it doesn't disqualify long episodes. New episodes start
at the beginning. Use **More options → Save my place** to record a position in
minutes:seconds. Opening an episode hands off to its publisher; Observer does
not seek or start playback for you. **Try another episode** is not a dislike.

For a reproducible Android render with synthetic content, run
`DriveActivityTest` with `OBSERVER_PICKER_PREVIEW_DIR` set to an existing
writable directory. It renders connect, ready and episode states, including a
320-dp phone layout. The fixture never contacts the Worker or uses real data.

The drive picker uses reviewed public publisher artwork for its curated
episodes, with a show cover or the waveform when needed. It uses the same
bounded device cache and placeholder behavior as the other Observer cards.

**Check for updates** previews the release highlights and package size.
Choose **Download update** to start the transfer. Observer shows byte-based
progress, verifies the APK, then offers **Install downloaded update**. To give
future builds meaningful in-app notes, add a short bullet list under
`## What's new` in `releases/observer-android-<versionCode>.md`. Release CI
publishes that version's notes; it never reuses the preceding release's notes.

### Home screen information architecture

Home is for choosing what to listen to, seeing whether recording is on, and
handling backup when it needs attention. The podcast picker is the first
destination; recording, last heard, History, and Dashboard sit together.
Capture diagnostics are optional, not part of the default summary. Cloud
backup is a lower-priority utility with verified progress and only the
actions that make sense for the current state.

[Android UI-layer guidance](https://developer.android.com/topic/architecture/ui-layer)
informs the separation: recording and WorkManager own the facts, the home
presentation projects them into card content and applicable actions, and
`HomeCard` renders that content. Reuse its layout for status and destination
cards instead of forking markup. [Material's card anatomy](https://github.com/material-components/material-components-android/blob/master/docs/components/Card.md)
informs the shared headline, supporting text, optional media, and action slots.
No new backend fetches are needed to draw the home screen.

Cloud backup shows “Retry scheduled” for an actual backed-off WorkManager job.
“Retry now” replaces that pending work after rechecking its identity and
preserves the network constraint. Workers serialize the scan/upload, and
confirmed files are still skipped by their verification receipts. The app
doesn't promise a countdown Android may not honor.

## Automatic recording (beta)

Open **More → Auto-record Spotify** and opt in to Android's Notification access.
The OS binds the listener in the background. Observer subscribes to the Android
media session owned by `com.spotify.music`, not notification text; it does not
read other apps' playback, record audio, poll Spotify, or post a persistent
recording notification in this mode. Turn it off in **Recording settings** or
revoke Notification access in Android Settings. Manual recording remains
available; it pauses auto-record while running and still has its required
foreground-service notification.

A confirmed Playing state starts a capture. A short pause stays in the same
file; 15 minutes idle closes it for the existing backup flow. Android may defer
the close while the phone sleeps; the next callback still checks the elapsed
deadline before writing. A lost session or listener closes the current capture
without inventing a pause. The records use the existing NDJSON format with
`raw.source = android_media_session`. The app uses positions provided by
Android and only attaches a Spotify item ID if the session exposes an explicit
track/episode URI or link. It does not infer a position from a metadata-only
update or recover events from when the listener was disconnected. Force-stop,
vendor battery restrictions, and differences in Spotify metadata can cause
gaps. Android device acceptance: opt in, close Observer, start Spotify from
the lock screen, pause/seek/change episode, then open Observer and verify the last-heard title and **More → Share session**.
Check backup after the capture closes; synced History only updates after ingestion. Repeat after re-opening Observer and after reboot.

### Live Session Flow

The music picker's Session Flow mode sends a bounded snapshot (up to 64 normalized playback events from the active capture, no raw extras or device metadata) on a new authenticated recommendation request. The worker reconstructs the latest listening session, uses supported completion and early-skip signals and weaker provisional transition evidence, and keeps Spotify play history separate for freshness exclusions. Local context expires after 15 minutes without evidence; absent/stale captures fall back to Spotify. Native MediaSession position-update clock evidence is stored separately from Spotify's broadcast timestamp. No archived data is rewritten or profile retraining triggered.

Foreground track transitions debounce automatic refreshes to at most one request per 30 seconds while recommendations have not been manually edited or queued; otherwise the picker marks the list as changed and waits for explicit Refresh. Returning from Spotify to check the current queue preserves the batch. The read-scoped request is transient; existing write-scoped queue checks and idempotency are unchanged. The server must support the optional localSession field before installing this client.

### Music-first launcher

Music recommendations are the default launcher panel. The Observer tab keeps
recording, diagnostics, backup, Drive, Wrapped, history, dashboard, and updates
available within the same Activity; switching panels preserves the current
picker selection. Opening Music with configured access requests recommendations
once, and only the visible picker subscribes to foreground session changes.
A fixed queue action and keyed native track rows avoid remounting artwork and
selection controls on device rechecks or queue actions. Existing results remain
visible during a refresh, but cannot be queued until the hosted batch is valid.

The music V3 ranker and Spotify library/queue checks remain hosted. Local capture
provides immediate session signals; Android does not have reliable access to
Spotify's private library or Connect queue without the API.

### Experimental App Remote queue test

The signed release may optionally be configured with a public Spotify client ID
using the repository Actions variable `OBSERVER_SPOTIFY_CLIENT_ID` (Gradle
property `observerSpotifyClientId`). Register the exact Android application ID
`com.afshar.spotifyobserver`, the release signing certificate SHA-1 fingerprint,
and the redirect URI `com.afshar.spotifyobserver://app-remote` on the existing
Spotify developer app. Keep existing callbacks and client secrets unchanged.
Builds without the public ID omit the experimental menu entries. The SDK
is fetched from Spotify's pinned official 0.8.0 release with a SHA-256 integrity
check by `bash fetch-app-remote.sh`; no standalone SDK binary is committed.
Only the official built-in consent flow requests App Remote access.

Start Spotify playing on this phone and grant Observer notification-listener
access. In Music → Tune, select **Connect local Spotify** and authorize in
Spotify if prompted. Return to Music and choose **Test local queue: one selected
track**. It rechecks the hosted recommendation batch and device first, then
requires local Android MediaSession playback to agree with the SDK's current
track; only an explicit confirmation appends one selected URI via App Remote.
It reports SDK command latency (not the whole flow). A failed or uncertain
append never automatically falls back or retries; refresh and inspect Spotify
first. No background connection, player transfer, or playback initiation. The
existing hosted queue path remains the default. The experiment requires a real
signed device test before replacing any existing queue code.
