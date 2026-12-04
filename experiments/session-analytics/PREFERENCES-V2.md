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
