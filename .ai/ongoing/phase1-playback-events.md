# Phase 1 — playback event contract and local export

Status: in progress. Contract v1 and the NDJSON export path are implemented,
unit-tested and build-verified (observer v0.2.0). The real-session device run is
pending, so Phase 1 is not yet accepted.

## Verified in this environment

`./gradlew testDebugUnitTest assembleDebug lintDebug` → BUILD SUCCESSFUL:
46 JVM tests, 0 failures; debug APK 0.2.0 (versionCode 3); lint 0 errors and the
two known warnings (pinned `core-ktx`, `-v26` icon qualifier); merged manifest
has no `INTERNET` permission and no runtime permission. No device was attached
(`adb devices` empty), so nothing on-device is verified yet.

## Where the work lives

- Observer: `experiments/spotify-session-observer/` (Android, Kotlin).
- Contract reference (authoritative for field names and rules):
  `experiments/spotify-session-observer/README.md` → "Normalized event contract
  (v1)".
- Not touched: `src/`, `worker/`, installer, plugin. No upload path exists yet.

## Decided

- Export format is NDJSON: one complete JSON object per line, UTF-8, LF, no
  array wrapper. One file per observation session.
- Schema id `spotify.playback-event`, `schema_version` 1. Adding an optional key
  or a new `type` value is compatible; renaming/removing/changing units needs a
  bump.
- Exactly three record kinds: `session_header` (always first), `playback_event`
  (one per received broadcast), `session_end` (written on Clear or activity
  destroy). A missing `session_end` means the process was killed.
- Event `type` mirrors the broadcast (`metadata_changed`,
  `playback_state_changed`, `queue_changed`, `unknown_broadcast`). The observer
  deliberately does not emit `skip`, `completed` or `replay`: a gap can be a
  coalesced/dropped broadcast, so absence is not user intent. Classification
  belongs to Phase 2.
- Absent values are omitted, never `null`; `track`/`playback` objects are
  omitted when empty. Units are in key names (`duration_ms`, `position_ms`,
  `delivery_latency_ms`).
- `length` is documented by Spotify as seconds but observed as milliseconds. The
  raw value is kept, and the assumption is recorded per session in the header
  `assumptions` object instead of being silently converted.
- Every record keeps `raw`: all extras as received, keys sorted. Undocumented
  Spotify keys therefore survive and drift between Spotify versions stays
  visible.
- The header records app version, device model/Android release, Spotify package
  version, timezone and start instant, so a session can be interpreted later.
- Transport is a local sink only: `NdjsonFileSink` appends to app-private
  external storage and flushes every record; export is a `FileProvider` share
  sheet or `adb pull`. No storage or network permission is added, and the app
  still has no `INTERNET` permission.
- A failing sink stops the session and surfaces `save failed:` in the UI instead
  of crashing on a broadcast or silently dropping data.
- Session numbering (`seq`) starts at 1 and matches the event line ordinal;
  `event_count` in `session_end` must equal the number of event lines.
- JSON is hand-written (small deterministic writer) rather than pulling in a
  serialization library; tests assert the exact wire format.

## Known device and platform limitations

- No foreground service: a destroyed activity/process ends observation, and no
  `session_end` record is written.
- Android 14+ queues and may merge context-registered broadcasts while the app
  is cached; returning to the app releases a batch with inflated latency and
  gaps in what was received.
- The receiver is exported, so any app on the device can spoof these actions;
  the log and exported files are diagnostic data, not trusted provenance.
- Broadcast extras are Spotify app implementation details, not a public API.
- App-private external storage is invisible to most file managers on Android
  11+; share or `adb pull` are the practical export paths.
- Writes happen on the main thread: one small append per broadcast, no queueing.
- Session files contain track titles, artists, albums and URIs in plain text.
  They stay local unless explicitly shared or pulled.
- The agent environment used for this change had no device attached, no JDK and
  no Android SDK at the start; the toolchain was installed under `D:\Tools`
  locally, and the device run is a manual step.

## Open questions

- Does every track change emit `metadata_changed`, and does
  `playback_state_changed` reliably follow it for the same track? Ordering and
  pairing are unverified on real sessions.
- Does `queue_changed` ever carry extras, and can it distinguish a queue edit
  from an autoplay transition? As documented it has no payload.
- Is `playbackPosition` complete and monotonic enough to compute listened
  duration without gaps, or is position sampling too coarse when the app is
  cached?
- Session boundary: the file currently follows the app process, not a listening
  session. Phase 2 needs an explicit definition before aggregating.
- Should Phase 2 consumers get a machine-readable JSON Schema, or is the README
  plus the Kotlin serializer and exact-string tests enough?
- Retention, privacy and deletion policy for accumulated real sessions.
- Whether a foreground service is worth the battery cost before Phase 2, given
  that background gaps distort exactly the timing signals the engine wants.

## Resume instructions

1. Build and install observer v0.2.0, then run the device validation procedure
   in `experiments/spotify-session-observer/README.md`.
2. Pull the `sessions/` directory, verify framing, `seq` continuity and the
   `session_end` count, and answer the ordering/queue questions above.
3. Record the findings here. When the device run is accepted, move durable
   facts into `project-overview.md` / `vision.md` and delete this task document
   and its row in `ongoing/README.md`.
