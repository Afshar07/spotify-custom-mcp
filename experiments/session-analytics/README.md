# Session Analytics

Phases 2–3 groundwork for the Adaptive Spotify Listening Engine: turn the
observer's exported NDJSON captures into listening sessions, play segments,
session features, deterministic affinities and a shadow-mode ranking. Local,
deterministic, no network, no database, no LLM.

The 2026-12-01 captures are archived under
`experiments/spotify-session-observer/sessions/_test/`. They are test behaviour
— rapid skips, deliberate pauses, repeated runs — useful as fixtures and as
regression input, **not** as a basis for tuning weights.

Input format: `experiments/spotify-session-observer/README.md` →
"Normalized event contract (v1)". Nothing here invents fields the observer does
not write.

## Rules

**Timeline.** Everything is ordered by `posted_at_ms`, never `received_at_ms`.
A cached observer defers delivery by about two minutes, and sticky replays can
be tens of minutes old, so arrival time is not listening time.

**Sticky replays.** Events whose `posted_at_ms` is more than 5 s before the
capture's `started_at_ms` are dropped. Each broadcast action replays its own
snapshot, so these are old state, not new listening.

**Duplicates.** Identical records (posted time, type, track, playing, position)
are collapsed. Two observer instances, or the same file read twice, must not
double-count a play.

**Listening sessions.** Files are merged; the unit is continuity, not a process.
A session is split when the time between events is not explained by playback
progress and that unexplained time exceeds **15 minutes**. Progress only counts
when the same track is observed on both sides of the gap, from the same source,
with posted clocks and both sides `playing`, and the position advanced within a
bounded relative tolerance of the wall time. A track change resets position, so
a forward jump across different tracks never explains a gap. Event gaps from
batching or a killed process are therefore not breaks by themselves.

**Segments.** One segment per track, keyed on `(uri, name, artist)` from a
single broadcast — Spotify has been observed pairing incoming track metadata
(name, album, duration) with the outgoing `id` during a rapid skip, so neither
part alone is safe identity. A conflicting identity is not a track of its own
when the next identity-bearing broadcast resolves the same metadata under a new
URI: that is a mixed transition, and the segment starts once with the next
broadcast's complete identity. Identity is never assembled from one event's URI
and another event's name. A segment exists only once playback was observed
`playing`; a paused snapshot is not a play.

**Outcomes.** `completed` when **supported listening** covers 90 % of
`duration_ms` — reaching a near-end position by a seek or a single late snapshot
does not count. `skipped` only when the listener really moved on early (the next
track started with less than 30 s heard); zero evidence and a censored session
end are `unknown`, never a verdict. Listening time is the sum of supported
forward position deltas: same source, posted clocks, previous side playing, and
position advanced within a bounded relative tolerance. It is capped by wall time
(`min(deltaPosition, deltaWall)`), and a backward position reset stays in the
same segment adding nothing for the jump; re-listening after it is genuinely
heard time.

**Legacy captures.** Records written before observer v0.2.1 carry identity only
in `raw`; the analyzer falls back to `raw.id` / `raw.track` / `raw.artist` so
those files still work.

### Known attribution limits

- A mixed transition is recognized only when a previous identity exists and the
  next identity-bearing broadcast exactly confirms the moved metadata under a
  different URI. A session that starts on the mixed broadcast has no comparison
  point and is treated as observed identity.
- Metadata formatting variants (for example edition suffixes) can prevent the
  exact convergence check. Such a run remains a separate segment rather than
  being guessed away.
- A resolved mixed run is dropped, including its playback state. At most one
  transition interval of listening is omitted; this is conservative.
- Fully disambiguating every case would need an observer-side explicit
  track-change or broadcast identity marker. Do not add such a field without a
  schema-version change and a migration story for existing captures.
- Do not enable recent-evidence or session features on captures whose
  attribution has not been validated against their real capture shapes.

## Repetition and session features

`src/features.ts` describes each listening session and finds repetition.

Per session: segments, distinct tracks and artists, skip / completion / unknown
rates, and the longest run of consecutive segments by one artist.

Repetition:

- a repeat is the same `(uri, name, artist)` played again — the strongest
  positive signal the observer can capture, especially after a skip
- **within-session repeats** (immediate intent) are counted separately from
  **plays across sessions** (habit)
- `minGapMs` and `skippedPlays` keep the context: going back to a track you
  skipped is the clearest "I actually wanted this" available here

```bash
npx tsx experiments/session-analytics/src/cli.ts <dir> --features
```

On the 2026-12-01 captures: three sessions of 8 / 3 / 9 segments, skip rates
0.5 / 0 / 0.67, one cross-session repeat (`BTBT`, skipped once then played
again), and one two-track artist run (`Tanbe10`).

## Scoring

`src/scoring.ts` turns segments into per-track and per-artist affinities:
weighted averages in [−1, +1], with a 30-day half-life decay.

| Observation | Signal | Weight |
| --- | --- | --- |
| Completed (supported coverage ≥90 %) | +1.0 | 1.0 |
| Skipped (supported early move-on <30 s) | −0.5 | 0.8 |
| Unknown — longer partial, censored session end, or zero evidence | no verdict | 0 |
| Within-session replay | (same) | ×1.5 |

```
score      = Σ (signal × weight × decay) / Σ (weight × decay)
confidence = Σw / (Σw + 1)          // saturates with the amount of evidence
decay      = 0.5 ^ (ageDays / 30)
```

Why `endedBy` exists: "moved on" and "stopped listening" are the same partial
listen, but only the first can be evidence against a track. Only an explicitly
classified `skipped` segment (a real early move-on) is negative, and only
weakly; `unknown` partial listens, censored session ends and zero evidence carry
no verdict. Without the distinction, a skip and a paused tail would score the
same.

Every affinity keeps its evidence list — signal, weight, decay and contribution
per play — so a score can always be explained by the plays behind it. Zero-weight
(no-verdict) segments produce no evidence and do not dilute a score.

```bash
npx tsx experiments/session-analytics/src/cli.ts <dir> --scores
```

On the 2026-12-01 captures every one of the 20 segments was a completion, so all
tracks score +1.0 (confidence 0.5) and all artists +1.0 (confidence 0.33). That
is the model behaving correctly on a sample with no negative evidence, not a
result to trust yet. The cross-session repeat (`BTBT`) does **not** dilute its
score: its first play ended when the session closed, which carries no verdict —
visible in the evidence list.

## Shadow ranking

`src/candidates.ts` loads a candidate pool. Pools are produced outside the
analyzer — the MCP owns Spotify credentials, so nothing here talks to the
network. Format:

```json
{ "generatedAtMs": 0, "source": "…",
  "tracks": [{ "uri": "spotify:track:…", "name": "…", "artists": ["…"], "album": "…", "durationMs": 0 }] }
```

`src/ranking.ts` ranks the pool against the affinities:

```
rank    = 0.6 × artist affinity + 0.4 × track affinity
        + 0.2 (artist already in this session)
        − 0.3 × 0.5 ^ (days since heard / 7)
```

Tracks already played in the current session are excluded. Every candidate
carries its components and a one-line explanation. Nothing is queued and
playback is never touched.

```bash
npx tsx experiments/session-analytics/src/cli.ts <dir> --pool data/pool.json --limit 10
```

Pools are personal data and live in the git-ignored `data/` folder.

First shadow run — the 2026-12-01 sessions against an 89-track pool of liked
songs plus searched artists:

| rank | track | components |
| --- | --- | --- |
| 0.80 | Riley — Juicy J | artist +0.60, in this session +0.20 |
| 0.80 | Riley (FAAAHHH Remix) — Juicy J | same |
| 0.70 | Hall of Fame — The Script | artist +0.60, track +0.40, heard today −0.30 |
| 0.60 | All Apologies — Nirvana | artist +0.60 |
| 0.60 | BTBT — B.I | artist +0.60 — a **different release** of a track already in the session |

The `Hall of Fame` row is the model working as intended: a track you completed
today is still ranked, but the recency penalty keeps it below unheard tracks by
the same artist.

The `BTBT` row is the cross-release problem in the open: the session played one
BTBT release, the pool contains another, so the "already played" check misses it
and the same song comes back. Song-level grouping is Phase 5 work.

## Data health

`--health` answers whether a set of captures is worth tuning against: files,
truncated files (no `session_end`), empty files, events, sticky replays and
duplicates dropped, days covered, the longest gap, and a per-day table.

```bash
npx tsx experiments/session-analytics/src/cli.ts <dir> --health
```

Each day reports events, listening sessions started, listened time, and the
longest gap between events. A six-hour gap on a day you were listening means the
collector died — not that you stopped listening. That is the number to check
before trusting a week of data.

On the archived test captures: 9 files, 3 truncated, 1 empty, 117 events, 20
sticky replays dropped, one day, longest gap 55 minutes.

## Calibration

The 15-minute default came from the 2026-12-01 captures — test sessions, so the
threshold is provisional. Every break between those runs was 10–25 minutes:

| Max silence | Sessions | Segments |
| --- | --- | --- |
| 5 min | 4 | 21 |
| 10 min | 3 | 20 |
| 15 min | 3 | 20 |
| 20 min | 2 | 19 |
| 30 min | 1 | 19 |

At 30 minutes the whole afternoon collapsed into a single two-hour "session",
which is wrong for anything downstream. 10 and 15 minutes agree on this data;
15 leaves room for a mid-session pause without merging two separate bouts. The
threshold is a parameter, not a constant in the data: rerun the table when there
is more history.

## Commands

```bash
# Summary over a directory of captures
npx tsx experiments/session-analytics/src/cli.ts \
  experiments/spotify-session-observer/sessions

# Include every session and segment
npx tsx experiments/session-analytics/src/cli.ts <dir> --segments

# Session features and repetition
npx tsx experiments/session-analytics/src/cli.ts <dir> --features

# Track and artist affinities with their evidence
npx tsx experiments/session-analytics/src/cli.ts <dir> --scores

# Shadow ranking against a candidate pool
npx tsx experiments/session-analytics/src/cli.ts <dir> --pool data/pool.json --limit 10

# Coverage and gaps: is this dataset usable?
npx tsx experiments/session-analytics/src/cli.ts <dir> --health

# Re-sessionize with different thresholds
npx tsx experiments/session-analytics/src/cli.ts <dir> --gap-minutes 10 --skip-seconds 20

# Tests and typecheck
npx vitest run --root experiments/session-analytics
npx tsc -p experiments/session-analytics/tsconfig.json
```

The output includes `sessionization: { maxGapMinutes, skipSeconds, version }` so
a stored summary says how it was produced.

## Result on the 2026-12-01 captures

8 files, 109 events after removing sticky replays and duplicates:

- 3 listening sessions, 20 segments, 24 minutes of listening
- 10 completed, 10 skipped, 0 unknown
- Top tracks match the raw captures (e.g. "Oh Me - Live" at 196 s of a 206 s
  track, "Trackamun Mishe Release Boy" at 223 s)

These numbers predate the conservative outcomes and scoring change: completion
now requires supported listening coverage, a skip requires a real early move-on,
and a censored session end or zero evidence is `unknown` (never a negative).
Re-run `--segments` / `--scores` to see the current classification.

## Limitations

- Listening time is inferred from position deltas; it cannot recover time spent
  playing while the observer was dead.
- The 90 % / 30 s thresholds are heuristics, not ground truth. They are
  configurable and should be revisited against real preference data.
- Listening time is credited only for supported intervals (same source, posted
  clocks, previous side playing, position within a bounded relative tolerance).
  A seek, faster-than-wall playback, a cross-source or cross-track gap, or a
  receipt-clock fallback is not counted, so the estimate is deliberately
  conservative.
- Dedupe is content-based, so two *identical* broadcasts from a single real
  action (if Spotify ever posts the same state twice within one millisecond)
  would collapse. That is deliberate: the alternative is double-counting.
- The analyzer never writes. Captures stay local and git-ignored.

## Offline shadow replay

From the repository root with the project's dependencies installed, run the
synthetic example below. Substitute a capture directory, one fixed local pool
and optionally an extracted Extended Streaming History folder for a local run.
Omit the final argument to compare the baseline with itself.

```bash
fixture=experiments/session-analytics/test/fixtures/replay
npx --no-install tsx experiments/session-analytics/src/replay-cli.ts \
  "$fixture/captures" "$fixture/pool.json" "$fixture/history"
```

The command reads inputs and writes JSON to stdout. Full candidate orders,
target URIs and timestamps in a real report are personal listening data.
Keep real inputs and reports local. ZIP extraction is external.

At each distinct availability time (the latest of capture start, broadcast
post, and receipt), replay includes all records available through that instant.
The ordinary timeline decoder and sessionizer reconstruct that prefix on the
posting clock. The first observable completion of each segment supplies one
forecast. A skip first established by moving on cannot supply a forecast of
the track revealed by that move. Labels come from the full timeline's immediate
next played segment in the same session. A missing music URI, an already
started target, or a session boundary makes the pair ineligible. Late or
missing observations can change which forecasts have verifiable labels.
Rebuilding prefixes prioritizes auditability and can take quadratic time in
the number of playback events.

Both arms rank the same fixed URI-deduplicated pool (first entry wins), at the
same cutoff, using the same Observer decay, session exclusions, and recency.
The pool is retrospective wherever its generation time is missing or later
than the cutoff. No target is added to it. URI matching distinguishes releases. Conflicting target and pool titles for
the same URI are counted separately and omitted as ambiguous labels.

Arm A uses the existing ranker. Arm B blends each track and primary-artist
affinity separately with its corresponding archive mean. An explicit archive
skip contributes −1. An explicitly unskipped play lasting at least 30 seconds
contributes +1. Other rows supply no verdict. This is archive evidence of a
sustained play, distinct from Observer completion. Only named music with a
Spotify track URI and timestamp at or before the cutoff contributes. Duplicate
observations across extracted audio files count once. No archive evidence for
an entity leaves its Observer score intact. Otherwise the archive share is
`0.25 × (1 − Observer confidence)`, using zero confidence for unseen entities;
the rest is the Observer score. These initial weights were fixed before testing.

The report separates completed (accepted), skipped and unknown targets.
Coverage counts use all accepted targets as denominator, before and after
session exclusions. Each checkpoint includes the eligible candidate count.
Top-10 hit rate and mean rank both use **all accepted targets**, including
out-of-pool and excluded misses. Ranks are one-based; a miss takes the fixed
unique pool size plus one. Wins and losses count strictly better and worse
target ranks for B; the first timestamp of each points to its checkpoint.
Empty denominators produce null. Descriptive flags mark fewer than 30 accepted
targets or less than 50% post-exclusion coverage (including no accepted
targets). These provisional reporting thresholds carry no statistical claim.
Historical next-play agreement measures prediction under observed exposure.
The synthetic example checks mechanics only.

## Full Liked Songs shortlist (offline)

Export **all** pages from the read-only `get_liked_tracks` tool (follow
`nextOffset` until absent or null, with no query) into an array in a local JSON file.
Each page needs `offset`, `total`, `retrieved`, `nextOffset`, and `items`
with `uri`, `name`, `artists` and timezone-qualified `addedAt`. An
incomplete or inconsistent cursor chain is rejected. If the library changes
during pagination, take another snapshot before using the results. Rows that
Spotify cannot identify as usable tracks still count toward page completeness
and are reported separately.

Keep the snapshots and output in the git-ignored `data/` directory. For
example, `data/shortlist-config.json`:

```json
{
  "asOf": "2026-12-04T20:00:00Z",
  "limit": 10,
  "preferredArtists": ["Seed artist"],
  "captureDirectory": "experiments/spotify-session-observer/sessions",
  "catalogFile": "data/catalog.json"
}
```

```bash
npx tsx experiments/session-analytics/src/library-shortlist-cli.ts \
  data/liked-pages.json data/shortlist-config.json
```

The artist seeds, capture directory, and catalog file are optional. The
catalog is a prefiltered, time-stamped candidate pool in the format described
above; the CLI never queries Spotify. Unliked and unobserved tracks from that
pool are discovery candidates, not proof the listener has never heard them.
Use actual dated snapshots for historical checks, not a reconstruction that
assumes removed likes or current catalog choices existed in the past.

The shortlist uses the unchanged ranker and reserves space for older saves
and discovery (when available), with priority for context-matching tracks.
Recency is not an eligibility cutoff: `eligibleLikeAges` and
`selectedLikeAges` distinguish saves under 90 days, 90–364 days, and 365+
days. Future likes and already-played tracks in the active session are
excluded. This is a private preview, not a queue action or an acoustic mood
classifier.

## Cross-capture reconstruction preview

This is an isolated read-only evaluator. It does not replace the current analyzer,
change ranking behavior, connect to Supabase, or write import rows.

```sh
node experiments/session-analytics/src/reconstruct-cli.ts /path/to/private/captures
```

With Node 24, this prints aggregate results for 5, 15, and 30 minute inactivity
windows. Use one owner's captures only. No window is selected as the default.
Capture bytes determine the source hashes; input order and repeated copies do
not affect a run. Keep both captures and personal report output out of Git.

- Session grouping uses observed active playback. A short gap can group
  different items into the same logical session without merging plays.
- A cross-capture same-item continuity decision needs a shared URI, posted
  timestamps, active state on both sides, and forward progress matching the
  wall gap (at most two minutes with a five-second tolerance). A missing
  playback state or a missing position is never bridged: the surrounding
  interval stays uncertain and a new play begins.
- An explicit paused-to-playing restart near the same position can emit a
  `resumedFromPlayId` link. A weak same-item match remains uncertain.
- Read three fields independently: **supported listening** estimates wall time
  from aligned playback observations within a capture (including an aligned
  transition to pause); **net episode position change** is signed position
  movement within a capture, including jumps; **uncertain wall time** is the
  time after a playing observation that cannot be attributed reliably.
  Unobserved time between captures is reported separately, never counted as
  listening. None of these estimates measures whether the listener was paying
  attention.
- A visible backward position jump is preserved as an observation. Creditable
  playback before and after the jump counts even where audio repeats. A sparse
  15-second deficit alone is not a rewind label: a pause can give the same
  endpoints. Playback speed is absent from the source contract. A relative
  tolerance (20%, with a 250 ms minimum and a 10 s maximum) supplements the
  existing clock check, so a short seek or faster playback is not silently
  credited. Fallback receipt clocks and conflicts are not positive evidence
  of a skip, finish, or listening duration.
- Strong duplicates share source references; contradictory cross-file playback
  snapshots at the same posted instant are retained as ambiguous and do not
  produce a duration estimate.

For a future database projection, retain `observer_sessions` as captures.
Add `analysis_runs` and `listening_sessions` plus capture memberships. Each
derived play belongs to one logical session and run, while a versioned junction
links it to raw events in any participating capture using the raw
`(capture_id, seq)` key. For derived plays, use the junction for provenance
instead of the existing single-capture foreign-key assumption. Archive plays
still use their original object, member, and row ordinal. Use run-scoped stable
IDs and transactional idempotent writes when wiring a writer; this preview tests
deterministic output, not database idempotence or incremental recomputation.
