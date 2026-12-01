# Phase 2 — local session analytics

Status: sessions, segments, summary, repetition and per-session features are
implemented, tested and running on the real 2026-12-01 captures. Read-only: no
Worker, no database, no network, no LLM.

## Where the work lives

- Analyzer: `experiments/session-analytics/` (TypeScript; run with `tsx` and
  `vitest` from the repo root, no new dependencies).
- Input contract: `experiments/spotify-session-observer/README.md`.
- Captures (local, git-ignored): `experiments/spotify-session-observer/sessions/`
  — `dfc2`, `8b62`, `733a`, `f58b`, `570b`, `995b`, `1cf4`, plus one empty-session
  artifact (`46e5`).
- Not touched: `src/`, `worker/`, installer, plugin.

## Decided

- **Timeline from `posted_at_ms`.** `received_at_ms` is delivery; a cached
  observer is ~2 minutes behind, and sticky replays can be tens of minutes old.
- **Sticky replays dropped** when posted more than 5 s before the capture's
  `started_at_ms`. Each action replays its own snapshot, independently.
- **Content-based dedupe** on (posted time, type, track, playing, position), so
  two observer instances cannot double-count a play.
- **Listening session = continuity, not a file.** Captures are merged; a split
  happens when elapsed time is not explained by playback progress and exceeds
  **15 minutes**. Calibrated on the captures: 30 min merged the afternoon into
  one two-hour session; 10 and 15 min agree on three sessions.
- **Segments keyed on `(uri, name, artist)`.** The URI alone is unsafe: a rapid
  skip produced the same URI with two different tracks' metadata.
- **A play requires observed `playing`.** A paused snapshot replayed at launch
  is not a play and must not be classified as "completed" because the pause
  happened near the end of the track.
- **Outcomes:** `completed` at ≥90 % of `duration_ms`, `skipped` under 30 s
  listened, `unknown` otherwise. Listening time is the sum of position deltas,
  capped by wall time and only while playing.
- **Thresholds are parameters**, defaulted in code and echoed in the CLI output
  (`sessionization: { maxGapMinutes, skipSeconds, version }`), so a stored
  summary says how it was produced.
- **Legacy captures** (observer < 0.2.1) read identity from `raw`, which the
  contract has always preserved.
- **Repetition** is the same `(uri, name, artist)` played again. Within-session
  repeats are counted separately from cross-session plays, and each repeat keeps
  `minGapMs` and `skippedPlays`: going back to a track that was skipped is the
  strongest positive signal available here.
- **Per-session features**: segments, distinct tracks and artists, skip /
  completion / unknown rates, and the longest run by one artist.
- **Placement:** experiment folder, not `src/`. The MCP server is a different
  product surface.

## Result on the 2026-12-01 captures

8 files → 109 events after dropping sticky replays and duplicates →
**3 listening sessions, 20 segments, 24 minutes listened, 10 completed / 10
skipped / 0 unknown**. Top tracks match the raw data (e.g. "Oh Me - Live" at
196 s of a 206 s track).

Per session: 8 / 3 / 9 segments, skip rates 0.5 / 0 / 0.67, one two-track artist
run (`Tanbe10`). One cross-session repeat: `BTBT (feat. DeVita)` was skipped in
one session and played again in a later one — exactly the "went back for it"
signal the engine should weigh positively.

Tests: 30 (9 capture, 12 sessionize, 6 features, 3 summarize); typecheck strict.

## Open questions

- Thresholds are heuristics, not ground truth. Revisit once there are weeks of
  real listening, not four test captures.
- Session boundary: 10 and 15 minutes agree here; a longer history will
  separate them.
- The identity race is handled by splitting on the fingerprint, but the same
  song under two URIs (single vs album, remaster) is still two tracks. No
  track-similarity or URI-unification logic yet — so a repeat across releases is
  currently invisible.
- Repetition has no time window yet: "played again" ignores how long ago. The
  engine will need a decay (an EMA or a window) before it can weigh recency.
- Listening time cannot recover playback while the observer was dead; gaps are
  under-counted rather than guessed.
- Tests use synthetic fixtures only. Real captures stay local.
- Next in Phase 2: repeated-track/artist detection, per-session preference
  features, then Phase 3 scoring (EMA, weighted signals) — all deterministic.

## Resume

1. Run `npx tsx experiments/session-analytics/src/cli.ts <dir>` against new
   captures before changing any rule; keep the calibration table honest.
2. Add Phase 2 features as pure functions over `ListeningSession[]`, with
   synthetic fixture tests.
3. When this slice is accepted, move durable rules into the analyzer README and
   update or delete this document.
