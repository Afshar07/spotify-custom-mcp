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
- RECOMMENDATIONS_ENABLED (`false`, `canary`, or `true`)
- RECOMMENDATION_CANARY_CLIENT_ID (exact authenticated OAuth client ID of the
  existing ChatGPT connector, used only while `canary` is active)

The password grant creates a separate authenticated session; the Android
refresh token is never copied. The owner ID is checked before access.
No service-role key. Existing approved library-read clients can call the live
tools when enabled. Disable by setting `RECOMMENDATIONS_ENABLED=false`.
Existing Spotify playback permissions are unaffected.

Run typecheck:worker, test:worker, the preference experiment checks and
the Wrangler dry-run with the ignored production deployment config. Keep
the current Worker version for rollback. Use the existing published inputs
and pass secrets to local Wrangler through hidden input/stdin, never Git,
shell arguments, or plaintext files.

## Gate the rollout

1. Deploy with recommendations off, or upload a disabled version before
   staging secrets. In the **existing** ChatGPT connector, verify
   `get_liked_tracks` with `maxItems: 1`; report only the live total. Reuse
   that approved client and library-read grant. Pin its exact OAuth client
   ID from the Worker registration/grant, not its display name. Stage
   `RECOMMENDATIONS_ENABLED=canary` on a new version. Do not reconnect or
   replace the owner key if the current grant works.
2. Refresh tools on the existing connector. In canary mode only the pinned
   library-read client sees the two tools, and it must pass `canary: true` in
   **every** recommendation tool call. No custom transport header or second
   connector is needed. The Worker rejects a missing/invalid marker in
   canary mode and rejects any canary marker in live mode, including stale
   retries after promotion. Verify anonymous calls are rejected; verify
   nonmatching grants cannot discover or call the tools.
3. The canary uses the real Liked Songs reads and both published scoring
   inputs. Its scan state lives in a separate instance of the existing
   Durable Object class; its immutable keys start with
   `recommendation-canary-trial-` and `recommendation-canary-feedback-` in the
   same owner folder. The live tools only read or write
   `recommendation-trial-` and `recommendation-feedback-`. Never include
   canary keys in preference evaluation or submit placeholder verdicts in
   live mode.
4. In Cloudflare Observability, correlate `event=recommendation` by
   `probeId`, then use the HTTP Worker and Durable Object **invocation**
   spans' `cloudflare.cpu_time_ms`, not wall time. Match the deployed
   versions and check `cloudflare.outcome`. A new `isolateId` or `instanceId`
   with `firstCall: true` is the first recommendation call seen by that
   process; an unchanged ID with `firstCall: false` shows reuse. The DO
   `inputsCached` and `authCached` flags report cache state at entry.
   Sample the initial scan, warmed continuations, the final page, and feedback
   (including an identical retry on a newly observed DO instance). Treat
   cold/warm independently at each tier, and compare actual CPU to the
   verified account limits before promoting.
5. Promote with `RECOMMENDATIONS_ENABLED=true` only after the above passes.
   The same ChatGPT connector now gets the ordinary tools without `canary`
   and cannot read or change canary records. Verify authenticated discovery
   separately from refreshing ChatGPT's tool list. If any gate fails, keep
   recommendations off or roll back and recheck existing reads.

### Canary checks in ChatGPT

- Call `list_my_playlists` and `get_playback_state` as read-only smoke tests.
- Call `get_personal_recommendations` with `pairs: 1, canary: true`. Continue
  with `continuationId` and `canary: true` until `ready`. Compare `libraryRows`
  with the independent Liked Songs total and verify `eligibleRows` and the
  blinded fields. Reuse that continuation ID after completion to verify it
  returns the persisted trial.
- For one returned item, send `submit_recommendation_feedback` with the
  returned IDs, `canary: true`, and explicitly specified test verdicts.
  Repeat the exact call, then change one verdict and verify it is rejected.
  Retry the original to verify it still succeeds. Keep the opaque IDs only
  for the duration of verification, for example to repeat feedback as the
  first tool call after observing a new Durable Object instance. Do not
  output private Spotify data or record IDs in the rollout report.

### Rollout result on December 5, 2026

Canary `579281b9-a557-4493-b9f3-add088ebfb1f` was promoted to live as
`5c2e08f4-f720-404f-b093-2fb3ea178d87`. The existing ChatGPT connector was
reused; the owner key was not rotated and no reconnect was required. Existing
bindings, OAuth KV, Durable Object migrations, origin and Spotify permissions
were preserved. Both published artifacts were downloaded and parsed with the
Worker code through the existing app-user auth; both supplied SHA-256 hashes
matched.

Authenticated MCP acceptance:

- Full library scan: 3,524 Liked Songs, 3,523 eligible, 6 recommendations.
- Output contained no arm labels, ranks or scores; the trial persisted and
  reloaded.
- Identical feedback retries succeeded, a conflicting verdict was rejected,
  and the original feedback still succeeded after the conflict.
- Anonymous calls returned 401. Live calls without the test marker returned
  the expected private-object error without writing; the `canary` argument is
  rejected in live mode.
- Canary trials and feedback use `recommendation-canary-*` keys; live records
  use `recommendation-*`. No synthetic verdicts were submitted in live mode.

Cloudflare CPU evidence:

- Dashboard CPU time for the Worker over the acceptance window, all traffic:
  P50 6.14 ms, P90 17.61 ms, P99 28.22 ms. All sampled outcomes were `ok`;
  no `exceededCpu`.
- Per-invocation scan calls: HTTP Worker 1–24 ms; Durable Object 7–41 ms.
  Feedback-path calls reached 106 ms of Durable Object CPU. Wall time,
  dominated by Spotify and Supabase I/O, ranged from about 0.5 to 12 s.
- The Worker reports the Standard usage model with no `limits.cpu_ms`
  override, so the applicable defaults are 30 s for HTTP requests and
  Durable Objects. The account subscription endpoint did not expose a
  Workers Paid record; this remains a record-keeping gap, not a CPU failure.
- Cold and warm were established by the deployment boundary: the canary
  version went live at 13:42 UTC and the first recommendation call was at
  13:51:40 UTC; later calls in that cluster reused the isolate and Durable
  Object. Cloudflare did not retain `coldStart` or the application logs, so
  the distinction is deployment-based, not a platform cold-start flag.

Remaining work is prospective use, not rollout: real trials and listener
verdicts have not been collected, and the separate Observer attribution
repair remains open.

## Interaction

The Worker reuses a complete Liked Songs snapshot for one hour from the
start of its Spotify scan. Start a new trial with `refreshLibrary: true`
to bypass it, then omit that option on continuation calls. Finish any
ongoing trial before forcing a refresh. A trial stays on its original
snapshot even if the reuse window ends midway. The response reports
`librarySource` as `cache` or `spotify`.

The existing private Durable Object stores only normalized candidate fields,
in bounded pages. It never uses an incomplete scan as a cache hit. Live
and canary still use separate Durable Object instances. Libraries too large
to cache still receive a complete live scan. The cache stores neither
recommendations nor feedback, and can recycle storage keys after expiry.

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

Draw the display order independently for each pair and persist it before
scanning. The public IDs do not encode ranker assignment. Each complete pair
contains one V1 and one history-only V2 recommendation.

For offline evaluation, join each immutable private feedback object to the
private trial on `trialId` and to its item on `itemId`. The item records the
arm, score and display position (its order in the array); the trial records
input hashes, creation time and library coverage. Count assigned and rated
items by arm; report fit and replay verdicts separately, with `unsure` and
missing feedback distinct from `no`. For paired comparisons, count only
pairs with both verdicts for the metric and report how many were excluded.
Compare trials with identical input hashes and keep results private.

Exclude canary records and legacy trials without
`assignmentVersion: "private-random-v1"` from blinded comparisons. Completed
legacy trials still reload; restart any unfinished legacy scan after upgrading.
Never expose assignments while collecting judgments. This compares two
rankers across the same library, not recommendation acceptance against a
no-recommendation control. Repeated trials may recommend the same tracks.
No automatic updates to ranker weights or playback are performed.


## Private browser trial

Open `/trial` on the same Worker and sign in with the existing Observer
Supabase account. The Worker verifies the configured owner UUID without
sending Supabase or Spotify tokens to the browser. The browser receives a
Secure, HttpOnly, SameSite=Strict one-hour session cookie. Sign-out revokes the
session; a new sign-in replaces the previous browser session. MCP OAuth is
independent. Browser writes require the exact Worker origin.

Start a blind pair or request a library refresh, open each track in Spotify,
and provide fit and replay verdicts. The page uses the same private trial
engine, cache, and immutable feedback as MCP. It never changes Spotify
playback or playlists. A signed-out visitor sees only the sign-in page;
there is no public trial or feedback access.
