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

## December 4 historical holdout (independent formula reproduction)

The private audio archive contained 345,510 valid music rows, 344,152 after
dedupe. July 1, 2026 UTC cutoff; 253,720 training observations; 263 held-out
sessions (129 with comparable pairs), 36,801 pairs. Time zone Asia/Tehran was
an explicit analysis assumption.

| Arm | Pair-weighted agreement | Session mean |
| --- | ---: | ---: |
| Reconstructed V1 | 65.95% | 66.40% |
| Historical V2 + temporal | 68.73% | 70.13% |
| Historical V2 without temporal | 69.79% | 70.84% |

These results are from an independent local reproduction of the scoring
formulas, not an execution of the TypeScript CLI. No claim is made about
similarity, live-session adaptation, or recommendation acceptance: the
evaluation freezes preferences at session start. Do not select weights
using this holdout and then report it as independent validation. No raw
captures, track-level results or account data are committed.

A conservative artist-level shift detector is now included. It compares
the previous eight verdicts with the latest five, requires repeated
earlier acceptance, at least two subsequent rejections of previously
accepted artists, and at least two emerging-artist completions.
Rank adaptation is opt-in via `adaptOnShift`, with provisional weights;
not enabled by the CLI. This is not a mood classifier or proven shift
detector. Synthetic fixtures cover isolated skips and interrupted listening.
