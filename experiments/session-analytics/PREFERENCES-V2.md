# Historical preference challenger (experimental)

V1 remains unchanged. This read-only experiment parses the extracted Spotify audio archive, separates reason-based evidence from ambiguous events, builds 365-day decayed track and artist affinities, four local-time buckets, and support-shrunk co-listening graphs. Graph edges require nearby positive exposures within reconstructed sessions; they represent personal co-listening, not acoustic similarity or causal taste. Historical session starts are approximated from stream end minus listened duration. Shuffle controls exposure; completed tracks are positive proxies and skips noisy negatives. No IP, account or device identifiers are retained.

V2 combines confidence-shrunk recent observer affinity, historical affinity, a last-eight-segment session signal, temporal preference, co-listening similarity and recency penalty. Weights and time horizons are hypotheses. The experiment does not fetch or queue tracks. Supply an external pool covering the entire Liked Songs library (including old saves) and optional discovery catalog. Existing library-shortlist tools are unchanged.

Run from repo root (extract archive privately, download closed NDJSON backups using the authenticated owner account, and keep both outside Git):

```sh
npx tsx experiments/session-analytics/src/preference-cli.ts historical /private/archive Asia/Tehran 2026-07-01T00:00:00Z
npx tsx experiments/session-analytics/src/preference-cli.ts observer /private/archive Asia/Tehran /private/captures
npx tsx experiments/session-analytics/src/preference-cli.ts rank /private/archive Asia/Tehran /private/captures /private/pool.json
npx vitest run --root experiments/session-analytics
npx tsc -p experiments/session-analytics/tsconfig.json
```

Choose the time zone explicitly; historical travel/device offsets are not inferred. Historical evaluation trains before cutoff and evaluates subsequently exposed tracks (not a retrospective catalog search); its V1 comparator uses reconstructed archive segments, whereas V2 uses archive preferences. Observer evaluation freezes both arms before each session; V2 also receives archive records available before that session. Reports show session mean and pair-weighted agreement and pair counts, not acceptance or next-song prediction. Reserve an untouched cutoff/session set before tuning. Ranking outputs personal track details: keep them private.

The rank command is hypothetical continuation of the last reconstructed session, not a claim that it is active. No live shift detection, prospective acceptance measurement, automatic full-library retrieval, or queue integration has been validated. Supabase Storage remains unchanged and is only an optional source of locally downloaded captures.

## Historical validation

Personal evaluation results are kept in private Supabase Storage. V1 remains the control; history-only V2 is the next prospective challenger. No claims of acceptance are established by offline exposure comparisons.

A conservative artist-level shift detector is now included. It compares
the previous eight verdicts with the latest five, requires repeated
earlier acceptance, at least two subsequent rejections of previously
accepted artists, and at least two emerging-artist completions.
Rank adaptation is opt-in via `adaptOnShift`, with provisional weights;
not enabled by the CLI. This is not a mood classifier or proven shift
detector. Synthetic fixtures cover isolated skips and interrupted listening.

## Corrected evidence heuristics

Both rankers only reward supported evidence. The session artist bonus applies
to completed segments, never skipped or unknown ones, and segments later than
the reference time are ignored. The V2 strength and shift windows filter out
unknown (sustained-forward) and zero-duration segments. Archive rows with no
listening time neither bridge reconstructed history sessions nor enter the
catalog. A `trackdone` shorter than 30 s is neutral, a sustained forward
(`fwdbtn` at 30 s or more) is neutral, and a brief forward is only weakly
negative. Within a session each track contributes evidence once, so a looped
track does not dominate the profile.

## Private Supabase-backed execution

The cloud runner reuses the observer's existing Supabase Auth account and
owner-folder policies, not the Android device's stored refresh token.
It requires Python 3.10+ and the existing repository Node dependencies.
It reads only private objects, verifies the historical ZIP SHA-256 against
the supplied receipt, extracts only audio JSON into a temporary directory,
paginates the owner capture folder, and invokes the existing TypeScript
CLI. Temporary files are cleaned up after execution. No new hosted service,
database schema, storage policies, privileged keys or playback writes.

From the repo root, set `SUPABASE_PROJECT_REF` and
`SUPABASE_PUBLISHABLE_KEY` locally (or enter them when prompted). Sign in
with the same account used by the observer; alternatively supply a
short-lived user JWT via `SUPABASE_ACCESS_TOKEN`. Never commit credentials.
A legacy service-role or secret key is not accepted. The owner ID is
validated by Auth and is not configurable.

```sh
python3 experiments/session-analytics/scripts/supabase_preferences.py observer \
  --timezone Asia/Tehran --sha256 "$ARCHIVE_SHA256"

python3 experiments/session-analytics/scripts/supabase_preferences.py historical \
  --timezone Asia/Tehran --sha256 "$ARCHIVE_SHA256" --cutoff 2026-07-01T00:00:00Z
```

Set `ARCHIVE_SHA256` to the verified digest from your private upload receipt.
The default archive basename is `my_spotify_data.zip`; override using
`--archive-name`. For `rank`, pass `--pool` pointing to a private pool
collected using the existing MCP's paginated `get_liked_tracks` and search
tools. This does not automatically invoke MCP or extract Android credentials.
Rank output contains personal tracks; do not commit it. The evaluation
commands output aggregate statistics. The runner is not a continuous
background sync service and has not been validated against live storage.

## Compact preference profile

The history-only challenger needs only weighted track and artist evidence.
The shared portable module `src/recommendation/compact-profile.ts` validates
versioned snapshots, creates a lookup index, and reproduces the unshifted
historical component exactly. It does not import Node APIs. Unseen candidates
score zero, not negative; full-library candidate eligibility is unchanged.
The profile cutoff freezes evidence, including decay, until rebuilt.
No time-of-day, recent affinity, graphs, session adaptation or queue writes.

Publish using the same authenticated owner account, after choosing an explicit
cutoff and setting the verified archive digest locally:

```sh
python3 experiments/session-analytics/scripts/supabase_preferences.py publish-profile \
  --timezone UTC --sha256 "$ARCHIVE_SHA256" --cutoff "$PROFILE_CUTOFF"
```

This downloads and verifies the archive, builds a compact snapshot in a private
temporary directory, uploads a content-addressed JSON object to the existing
`streaming-history` owner folder without overwrite, and verifies the downloaded
bytes against the generated digest. Re-running identical input is idempotent.
Retain the returned profile name privately for the next MCP integration milestone.
No additional bucket, secret, runtime dependency or database schema is needed.
The publishing path requires an authenticated runtime and is not run in public CI.

## Observer-increment recommendation lab

The new lab compares the existing history-only V2 score (control) to the
same score plus recent Observer affinity (challenger). No LLM, playback
writes, new database schema, hosted tool changes, or automatic rollout.
Both arms use identical candidate eligibility; only the recent component
changes. Recent affinity is confidence-shrunk, using the existing 30-day
decay and replay weights. We deliberately omit session, time-of-day, graphs,
and recency penalties until individual effects are measured.

For an owner-only aggregate backtest, review and run
[observer-recommendation-lab.sql](../../supabase/observer-recommendation-lab.sql)
in the SQL editor. It selects one finalized archive and one 15-minute
cross-capture reconstruction. Set the snapshot ID and cutoff to reproduce a
run. The whole last seven days are held out by default (sessions crossing
the cutoff are excluded). The SQL uses conservative labels from linked
observations, not the nullable play_outcome field: completion requires
supported time and net movement, and early move-on requires a known
duration and a nearby different track. Uncertain/censored exposures and
contradictory within-session verdicts are not labelled. The aggregate SQL
mirrors the history/recent formulas without the local scorer's rounding;
its canonical reconstruction and labels are separate from the raw-capture
prototype. Pair agreement and top-five skip/rediscovery counts refer only
to actual labelled exposures, not live queue recommendations or the full
Liked Songs catalog. Empty denominators are unavailable, not zero accuracy.
No holdout-derived parameter adjustment.

After confirming data-source permissions, use the local trial CLI with an
existing compact history profile, closed owner captures and a full eligible
candidate snapshot. Keep inputs and state private and outside Git. Existing
Worker trials are not modified; this supports the new comparison without
publishing personal data or deploying an integration:

```sh
npx tsx experiments/session-analytics/src/lab-cli.ts start /private/history-profile.json /private/captures /private/full-pool.json /private/lab.json 3
npx tsx experiments/session-analytics/src/lab-cli.ts show /private/lab.json
npx tsx experiments/session-analytics/src/lab-cli.ts vote /private/lab.json PAIR_ID A
npx tsx experiments/session-analytics/src/lab-cli.ts summary /private/lab.json
```

Only `show`/the public start output should be presented to the listener:
the private state contains hidden arm assignment. Record A/B only after the
listener's actual judgment; ties and neither are valid. Votes are
immutable per pair, identical retries safe. Identical top choices are
skipped as agreement rather than fabricated comparisons. The same saved
trial can be resumed. Aggregate outcomes are not statistically conclusive
with a handful of pairs.

Before live integration, review Spotify's applicable data-use conditions
(especially its analytics/profiling restrictions). A personal, offline
experiment does not establish that Spotify developer data is licensed for
this purpose. Do not activate the challenger or publish new derived
profiles via the Worker as part of this milestone.
