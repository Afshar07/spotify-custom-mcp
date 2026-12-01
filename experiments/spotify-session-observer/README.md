# Spotify Session Observer

A minimal native Android app (Kotlin) for one feasibility question. This is an
independent experiment, not affiliated with or endorsed by Spotify.

> Can Spotify playback be observed through Android broadcasts alone, without
> polling the Spotify Web API — reliably enough to feed a listening engine?

The app registers a `BroadcastReceiver` dynamically, listens to the three media
broadcasts documented by Spotify for Android, parses every documented intent
extra, shows an in-memory event log with receipt timestamps and delivery
latency, and appends every event to a normalized NDJSON session file.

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
- Chronological (arrival-order) event log with event time, receipt time, and latency.
- Clear and copy-log actions.
- Plain JVM unit tests for parsing, normalization, serialization and file framing.

Explicitly out of scope:

- Spotify Web API requests, OAuth, tokens, or account data.
- Any backend, upload, or network service.
- Recommendation logic, session analytics, or production observability.
- A foreground service or guaranteed background delivery.
- Derived events such as "skip" or "completed": see
  [Why events are observational](#why-events-are-observational-not-interpreted).

The app has no `INTERNET` permission, so it cannot make network requests. The
merged manifest contains only AndroidX's internal signature-level
`DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`, added by `androidx.core` for
receiver compatibility.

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
| `track` | object | Present only for `metadata_changed` |
| `playback` | object | Present only for `playback_state_changed` |
| `raw` | object | Every extra as a string, keys sorted |

`track`:

| Key | Type | Notes |
| --- | --- | --- |
| `uri` | string | Spotify URI from `id` |
| `name` | string | From `track` |
| `artist` | string | |
| `album` | string | |
| `duration_ms` | int | Raw `length` value; unit recorded in the header `assumptions` |

`playback`:

| Key | Type | Notes |
| --- | --- | --- |
| `is_playing` | bool | `false` and `0` are preserved, never treated as missing |
| `position_ms` | int | Raw `playbackPosition` |

### `session_end`

| Key | Type | Notes |
| --- | --- | --- |
| `ended_at` | string | ISO-8601 with offset |
| `ended_at_ms` | int | |
| `event_count` | int | Number of `playback_event` lines written |
| `reason` | string | `user_clear` or `activity_destroyed` |

The end record is absent when the process was killed before the session closed.
A missing end record means "the app did not get to finish", not "the session was
empty"; `event_count` is recoverable by counting lines.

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
was captured.

### Compatibility

- Adding an optional key, or a new `type` value, is backward compatible.
- Renaming, removing, or changing the unit of an existing key requires a
  `schema_version` bump.
- Only one version exists today; there is no migration code.

### Example

```json
{"kind":"session_header","schema":"spotify.playback-event","schema_version":1,"session_id":"20261201T101500Z-4f2a","started_at":"2026-12-01T10:15:00.500+01:00","started_at_ms":1764573300500,"zone_id":"Europe/Berlin","app":{"version_name":"0.2.0","version_code":3},"device":{"manufacturer":"Google","model":"Pixel 7","android_release":"14","sdk_int":34},"spotify":{"version_name":"8.9.1","version_code":123456789},"assumptions":{"track_duration_unit":"ms","playback_position_unit":"ms"}}
{"kind":"playback_event","schema":"spotify.playback-event","schema_version":1,"session_id":"20261201T101500Z-4f2a","seq":1,"type":"metadata_changed","received_at":"2026-12-01T10:15:04.503+01:00","received_at_ms":1764573304503,"posted_at_ms":1764573304000,"delivery_latency_ms":503,"track":{"uri":"spotify:track:4uLU6hMCjMI75M1A2tKUQC","name":"Something In The Way","artist":"Nirvana","album":"Nevermind","duration_ms":232146},"raw":{"album":"Nevermind","artist":"Nirvana","id":"spotify:track:4uLU6hMCjMI75M1A2tKUQC","length":"232146","timeSent":"1764573304000","track":"Something In The Way"}}
{"kind":"playback_event","schema":"spotify.playback-event","schema_version":1,"session_id":"20261201T101500Z-4f2a","seq":2,"type":"playback_state_changed","received_at":"2026-12-01T10:15:04.505+01:00","received_at_ms":1764573304505,"posted_at_ms":1764573304001,"delivery_latency_ms":504,"playback":{"is_playing":true,"position_ms":0},"raw":{"playing":"true","playbackPosition":"0","timeSent":"1764573304001"}}
```

## Where sessions are stored and how to export them

File: `getExternalFilesDir(null)/sessions/<session_id>.ndjson`, falling back to
`filesDir/sessions/` when external storage is unavailable. App-private external
storage needs no permission on any supported release.

Three ways to get a file off the device:

1. **Share** — the *Share file* button opens the share sheet with the current
   session file through a `FileProvider`. No storage permission, no network
   permission. The session keeps recording while the sheet is open; the file is
   already flushed up to that moment.
2. **adb** —
   ```bash
   adb pull /sdcard/Android/data/com.afshar.spotifysessionobserver/files/sessions/
   ```
3. **Device Explorer** in Android Studio, same path.

Each *Clear* tap closes the current file with a `session_end` record and starts a
new one; previous files are kept. Files are never deleted by the app, so a real
session export is just the set of `.ndjson` files in that directory.

Validate a pulled file line by line:

```bash
node -e "require('fs').readFileSync(process.argv[1],'utf8').trim().split('\n').forEach((l,i)=>{const r=JSON.parse(l); if(r.seq!==undefined&&r.seq!==i)throw new Error('seq mismatch at line '+i+': '+r.seq)}); console.log('ok')" session.ndjson
```

## Build and run

```bash
./gradlew testDebugUnitTest
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Or open the project in Android Studio and run the `app` configuration.

## Device validation procedure

Requirements: Android 8.0 (API 26) or newer, Spotify for Android signed in, and
**Device Broadcast Status** enabled in Spotify's settings (Spotify documents that
it may be off by default for some accounts).

1. Launch **Spotify Session Observer**. The status line must show `Listening ·
   0 events · <session_id>`.
2. Switch to Spotify and, in one sitting, play a track, pause, resume, seek,
   skip forward, skip back, and change tracks in a queue.
3. Wait one minute, then return to the observer. On Android 14+ some broadcasts
   may arrive only now, with large latencies; that is platform delivery behavior.
4. Tap **Share file** and send the file to yourself, or `adb pull` the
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
6. Close the app (back out, don't force-stop) and confirm the file ends with a
   `session_end` record whose `event_count` matches the number of event lines.

That last check distinguishes a clean session from one cut short by the OS.

## Receiver export behavior

The app targets SDK 35. Spotify is a different app, so a context-registered
receiver would receive nothing with `RECEIVER_NOT_EXPORTED`. Registration uses:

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
  MainActivity.kt               UI, lifecycle, receiver, session start/share
  SpotifyBroadcastReceiver.kt   Intent -> extras map -> parser
  SpotifyEventParser.kt         Pure parsing of documented extras -> typed snapshots
  SpotifyEvent.kt               Parsed event model (display fields + typed view)
  SpotifyEventType.kt           Action -> event type
  SpotifyActions.kt             Broadcast action constants
  SpotifyEventFormatter.kt      Log block formatting
  PlaybackEventContract.kt      Schema id, version, type/reason constants, assumptions
  PlaybackRecords.kt            Contract records, normalizer, JSON serializer
  JsonObjectBuilder.kt          Deterministic JSON writer + string escaping
  PlaybackEventSink.kt          Sink interface, NDJSON file sink, memory sink
  PlaybackSessionRecorder.kt    Session lifecycle: header, numbering, end record
  SessionFiles.kt               Session path, id, header environment metadata
app/src/test/java/com/afshar/spotifysessionobserver/
  SpotifyEventParserTest.kt       14 JVM tests for parsing rules
  SpotifyEventFormatterTest.kt     5 JVM tests for duration/unit rendering
  PlaybackRecordNormalizerTest.kt  5 JVM tests for contract mapping
  PlaybackRecordJsonTest.kt        9 JVM tests for the wire format
  NdjsonFileSinkTest.kt            5 JVM tests for line framing and appends
  PlaybackSessionRecorderTest.kt   5 JVM tests for the session lifecycle
  SessionExportTest.kt             1 JVM test for the whole export path
  SessionFilesTest.kt              2 JVM tests for session ids
```

No ViewModel, DI, database, navigation, or networking libraries. The only
runtime dependency is `androidx.core:core-ktx`, used for the receiver flag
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
- No foreground service: a destroyed activity/process stops observation, and no
  `session_end` record is written.
- The in-memory log is not saved across process death; only the NDJSON file is.
- Files are written on the main thread (one small append per broadcast, flushed
  immediately). A slow or full filesystem pauses the UI and then stops the
  session with `save failed:` in the status line.
- The share intent uses `text/plain` so more share targets accept it; the file
  name still ends in `.ndjson`.
- Delivery latency compares two wall-clock timestamps, so a clock adjustment
  between send and receipt can skew the result.
- Session files contain track titles, artist and album names, and Spotify URIs
  in plain text. They stay on the device unless explicitly shared or pulled.

## Verification

Verified locally on 2026-12-01 with JDK 17, Gradle 8.9, AGP 8.7.3, Kotlin 2.0.21,
`compileSdk` / `targetSdk` 35, `minSdk` 26:

- `./gradlew testDebugUnitTest assembleDebug lintDebug` — `BUILD SUCCESSFUL`
- 46 JVM unit tests, 0 failures, 0 errors (14 parser, 5 formatter, 5 normalizer,
  9 wire format, 5 file sink, 5 session lifecycle, 2 session id, 1 end-to-end
  export)
- Debug APK: `app/build/outputs/apk/debug/app-debug.apk`, v0.2.0 (versionCode 3),
  2.3 MB
- `aapt2 dump xmltree` confirms `minSdkVersion=26`, `targetSdkVersion=35`,
  application id `com.afshar.spotifysessionobserver`, and a single merged
  permission: AndroidX's internal `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`.
  There is no `INTERNET` permission and no runtime permission.
- `lintDebug`: 0 errors, 2 warnings, both deliberate and pre-existing — the
  `core-ktx` version pin for `compileSdk` 35, and the `-v26` adaptive-icon
  qualifier that AAPT requires.

A first device run (reported outside this environment) confirmed all three
broadcast types on v0.1.1 and exposed the `length` unit drift.

The v0.2.0 contract and export path are unit-tested here, but they are not yet
validated on a device. No device is attached to this environment, so installing
the APK and capturing a real session remain manual steps; use the device
validation procedure above and record the results in the ongoing task document
under `.ai/ongoing/`.
