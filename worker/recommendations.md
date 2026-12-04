# Hosted blinded recommendations

Reuses the existing owner-only Worker and HostedPlaylistMutation Durable
Object; no new namespace, database, bucket or Spotify write permission.
Both tools require the library-read OAuth grant and operator enablement.
They write only private experiment objects, never Spotify.

## Prepare a V1 control

With the existing authenticated owner account, run from the repo root:

```sh
python3 experiments/session-analytics/scripts/supabase_preferences.py publish-baseline
```

This downloads closed Observer captures, runs unchanged V1 scoring, retains
the newest evidence per affinity, uploads a content-addressed baseline-v1
JSON and verifies readback. The baseline uses no live session bonus (frozen
protocol); recency is evaluated at trial start. The existing Observer
attribution limitations remain. Refresh the snapshot between experiments.

## Enable the hosted tools

Keep existing ignored deployment config, bindings, migrations and secrets.
Configure these as Worker secrets (no real values in Git):

- RECOMMENDATION_PROJECT_REF
- RECOMMENDATION_PUBLISHABLE_KEY (sb_publishable_ only)
- RECOMMENDATION_OWNER_ID (existing Supabase Auth UUID)
- RECOMMENDATION_EMAIL and RECOMMENDATION_PASSWORD (existing owner account)
- RECOMMENDATION_PROFILE_SHA256 (verified history profile digest)
- RECOMMENDATION_BASELINE_SHA256 (verified baseline digest)
- RECOMMENDATIONS_ENABLED=true

The password grant creates a separate authenticated session; the Android
refresh token is never copied. The owner ID is checked before access.
No service-role key. Existing approved library-read clients can call these
private-write tools when enabled. Disable by setting RECOMMENDATIONS_ENABLED
to false. Existing Spotify playback permissions are unaffected.

Run typecheck:worker, test:worker, the preference experiment checks and
bundle:worker. Stage with private test inputs and measure cold and warm
hosted CPU before enabling production. Do not assume cold profile parsing
fits the actual account budget. Store credentials only through the existing
secure deployment process.

## Interaction

1. Call get_personal_recommendations with pairs=1..5 (default 3).
2. On status continue, call again using continuationId until ready.
   Each call scans up to four pages, keeping only the best candidates per
   arm and persisting progress. It does not impose a recency cap. Library
   total and pagination inconsistencies abort; same-size library changes
   are not detectable, so keep the library stable during a trial.
3. Present recommendations in returned order without arm labels or scores.
   Listen manually, then ask for explicit fit-now and would-replay verdicts.
4. Call submit_recommendation_feedback using the trial and recommendation IDs.
   Values: yes, somewhat, no, unsure. Identical retries are idempotent.
   Conflicting corrections are rejected rather than overwritten.

The private trial object records assignment, score, input hashes, creation
time and library coverage; feedback objects join by trial and item ID.
Never expose these assignments while collecting judgments. This is a
balanced interleaved comparison of rankers, not a randomized controlled
trial of recommendation acceptance. Report per-arm feedback counts and
missing judgments separately. Repeated trials may recommend the same tracks.
No automatic updates to ranker weights or playback are performed.
