# Phase 1 — playback event contract and local export

Status: Phase 1 observation is complete. Contract v1 is implemented,
unit-tested, build-verified and validated in four real device sessions
(interactive, continuous, cached-for-12-minutes, and one killed by an install).
v0.2.2 adds lazy file creation and a retention cap; no contract change.

Next: Phase 2 session analytics. The rules below are decided; the code that
consumes them does not exist yet.

## Where the work lives

- Observer: `experiments/spotify-session-observer/` (Android, Kotlin).
- Contract reference (authoritative for field names and rules):
  `experiments/spotify-session-observer/README.md` → "Normalized event contract
  (v1)" and "Keys observed beyond the documentation".
- Not touched: `src/`, `worker/`, installer, plugin. No upload path exists yet.
- Session captures are real listening data and are git-ignored
  (`/*.ndjson`, `experiments/spotify-session-observer/sessions/`).

## Verified in this environment (build)

`./gradlew testDebugUnitTest assembleDebug lintDebug` → BUILD SUCCESSFUL:
60 JVM tests, 0 failures; debug APK 0.2.2 (versionCode 5); lint 0 errors and the
two known warnings (pinned `core-ktx`, `-v26` icon qualifier); merged manifest
has no `INTERNET` permission and no runtime permission.

## Real sessions — 2026-12-01

Nothing A015 (Android 16, SDK 36), Spotify 9.2.2.2593, `Asia/Tehran`.

| Capture | App | Length | Events | Close |
| --- | --- | --- | --- | --- |
| `...110311Z-dfc2` | 0.2.0 | ~2 min | 19 | `user_clear`, count matches |
| `...111212Z-733a` | 0.2.0 | ~16 min | 34 | none — killed by the v0.2.1 install |
| `...114208Z-f58b` | 0.2.1 | ~40 min | 25 | `activity_destroyed`, count matches |
| `...124011Z-995b` | 0.2.2 | ~12 min | 22 | `activity_destroyed`, count matches; cached throughout |

All captures: valid NDJSON, contiguous `seq`, one session id, `schema_version`
1, no negative latency, `duration_ms` in milliseconds.

### Findings

1. **App visibility is not required; being alive is.** Foreground delivery was
   2–17 ms. Backgrounded (activity stopped, process cached), delivery was
   deferred by a uniform **~117–120 s per broadcast** — not accumulated into a
   queue, since latency barely varied within a burst. Back unregisters and
   closes; process death leaves no footer.
2. **A backgrounded observer is always ~2 minutes behind.** Fine for session
   analytics keyed on `posted_at_ms`; not fine for reacting to a skip within
   seconds.
3. **Sticky replays can come from a previous session.** Launch replays the last
   snapshot per action, independently: 139 s old in one launch, 25.6 minutes in
   another. They must be filtered by `posted_at`, not accepted as current state.
4. **`posted_at_ms` is the listening clock.** Position deltas matched `timeSent`
   deltas within 6–114 ms over gaps of 143–220 s (about 0.05 %), and position
   reached 205,897 ms of a 206,160 ms track.
5. **Close paths are reliable when they run.** Back writes `activity_destroyed`
   with a correct `event_count`; Clear writes `user_clear`. Installing over the
   app or force-stopping leaves no record and loses nothing else.
6. **Identity at session start (why v0.2.1 exists).** Sessions start mid-track;
   v0.2.1 attaches `track` to any broadcast carrying track fields, verified on
   device. `type` remains the change signal.
7. **`queue_changed` is neither per-track-change nor a queue-edit signal.** Four
   occurrences in one session, zero in a 16-minute session with five track
   changes. No payload ever.
8. **Undocumented extras are value-equivalent aliases** (`duration`=`length`,
   `playstate`=`playing`, `position`=`playbackPosition`) plus `albumId`.
   Preserved in `raw`; not typed.
9. **URI and metadata can disagree during a rapid transition.** Two independent
   occurrences, both on fast skips through similarly named tracks: one URI was
   reported 21 ms apart with two different artists, and in a deliberate
   rapid-skip capture the same URI carried "Ba Ham Bashim" (album
   `5e13Nx0k…`, 233508 ms) and then "Baham Bashim" (album `0sccIAvr…`,
   233509 ms). The signature is the incoming track's name/artist/album/duration
   attached to the outgoing `id`. Attribution must key on the fingerprint, not
   the URI alone.

## Decisions

- Observational event types only; no skip/completion inference in the observer.
- Millisecond units in key names; the duration unit is a recorded per-session
  assumption.
- `raw` keeps every extra as received and is the audit trail, but it is not
  load-bearing for track identity (v0.2.1 fixed that).
- Alias keys are not typed and no fallbacks are used: both spellings agree, and
  a fallback would guess at semantics. Revisit if a documented key disappears.
- `queue_changed` stays a bare marker; it cannot support a queue model.
- Session files stay local. No upload, no Worker change, no new permission.
- The sessions directory is bounded: a file is created only when the first event
  arrives, and at startup sessions older than 90 days are deleted, then the
  oldest until the directory is under 100 MB. Retention is by age and size, not
  export state. Measured cost is ~740 B/event, ~95 KB per listening hour, so
  ~10 MB/month at 3 h/day — file count and privacy matter more than disk space.
  The prune is unit-tested only; Android blocks `utime` on `Android/data`, so an
  aged file could not be staged for an on-device check.

## Phase 2 direction (decided, not implemented)

- **Unit of analysis is a listening session, not a file.** Merge across files;
  split on **>30 minutes of actual silence**, computed from the reconstructed
  timeline (`posted_at_ms` + position + `is_playing`), not from event absence —
  batching creates 2-minute gaps that are not breaks. Record the parameter in
  output, e.g. `sessionization: { max_gap_minutes: 30, version: 1 }`.
- **Segments, not events.** Each segment: `(uri, name, artist)`, start, end,
  listened duration, end position, and `completed | skipped | unknown`.
  Thresholds: <30 s listened = skip, ≥90 % = complete, else unknown. Configurable
  and reported with the results.
- **Identity by fingerprint.** Key on `(uri, name, artist)`; flag intra-session
  disagreements instead of silently trusting either side.
- **Timeline from `posted_at_ms`.** Drop sticky replays whose `posted_at` is far
  before the session start.
- **Placement:** `experiments/session-analytics/` (TypeScript), next to the
  observer. Not `src/`, which is the assistant-facing MCP surface.
- Truncated sessions (no `session_end`) are valid-but-incomplete, not errors.

## Remaining open questions

- Second device or Spotify version: only one device and one Spotify build have
  been observed.
- Do the alias keys ever disagree, or disappear in another Spotify version?
- Can the rapid-transition identity race be reproduced deliberately (rapid
  skips) and quantified? Operator testimony explains the observed case but the
  mechanism is not proven.
- Machine-readable JSON Schema for consumers, or README + serializer plus
  exact-string tests as the source of truth?
- Retention, privacy and deletion policy for accumulated real sessions —
  including whether unexported captures should be protected from the cap.
- Whether a foreground service is worth the battery cost once anything needs
  sub-minute reactions (Phase 4).

## Resume instructions

1. Start Phase 2 with the rules in "Phase 2 direction" above; write them into a
   `phase2-session-analytics.md` task document before any scoring code.
2. Use the captures in `experiments/spotify-session-observer/sessions/` as the
   first fixtures — five substantive ones (`dfc2`, `733a`, `f58b`, `995b`,
   `1cf4`), two small ones (`8b62`, `570b`), and one empty-session artifact
   (`46e5`). They are local and git-ignored.
3. When Phase 1 is formally closed, move durable facts into
   `project-overview.md` / `vision.md`, delete this document and its row in
   `ongoing/README.md`.
