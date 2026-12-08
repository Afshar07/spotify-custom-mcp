# Phase 2/3 — session analytics and deterministic scoring

Status: the local analyzer implements sessions, segments, repetition, features,
deterministic scoring and shadow ranking. The analyzer itself is offline and
never queues playback. Separate owner-run Supabase SQL now supports archive
analytics; neither surface changes Spotify or the ranker.

## Current archive analytics and next step

- The [Supabase guide](../../supabase/README.md) is the source of truth for the
  four read-only SQL analyses: coverage and familiarity, skip-and-return,
  within-track comparison, and Forgotten Favorites. They use the latest
  finalized archive without pooling overlapping exports. Live queries were
  verified. The Observer now exposes the two product-facing slices through the
  owner-only Listening insights screen and `observer_insights` RPC; the
  remaining analyses stay analyst-run SQL.
- **Keep ranking unchanged.** Matching quick forwards and track endings within
  the same track and UTC quarter narrowed the return-rate gap. The sustained
  return comparison is not causal: a later ending can qualify a matched group
  and also count as its return. Do not treat a single skip as a hard exclusion.
- **Next:** validate the shipped **Listening insights** screen on a device.
  The owner-only `observer_insights` RPC serves a private snapshot refreshed by
  `finish_archive`; Android reads `overview` and `forgotten_favorites` only.
  Confirm the owner succeeds, a non-owner is denied by the database, and a
  signed-out call is rejected. Treat archive dormancy as “not seen in available
  history since the cutoff”, not “unplayed today”. No automatic playback or
  playlist writes.
- **After acceptance:** use the shortlist as a listening experience and ask
  whether the listener would like to hear each pick again. Keep candidate
  details and feedback private. That prospective feedback, not another offline
  comparison, is what the preference experiment still needs.
- **Observer analytics remains separate.** Reconcile backed-up objects with
  imported sources and identify test captures before drawing session behavior
  conclusions. Compare a single reconstruction run and inactivity threshold
  at a time; don't sum across runs or combine with archive durations.

## Where the work lives

- Analyzer: `experiments/session-analytics/` (TypeScript; run with `tsx` and
  `vitest` from the repo root, no new dependencies).
- Input contract: `experiments/spotify-session-observer/README.md`.
- Captures (local, git-ignored): `experiments/spotify-session-observer/sessions/`
  is now the **live** directory and is empty. The first test captures were moved
  to `sessions/_test/` — they are test behaviour (rapid skips, deliberate pauses)
  and must not be used to tune weights.
- The local analyzer is separate from `src/`, `worker/`, the installer, and
  the plugin.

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

## Recommendation evaluation (2026-12-04)

**Goal:** personalize music discovery, not reconstruct a shuffled queue.
Shuffle determines what the listener was exposed to; completing a track is a
positive proxy, an early skip is a noisy negative, and unplayed candidates
have no label. Next-track replay remains useful for finding gaps in candidate
coverage, not for deciding what the listener likes.

### Inputs and scope

- Offline shadow replay is on main ([PR #13](https://github.com/Afshar07/spotify-custom-mcp/pull/13)).
  Its CLI and format are described in the [experiment README](../../experiments/session-analytics/README.md).
  The dynamic pools and taste-weight variants below were offline probes, not
  features in the merged ranker.
- Used 11 owner-scoped Observer backups from Dec 1–4 (Supabase Storage,
  read-only) and an existing Extended Streaming History export ending Sep 12.
  Archive rows can seed older taste; they cannot fill the Sep–Dec gap.
- Keep raw captures, export rows, personal candidate pools, and per-track
  reports out of Git. The repository records aggregate results only. Nothing
  was queued, deployed, or written to Supabase.

### Candidate coverage and next-track replay

Same 16 completed next-track targets across 50 eligible checkpoints. Coverage
counts tracks that remained rankable after session exclusions. A and B share
the same candidates; B adds the archive boost.

| Candidate pool | Eligible targets | Top-10 hits A / B |
| --- | ---: | ---: |
| 100- and 250-track time-aware Observer/archive pools | 0 / 16 each | 0 / 0 |
| Full historical archive (9,284 tracks) | 13 / 16 | 0 / 0 |
| Five playlists with verified pre-window add dates (212 tracks) | 5 / 16 | 0 / 0 |
| Most recent 250 Liked Songs, filtered by add time per checkpoint | 2 / 16 | 1 / 0 |
| Dated playlists + dated likes + earlier Observer completions (250 cap and 350 cap) | 5 / 16 each | 0 / 0 |

The full archive boost improved seven target ranks and worsened six; overall
mean rank got worse. On the combined pool, 10% and 25% archive caps, heavier
track weighting (45% artist / 55% track), and a larger current-session artist
bonus (0.35 vs 0.20) were checked. The larger bonus narrowly led on mean
reciprocal rank in older sessions but tied baseline on the two newer sessions
(0 top-10 hits out of 10 each). No evidence to change default weights.

### Taste test: completed vs. skipped

Prior Observer observations were frozen before the two newest sessions.
Compared the score of each completed exposure with each skipped exposure in
the same session (ties count half; same-track pairs ignored). This measures
separation among tracks actually heard, not the predicted appeal of novel
tracks. The baseline uses frozen past affinity and recency, not a live
session bonus. The genre probe used coarse primary-artist categories and a
smoothed completion signal; uncertain genre labels were left blank.

| Probe | Pairwise agreement |
| --- | ---: |
| Frozen baseline | 51.8% |
| Baseline + extra artist completion signal | 52.1% |
| Baseline + coarse genre signal | 60.7% |
| Baseline + both | 60.8% |

There were 27 completions and 99 skips. Genre improved the longer session
(51.9% to 61.0%) but hurt the shorter one (42.9% to 33.3%). Genre was tagged
for 65 of 126 exposures, with enough prior support for 58. These are two
sessions, not independent pairwise samples, and the longer session drives the
aggregate. Mood was not evaluated: only three exposures matched a reliable,
dated playlist-theme label, which describes a playlist rather than the
listener's current mood.

A present-day Spotify search for five artists seeded by older-session
completions returned 30 exact-artist tracks. It added 17 tracks beyond the
dated pool used for this probe, including two completed in the newer sessions.
All 17 already appeared in the older export: this test recovered familiar
catalog material, not proven novel discovery. Do not treat today's search
results as a historical candidate snapshot.

### Listener-feedback pilot

Used a listener-chosen brief spanning driving rap, heavy groove, and melodic
guitar. The first round had eight picks drawn from across the full Liked
Songs snapshot and a two-track comparison. Later rounds isolated one side
of that same brief at a time. Pair order was randomized and the selection
group was not announced; track titles and artists were visible. No tracks
were queued. These are explicit judgments, not inferred play events.

| Round | Comparison | Fits now | Would replay |
| --- | --- | --- | --- |
| Melodic guitar, library | Older save vs. newer save by the same seed artist | Both | Both |
| Heavy groove, discovery | Track outside Likes by a seed artist vs. one by an adjacent artist | Adjacent artist | Adjacent artist |
| Melodic guitar, discovery | Track outside Likes by a seed artist vs. one by an adjacent artist | Seed artist | Undecided |

One of the eight regular picks, a rap-rock mashup, was explicitly rejected.
Record that as feedback on one pick, not a blanket rule about mashups.
“Outside Likes” does not establish that the track is new to the listener.
Keep an undecided replay answer separate from a no, and do not infer a vote
for tracks the listener did not rate.

**Takeaway:** An older save can fit as well as a newer one. The two
discovery rounds disagree on artist familiarity, and the sample is too
small and too tied to one brief to justify new weights or fixed quotas.
Keep the [full-library shortlist](https://github.com/Afshar07/spotify-custom-mcp/pull/15)
as an offline experiment. Repeat with a different listening brief before
making any default change. Commit only aggregate findings; keep per-track
feedback and personal snapshots private.

### Decision and next experiment

- **Full Liked Songs is a requirement**, not just the recent slices used in
  these probes. Retrieve all pages and keep old saves eligible. A bounded
  per-session shortlist can draw from across the library, including older
  saves. Do not fetch or score the whole library on each playback event.
  Verify paging and report candidate coverage by save-age cohort so the
  shortlist cannot quietly become recent-only. For retrospective replay,
  filter future likes at each checkpoint. See [product vision](../vision.md).

- Keep current defaults and the archive boost off by default. Keep candidate
  retrieval and ranking metrics separate.
- Compare a bounded mix of familiar tracks and unrated catalog picks. Prefer
  a modest genre fallback when artist/track evidence is sparse; avoid hard
  genre filters and overreacting to single skips.
- Test mood with a listener-chosen vibe; do not infer mood from artist names
  alone. Snapshot candidates and what was surfaced prospectively. Judge with
  explicit feedback, saves, intentional replays, and completions/skips as
  secondary evidence. Reserve untouched sessions for validation before
  proposing a lasting weight or algorithm change.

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
  been shown to improve recommendation quality. See the December 4 evaluation.
- Offline shadow replay exists. Prospective measurement of whether surfaced
  recommendations are accepted is still missing.

## Resume local Observer analysis

1. Run `npx tsx experiments/session-analytics/src/cli.ts <dir>` against new
   captures before changing any rule; keep the calibration table honest.
2. Add Phase 2 features as pure functions over `ListeningSession[]`, with
   synthetic fixture tests.
3. When this slice is accepted, move durable rules into the analyzer README and
   update or delete this document.

## Historical preference challenger (experimental branch)

See [PREFERENCES-V2.md](../../experiments/session-analytics/PREFERENCES-V2.md).
A separate V2 challenger adds reason-based archive signals, time-decayed
affinity, coarse time buckets, co-listening graphs and short-session evidence.
V1 stays unchanged. Historical and observer exposure-separation evaluation
commands exist; do not treat them as prospective acceptance tests. No weights
are promoted until held-out results support them. Raw history and observer
captures must remain private. No playback mutations or hosted changes.

### V2 historical validation

Private evaluation reports belong in Supabase, not source control. History-only V2 is the next experimental challenger; V1 remains unchanged. See Phase 3 ongoing context.

### Supabase-backed inputs

A read-only owner-authenticated runner now downloads the historical archive
and closed observer captures from private Supabase Storage, checks the
archive hash against the owner's receipt, extracts only audio JSON into
temporary storage, and invokes the existing TypeScript CLI. See
PREFERENCES-V2.md. It uses the same Auth account and owner-folder rules;
no Android credentials are copied and no hosted or Spotify mutations occur.
Live authenticated execution remains to be verified. No personal storage
paths or archive digests belong in Git.
