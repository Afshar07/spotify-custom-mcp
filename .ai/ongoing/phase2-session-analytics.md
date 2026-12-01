# Phase 2/3 — session analytics and deterministic scoring

Status: sessions, segments, summary, repetition, per-session features, a
deterministic scoring pass and shadow-mode ranking are implemented and running
on the real captures. Read-only: no Worker, no database, no network, no LLM, and
nothing is ever queued.

## Where the work lives

- Analyzer: `experiments/session-analytics/` (TypeScript; run with `tsx` and
  `vitest` from the repo root, no new dependencies).
- Input contract: `experiments/spotify-session-observer/README.md`.
- Captures (local, git-ignored): `experiments/spotify-session-observer/sessions/`
  is now the **live** directory and is empty. The first test captures were moved
  to `sessions/_test/` — they are test behaviour (rapid skips, deliberate pauses)
  and must not be used to tune weights.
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

Tests: 54 (9 capture, 12 sessionize, 6 features, 3 summarize, 10 scoring,
7 ranking, 4 candidates, 3 health); typecheck strict.

## Scoring (Phase 3a)

`src/scoring.ts` turns segments into per-track and per-artist affinities: a
weighted average in [−1, +1] with a 30-day half-life decay. Signs and weights
are a first proposal and are expected to change with real data.

| Observation | Signal | Weight |
| --- | --- | --- |
| Completed (≥90 %) | +1.0 | 1.0 |
| Moved on to another track after ≥30 s | −0.5 | 0.6 |
| Moved on after <30 s | −1.0 | 0.8 |
| Session ended mid-track after ≥30 s | +0.3 | 0.5 |
| Session ended after <30 s | no verdict | 0 |
| Within-session replay | same | ×1.5 |

- `score = Σ(signal × weight × decay) / Σ(weight × decay)`, so it is an average,
  not a sum: 40 plays cannot drown out a track.
- `confidence = Σw / (Σw + 1)` grows with evidence; a score of +1 from one play
  and from fifty plays are not equally trustworthy.
- `endedBy` was added to `PlaySegment` because a partial listen that was skipped
  and one that ended with the session are the same outcome but opposite
  evidence.
- Every affinity keeps its evidence list, so any score can be explained by the
  plays behind it.

On the 2026-12-01 captures all 20 segments were completions, so every track is
+1.0 (confidence 0.5) and every artist +1.0 (confidence 0.33). That is the model
behaving correctly on a sample with no negative evidence, not a result to trust
yet. The cross-session `BTBT` repeat does not dilute its score because its first
play ended when the session closed (no verdict).

## Shadow ranking (Phase 3b)

- **Candidates arrive as a JSON pool**, produced outside the analyzer. The MCP
  owns Spotify credentials and tests never touch the network, so the analyzer
  only reads a file. Pools live in the git-ignored `data/` folder.
- **Ranking:** `0.6 × artist affinity + 0.4 × track affinity + 0.2 (artist in
  this session) − 0.3 × 0.5^(days since heard / 7)`.
- Tracks already played in the current session are excluded; every candidate
  carries its components and an explanation.
- **Nothing is queued.** Shadow mode only.

First run (89-track pool, three captured sessions):

| rank | track | components |
| --- | --- | --- |
| 0.80 | Riley — Juicy J | artist +0.60, in this session +0.20 |
| 0.70 | Hall of Fame — The Script | artist +0.60, track +0.40, heard today −0.30 |
| 0.60 | All Apologies — Nirvana | artist +0.60 |
| 0.60 | BTBT — B.I | artist +0.60, **different release** of a track in the session |

`Hall of Fame` shows the recency penalty doing its job. `BTBT` shows the
cross-release hole: the session played one release, the pool holds another, so
the exclusion misses it.

## Data collection (observer 0.3.0)

- Observation now lives in a foreground service with a low-importance
  notification and a Stop action. Closing the UI no longer ends a session.
- Device check: with the activity backgrounded, events arrived ~500 ms after
  `timeSent` instead of the ~2 minutes measured from a cached process. The
  foreground service removes the batching deferral.
- Found on device: `stopSelf()` does not destroy a service that is still bound to
  the open activity, so Stop appeared to do nothing. Fixed by ending the session,
  unregistering the receiver and removing the notification explicitly.
- The live `sessions/` directory is empty and the test captures are archived.
- The notification now shows the event count and the last-event time, so a
  stalled collector is visible without opening the app.
- `--health` reports coverage: files, truncated files, empty files, dropped
  sticky/duplicate records, days covered, longest gap, and a per-day table.
- **Next real step is usage, not code:** run the observer during normal listening
  for one to two weeks, then run `--health` and the analyzer. Do not tune
  scoring, ranking or the session-gap threshold against the archived test
  captures.

## Open questions

- Thresholds are heuristics, not ground truth. Revisit once there are weeks of
  real listening, not four test captures.
- Session boundary: 10 and 15 minutes agree here; a longer history will
  separate them.
- **Resolved (2026-12-01):** the identity race is real, not a catalog relink.
  Once search was reachable, the Web API showed the captured URI
  `spotify:track:1MJbrvXQMOKjabZyLibZS1` belongs to the Taham-first release
  (album `6qFcDMxq0816JM6JNgcmfO`), while the conflicting broadcast paired that
  URI with the metadata of a *different* release of the same song
  (`spotify:track:3aVi4sxiOhXZaW2XPmmMrx`, Sami Beigi-first, album
  `5Zh1Mj3heB9WLPGGIrgpY5`). Two distinct tracks, one stale `id`.
- Two releases of the same song (different URI, different artist order) are
  distinct tracks to the engine. Song-level grouping needs similarity work and
  is not planned before Phase 5.
- Repetition counts have no time window: "played again" ignores how long ago.
  Scoring applies a 30-day decay to the evidence, but the repetition counters do
  not.
- Listening time cannot recover playback while the observer was dead; gaps are
  under-counted rather than guessed.
- Tests use synthetic fixtures only. Real captures stay local.
- Scoring signs, weights and half-lives are a first proposal, chosen without
  negative evidence. They must be tuned once the captures contain skips and
  replays.
- `confidence = Σw/(Σw+1)` is an arbitrary saturating curve; it needs a reason to
  stay, not just a reason to exist.
- Scoring has no context term yet: time of day, artist runs and session arc are
  all ignored, so a late-night skip and a morning skip weigh the same.
- Session-aware adaptation (short-term preference model, shift detection,
  dynamic weighting) is planned but not started; see `.ai/future-work.md`.
- Cross-release duplicates are demonstrated (BTBT above). Song-level grouping
  needs similarity work; not before Phase 5.
- Spotify search is reachable again (it returned 403 earlier), so pools can be
  generated from liked songs and artist searches. Pool generation is still
  manual — MCP calls, then a JSON file — and needs a repeatable script that
  never commits listening data.
- Ranking weights (0.6/0.4, 0.2 session bonus, 0.3/7-day recency) are guesses,
  even less tested than the scoring weights: the first shadow output has not
  been compared with what the listener actually played next.
- No evaluation loop yet. "Was the top candidate a good call?" needs real
  sessions and a way to record acceptance, not just play history.

## Resume

1. Run `npx tsx experiments/session-analytics/src/cli.ts <dir>` against new
   captures before changing any rule; keep the calibration table honest.
2. Add Phase 2 features as pure functions over `ListeningSession[]`, with
   synthetic fixture tests.
3. When this slice is accepted, move durable rules into the analyzer README and
   update or delete this document.
