# Phase 1 — playback event contract and local export

Status: Phase 1 observation is validated. Contract v1 is implemented,
unit-tested, build-verified and confirmed in three real device sessions,
including a normally closed one. v0.2.1 adds track identity on playback state
events (additive; no version bump). Next phase work is Phase 2 analytics.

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
49 JVM tests, 0 failures; debug APK 0.2.1 (versionCode 4); lint 0 errors and the
two known warnings (pinned `core-ktx`, `-v26` icon qualifier); merged manifest
has no `INTERNET` permission and no runtime permission.

## Real sessions — 2026-12-01

Nothing A015 (Android 16, SDK 36), Spotify 9.2.2.2593, `Asia/Tehran`.

| Capture | App | Length | Events | Close |
| --- | --- | --- | --- | --- |
| `...110311Z-dfc2` | 0.2.0 | ~2 min | 19 | `user_clear`, count matches |
| `...111212Z-733a` | 0.2.0 | ~16 min | 34 | none — killed by the v0.2.1 install |
| `...114208Z-f58b` | 0.2.1 | ~40 min | 25 | `activity_destroyed`, count matches |

All three: valid NDJSON, contiguous `seq`, one session id, `schema_version` 1,
no negative latency, `duration_ms` in milliseconds.

### Findings

1. **Close paths work.** A Back press writes `activity_destroyed` with
   `event_count` equal to the event lines; Clear writes `user_clear` with the
   same guarantee. A missing record therefore means "still open or killed",
   never "empty".
2. **Killing the process loses the footer.** The v0.2.0 16-minute session has no
   record because installing v0.2.1 force-stopped the app. Nothing else was
   lost. An upgrade therefore interrupts observation.
3. **Identity at session start (why v0.2.1 exists).** Sessions start mid-track
   and the second capture had no `metadata_changed` for its first track.
   v0.2.1 attaches `track` to any broadcast that carries track fields; on
   device, every `playback_state_changed` in the 0.2.1 session carried one,
   including the first. `type` remains the change signal.
4. **Background delivery is batched, not lost.** While cached, 30 of 34 events
   arrived 116–120 s late in bursts 1.5–3.5 minutes apart; foreground delivery
   was 2–17 ms in the 0.2.1 session and ~500 ms in the earlier ones.
5. **`posted_at_ms` is the listening clock.** Position deltas matched
   `timeSent` deltas within 6–114 ms over gaps of 143–220 s (about 0.05 %), and
   position reached 205,897 ms of a 206,160 ms track. Timelines must be built
   from `posted_at_ms`; `received_at_ms` is delivery only.
6. **Sticky replays are per-action and independent.** At one session start
   `queue_changed` was 57.6 s stale while `metadata_changed` was 69.7 s stale.
   Do not treat the replay set as one coherent snapshot.
7. **Ordering at live track changes was consistent** — `playback_state_changed`
   (position ~0) → `metadata_changed` (+10–20 ms) → `playback_state_changed`
   (~25 ms) — but that is Spotify behaviour, not a contract.
8. **`queue_changed` is neither per-track-change nor a queue-edit signal.** Four
   occurrences in one session (startup, pause/resume), zero in a 16-minute
   session with five track changes. No payload ever.
9. **Undocumented extras are value-equivalent aliases** (`duration`=`length`,
   `playstate`=`playing`, `position`=`playbackPosition`) plus `albumId`.
   Preserved in `raw`; not typed.
10. **Identity and metadata can disagree.** One URI was reported 21 ms apart
    with two artists, album IDs and durations. Unresolved.

## Decisions

- Observational event types only; no skip/completion inference. A gap can be an
  OS batch, not intent — measured, not hypothesised.
- Millisecond units in key names; the duration unit is a recorded per-session
  assumption.
- `raw` keeps every extra as received and is the audit trail, but it is not
  load-bearing for track identity (v0.2.1 fixed that).
- Alias keys are not typed and no fallbacks are used: both spellings currently
  agree, and a fallback would guess at semantics. Revisit if a documented key
  ever goes missing.
- `queue_changed` stays a bare marker; it cannot support a queue model.
- Session files stay local. No upload, no Worker change, no new permission.

## Remaining open questions

- What triggers background batching, and is 120 s a floor or a ceiling? A 10+
  minute cached run is still needed.
- Does the process survive long background periods, or does observation simply
  stop at process death with no recovery marker? (Expected: no footer; that is
  now documented rather than a surprise.)
- Which "Midadi" metadata variant is real: a stale `id` in one broadcast, or a
  Spotify catalog relink? Needs a controlled replay plus a Web API lookup.
- Do the alias keys ever disagree or disappear in another Spotify version?
- Session boundary: the file follows the app process, not a listening session.
  Phase 2 needs an explicit definition before aggregating.
- Machine-readable JSON Schema for consumers, or README + serializer plus
  exact-string tests as the source of truth?
- Retention, privacy and deletion policy for accumulated real sessions.
- Whether a foreground service is worth the battery cost. The ~2-minute batches
  probably settle it for any live-adaptation goal, but that is a Phase 4
  decision.

## Resume instructions

1. Immediately before Phase 2 work, re-read "Findings" above.
2. Optional Phase 1 tail: one 10+ minute cached session to measure the batching
   cadence; and the controlled replay for the metadata-conflict anomaly.
3. When Phase 1 is formally closed, move durable facts into
   `project-overview.md` / `vision.md`, delete this document and its row in
   `ongoing/README.md`.
