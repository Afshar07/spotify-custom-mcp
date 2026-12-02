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

**Timeline.** Order by `posted_at_ms`, using `received_at_ms` only when Spotify
didn't send a timestamp. A cached observer can defer delivery by about two
minutes, so arrival time is a fallback, not the listening clock.

**Sticky replays.** Events whose `posted_at_ms` is more than 5 s before the
capture's `started_at_ms` are dropped. Each broadcast action replays its own
snapshot, so these are old state, not new listening.

**Duplicates.** Identical timing, event type, identity and playback snapshots
are collapsed. Artist, album and raw `albumId` are part of identity here so a
same-millisecond conflict survives deduplication.

**Listening sessions.** Files are merged; the unit is continuity, not a process.
A session splits when more than **15 minutes** between playback observations
cannot be explained by progress. Session breaks and listening credit use the
same position anchor. A metadata update without corroborated position progress
doesn't reset it.

**Segments.** Attribution starts with `(uri, name, artist)`: Spotify can pair
incoming metadata with a stale track ID. A label variant (such as `&` vs.
`and`) needs the same album ID, nearly identical duration, and continuous
position to stay in the same segment. An album ID can settle after track start
without a split when the track labels, album name, duration, and position agree.
A same-URI metadata update on its own doesn't split an active play. Confirmed
state conflicts stay split; only sides without at least one second of
corroborated progress under their own identity are marked `identityAmbiguous`.
A new play of the same track is inferred when a confirmed near-end position
wraps to the beginning with consistent timing, not for an ordinary rewind.

**Playback credit.** Positive position deltas count only if the previous state
was playing and the delta agrees with elapsed time (within 250 ms or 2%,
whichever is larger, capped at 10 s by default). A pause can close the active
interval even without track fields, but only when its position corroborates the
interval. Otherwise a trackless state change clears attribution until a tagged
state record re-establishes it. A paused snapshot alone isn't a play.

**Outcomes.** `completed` requires both a final position at or beyond 90% of
`duration_ms` and that much **distinct** position coverage. Rewinding and playing
the same section adds listening time, not coverage. `skipped` is a reporting
label for under 30 seconds credited, not proof of a skip or dislike. Other
partials are `unknown`.

**Legacy captures.** Records written before observer v0.2.1 carry identity only
in `raw`; the analyzer falls back to `raw.id` / `raw.track` / `raw.artist` so
those files still work.

## Repetition and session features

`src/features.ts` describes each listening session and finds repetition.

Per session: segments, distinct tracks and artists, skip / completion / unknown
rates, and the longest run of consecutive segments by one artist.

Repetition:

- a repeat is the same `(uri, name, artist)` observed again; the reporting count
  includes brief segments, while scoring boosts only repeats of scored plays
- **within-session repeats** (immediate intent) are counted separately from
  **plays across sessions** (habit)
- `minGapMs` and `skippedPlays` provide context without inferring intent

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
| Completed (≥90 %) | +1.0 | 1.0 |
| Moved on to another track before completion | no verdict | 0 |
| Session ended mid-track after ≥30 s | +0.3 | 0.5 |
| Session ended after <30 s | no verdict | 0 |
| Unresolved track identity, even with a completion | no verdict | 0 |
| Within-session replay of a previously scored play | (same) | ×1.5 |

```
score      = Σ (signal × weight × decay) / Σ (weight × decay)
confidence = Σw / (Σw + 1)          // saturates with the amount of evidence
decay      = 0.5 ^ (ageDays / 30)
```

`endedBy` distinguishes a transition from the end of observation. A partial
transition can be browsing, a queue change, or a skip; none earns negative
weight. A longer partial at session end remains weak positive evidence.
These are listening signals, not ratings.

Every affinity keeps its evidence list — signal, weight, decay and contribution
per play. Artist evidence shows the same scaled weight and contribution used in
the aggregate.

```bash
npx tsx experiments/session-analytics/src/cli.ts <dir> --scores
```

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

Track affinity, its recency penalty, and the already-played check require the
same URI and title plus an exact matching candidate artist. If multiple scored
identities match, affinity and recency are withheld. Unresolved segments don't
exclude candidates or grant the session artist bonus. Every candidate carries
its components and an explanation. Nothing is queued and playback is never
touched.

```bash
npx tsx experiments/session-analytics/src/cli.ts <dir> --pool data/pool.json --limit 10
```

Pools are personal data and live in the git-ignored `data/` folder.
Scoring and ranking share the reported `asOfMs`: it defaults to the latest
listening-session observation (or `0` with no sessions). Use `--as-of-ms` to set
an explicit reference for experiments. It changes the decay clock, not which
records are included. `--limit` must be a positive integer.

Historical shadow run (before sessionization v2) — the 2026-12-01 sessions
against an 89-track pool of liked songs plus searched artists:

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
longest gap between events. A large gap during known listening indicates a
coverage problem worth investigating; the gap alone doesn't specify its cause.
The loader checks the header, event timestamps and sequence, session IDs, and
footer event count. Invalid files are skipped with line-located `problems`;
valid captures without a footer can still be analyzed.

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

## Sessionization v3 verification

The archived 2026-12-01 test captures still reconstruct three sessions with
20 segments and about 28 minutes of credited listening (8 completed, 10 short,
2 other partials). A later conflicting snapshot no longer erases a corroborated
completion from the archive. The 2026-12-02 capture retains all four near-full
plays, with about 15m 17s credited including 2m 45s before the final pause.
Neither run assigns negative affinity. Keep the captures and their detailed
output out of source control.

No observer update or export schema change was needed: the pause position,
Spotify timestamp, and `raw.albumId` were already present. The analyzer cannot
recover intent or resolve conflicting recording identities from those fields
alone.

## Limitations

- Listening time is inferred from position deltas; it cannot recover unobserved
  playback. An intentional near-end seek to zero that looks like a natural wrap
  may still be classified as a repeat.
- The 90 % / 30 s thresholds are heuristics, not ground truth. They are
  configurable and should be revisited against real preference data.
- Dedupe is content-based, so two *identical* broadcasts from a single real
  action (if Spotify ever posts the same state twice within one millisecond)
  would collapse. That is deliberate: the alternative is double-counting.
- The analyzer never writes. Captures stay local and git-ignored.
