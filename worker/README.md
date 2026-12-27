# Private Spotify Curator Worker

This is the hosted transport for the shared Spotify MCP core. The local STDIO
server and the compatibility proof of concept are separate and remain available.
The Worker source supports 35 Spotify-backed tools, including playlist
creation and edits, listening and library reads, podcast tools, and uploads of
base64 JPEG covers. Tool discovery reflects the owner's OAuth approvals.
The three local-history tools and filesystem cover paths stay on the desktop
server.

## Current production status

The `spotify-curator-mcp` Worker is deployed and serving traffic at
`https://spotify-curator-mcp.mr-afshar.workers.dev/mcp`. The active deployment
is `5c2e08f4-f720-404f-b093-2fb3ea178d87`, created 2026-12-05 14:12 UTC; the
earlier deployments in the version history receive no traffic. The active
version runs with `PLAYLIST_WRITE_MODE=owned` and supports the expanded tool
catalog, including the four playback inspection tools and `control_playback`;
discovery still reflects the owner's OAuth approvals. The two recommendation
tools are enabled for library-read grants after the authenticated and CPU
acceptance recorded in [recommendations.md](recommendations.md).

Verified on 2026-12-05:

| Check | Result |
| --- | --- |
| `wrangler deployments status` | 100% traffic to `5c2e08f4` |
| `GET /spotify/connect` | 200 HTML |
| `GET /.well-known/oauth-authorization-server` | 200 JSON |
| `GET /mcp` without an OAuth grant | 401 Unauthorized |
| `PLAYLIST_WRITE_MODE` | `owned` |
| Secrets | `OWNER_KEY`, `SPOTIFY_VAULT_KEY` and the recommendation secrets present |
| Recommendation scan | 3,524 Liked Songs scanned, 3,523 eligible, 6 blinded results |
| Worker CPU (dashboard, all traffic) | P50 6.14 ms, P90 17.61 ms, P99 28.22 ms; no `exceededCpu` |

**Playback control requires one more opt-in enrollment.** Playback reads are
granted. `control_playback` additionally needs `user-modify-playback-state`,
which is only requested when the owner selects the playback-control checkbox on
`/spotify/connect`, and the separate `spotify:playback-control` approval in the
MCP client. Until both are present, the control tool is absent from discovery or
returns `Spotify playback control permission is missing. Reconnect Spotify with
playback control access.` Other tools are unaffected. An authenticated smoke
test against the live account has not been run from this repository because
`OWNER_KEY` is not stored locally.

The repository does not record the Workers Free billing confirmation or an
end-to-end ChatGPT write acceptance against `owned` mode. Record both here
once confirmed.

Staging and proof-of-concept environments were deleted on 2026-11-30. Only
this Worker and its `SPOTIFY_CURATOR_OAUTH` KV namespace remain; the staging
and CPU results below are historical records of deleted environments.

## First-time owner setup

1. Add `https://spotify-curator-mcp.mr-afshar.workers.dev/spotify/callback` to
   the Spotify app’s redirect URIs without removing the local redirect.
2. Open `https://spotify-curator-mcp.mr-afshar.workers.dev/spotify/connect`.
   Enter **only** `OWNER_KEY` from the ignored `worker/.env.production` file
   on this Worker’s page, continue to Spotify, and approve the read grant.
   Never enter `SPOTIFY_VAULT_KEY` in a browser or share either secret.
3. In ChatGPT desktop web, add a new custom MCP connection with URL
   `https://spotify-curator-mcp.mr-afshar.workers.dev/mcp`, select OAuth, and
   leave optional client ID and secret fields blank. Approve with the same
   Worker owner key (not the proof of concept key). Confirm a read using
   `list_my_playlists` with `limit: 3`.

Spotify enrollment and MCP client authorization are separate. The vault pins
the first enrolled Spotify account; subsequent enrollments must match it.
Spotify refresh tokens are encrypted in a private Durable Object. Refreshes,
replacement, and invalidation are serialized. Access tokens are cached in
memory and refreshed on demand only. A rejected access token is invalidated
without evicting a newer token refreshed by another request.

## Verify

```sh
npm run typecheck:worker
npm run test:worker
npm run bundle:worker -- --env=
MCP_URL=https://spotify-curator-mcp.mr-afshar.workers.dev/mcp \
  EXPECT_SPOTIFY=connected EXPECT_EXPANDED_HOSTED=1 \
  node --env-file=worker/.env.production worker/smoke.mjs
```

Omit `EXPECT_SPOTIFY=connected` to verify the fail-closed behavior on an
unenrolled deployment instead. The smoke script does not print Spotify data or
perform a Spotify mutation. The Worker runtime suite uses mocked Spotify
responses and exercises OAuth, the encrypted vault and private RPC. Keep the
local regression suite green with `npm test`.

## Operate

- `worker/wrangler.jsonc` defines local defaults. The ignored
  `worker/wrangler.deploy.jsonc` contains the deployed canonical origin,
  Spotify Client ID, and dedicated OAuth KV namespace. The initial deployment
  uses `wrangler deploy --config worker/wrangler.deploy.jsonc --secrets-file
  worker/.env.production`; later code-only redeployments keep existing secrets
  without passing the secrets file. Never rotate the vault key without a
  credential recovery plan. Rotating the owner key prevents existing MCP
  grants from accessing the tools.
- Direct reads budget ten Spotify requests. The Durable Object budgets 42
  requests per tool invocation, including a possible token refresh. Both use
  a ten-second request budget. Large scans and multi-step operations may hit
  these budgets. Use paging or reduce the input when needed. If a rearrange
  or create-and-fill tool reports a partial result, read Spotify before
  continuing. Hosted writes never retry automatically.

## Approve tools by capability

Select the capabilities you want on `/spotify/connect`, then reconnect the
MCP client and select its corresponding checkboxes. Spotify enrollment for
expanded capabilities uses the same pinned account. Select every Spotify
capability you want to retain when re-enrolling. Playback reads and control were added after
the first production enrollment: re-enroll once from `/spotify/connect` with the
owner key, selecting playback control if you want it, to grant
`user-read-playback-state`, `user-read-currently-playing` and (optionally)
`user-modify-playback-state`. Until then, the four playback tools return a clear
"reconnect Spotify with playback access" error.

| MCP approval | Tools and Spotify permission |
| --- | --- |
| Default read | Search, discovery, podcast browsing, recent plays, playlist reads and analysis, plus playback state, currently playing, queue and devices. Playback reads need the two playback scopes granted during Spotify enrollment. |
| Control playback | `control_playback`, gated by the separate `spotify:playback-control` MCP approval and Spotify's `user-modify-playback-state` enrollment scope. Requires Premium. |
| Add playlist items | `add_playlist_items`. Requires Spotify private playlist write access. Existing add grants continue to work. |
| Manage playlists | Create and generate unpublished playlists, update details, add unique items, remove, reorder, replace, and apply playlist flow. Cover uploads also require Spotify's optional cover permission and `jpegBase64`. |
| Read library | Liked Songs, saved podcasts and episodes, top tracks and artists, and `get_listened_episodes`. The progress scan requires Spotify's `user-read-playback-position` grant. |
| Save to library | `add_liked_tracks` and `save_episode`. Includes library read and requires Spotify library write access. |

After deploying the podcast progress tool, re-enroll with **Library reads** on
`/spotify/connect` to grant `user-read-playback-position`. The tool uses the
existing `spotify:library-read` MCP approval for both saved-show scans and
explicit show IDs. Reconnect the MCP client and select library reads if
needed. On HTTP 429, the hosted scan stops and reports Spotify's retry delay
with any progress already collected. [Spotify rate limits](https://developer.spotify.com/documentation/web-api/concepts/rate-limits)

Playlist management checks fresh ownership and publication status on existing
playlists. New playlists must be unpublished. Removing and replacing tracks
can change or clear an existing playlist. Use dry runs to preview these
operations. [Spotify playlist visibility](https://developer.spotify.com/documentation/web-api/concepts/playlists)

### Expanded catalog staging check

The synthetic staging deployment exposed 13 tools to a read grant and all 29
to a grant with playlist management and library approval. The read grant was
denied access to both playlist removal and Liked Songs. Seven synthetic
calls covering rename, Liked Songs read and save, episode save, remove,
replace, and create all succeeded. Cloudflare recorded 2–6 ms of HTTP Worker
CPU and 5–21 ms of Durable Object CPU across those seven calls, with zero
CPU-limit errors. Staging version `d569c20b-09e1-4f5f-86fa-379a16ea84b8`.

## Rollout runbook for hosted playlist writes

Production currently runs `owned` (see [Current production status](#current-production-status)). Use these steps for a new environment, a re-deploy, or a rollback.

| `PLAYLIST_WRITE_MODE` | Behavior |
| --- | --- |
| `off` | Default. Write tools are absent from discovery and unavailable. |
| `pilot` | Restricts playlist writes and previews to `PLAYLIST_WRITE_PILOT_ID`. Creation and library writes are disabled. A missing or invalid ID disables writes. |
| `owned` | Enables scoped playlist and library tools. Existing playlist writes require ownership and Spotify metadata `public: false`. |

Spotify uses `public` for profile publication and search visibility. A
qualifying playlist may still be accessible by link. The Durable Object checks
ownership, publication, and the optional expected snapshot against fresh
metadata. Spotify's add endpoint has no atomic snapshot precondition, so
edits outside this Worker can race the check. A dry run sends no write. One
hosted operation at a time may run for a playlist. After an unknown write
outcome, re-read the playlist before trying again. Duplicate additions are
possible, as with the local `add_playlist_items` tool.
[Spotify playlist visibility](https://developer.spotify.com/documentation/web-api/concepts/playlists)
· [Spotify Add Items](https://developer.spotify.com/documentation/web-api/reference/add-items-to-playlist)

1. Pass the local Worker and regression suites. On an isolated staging Worker
   with separate OAuth KV, vault and owner key, use synthetic Spotify
   responses. In ChatGPT, reconnect with write consent and confirm discovery
   of `add_playlist_items`. Verify an existing read grant can still read and
   gets HTTP 403 when directly calling the write tool. Submit 20 serial
   synthetic writes. Require successful results, zero CPU-limit errors and
   HTTP Worker CPU p95 below 8 ms.
2. Verify the production account uses Workers Free. Merge the updated
   SQLite migration, binding, observability and `off` mode into the ignored
   `worker/wrangler.deploy.jsonc` while retaining the existing Worker name,
   canonical origin, OAuth KV, Spotify Client ID, secrets and vault migration.
   Dry-run that config with an explicit `--env=`. Deploy using `wrangler deploy`
   once the staging gate passes, record the writes-off version and smoke-test
   the existing read tools. This deploy applies the new namespace migration.
3. Set `pilot` and the owner-selected disposable playlist ID. On
   `/spotify/connect`, select playlist write access and reauthorize the
   enrolled Spotify account. The vault requires the same stable account ID,
   the existing read permissions and `playlist-modify-private`. Then reconnect
   ChatGPT to `/mcp` and explicitly select the write checkbox. Reconnecting
   replaces the previous grant for that client. Unchecked consent grants read
   access. Run a dry run and verify a different owned, unpublished playlist
   is refused. After explicit approval of the specific item and playlist,
   submit one add and check the returned snapshot and item in Spotify.
4. Switch to `owned` only after the canary passes and the owner approves
   activation. In Workers Observability, filter `event=playlist_write` and
   match `probeId` across the Worker and `HostedPlaylistMutation`. Record both
   version IDs and CPU milliseconds from the invocation spans. Watch
   `exceededCpu`, `rpc_unknown`, `spotify_auth` and `unknown`. On a bad write or
   repeated CPU failures, deploy `off` or roll back to the recorded writes-off
   version with the same migration. Re-run the read smoke test. Reconcile
   any Spotify write already accepted directly in Spotify.
   [Cloudflare rollback guidance](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

### Staging result on November 29, 2026

The isolated `spotify-curator-write-stage-f73630c` Worker used a synthetic
Spotify adapter. The scripted OAuth check confirmed that an existing read
grant could still list playlists and received HTTP 403 on a direct write
call. A write-scoped grant discovered the tool, completed a dry run, and
returned the expected snapshot on all 20 serial synthetic adds.

Cloudflare recorded HTTP Worker CPU of 2–6 ms (p95 5 ms) and Durable Object
CPU of 3–9 ms (p95 9 ms). Both stages returned `ok` on all 20 calls and
reported version `f2f9375a-3b58-4c34-b81b-6c9b38e11d47`. Example trace ID
`3b3fa236bbd9baa63c86b0647d5dc5a3`. The staging writes-off rehearsal
preserved the read tools and hid the mutation. Staging was then restored
to synthetic pilot mode.

### Production deployment on November 29, 2026

Production is live in `owned` mode. The November 29 deployment series ended
with `c459af6b` at 22:23 UTC. The `e83d2778` deployment at 19:27 UTC was a
secret-change deployment.

The active version uses the production OAuth KV namespace, the https canonical
`MCP_ORIGIN`, the Spotify Client ID and `PLAYLIST_WRITE_MODE=owned`, with the
`OWNER_KEY` and `SPOTIFY_VAULT_KEY` secrets. `wrangler deployments status`
reports all traffic on that version, so the earlier versions remain only as
rollback history.

Outstanding record-keeping: Workers Free billing verification and a ChatGPT
write acceptance against `owned` mode are not documented in this repository.
The deployment is live, but those two written acceptance records are still
missing.

### Connect page refresh on November 30, 2026

Version `788d14a0-719d-417d-ad75-c4fc5e8c843a` replaces `/spotify/connect`
with a responsive owner-enrollment page. Every rendered permission checkbox
is preselected (the page says so and still requires `OWNER_KEY`). CSS is inline
under a per-response CSP nonce; there are no external assets or scripts. The
deploy preserved secrets, KV and Durable Object migrations. Local verification:
385 tests, worker typecheck and worker suite, and the standalone exe build.

### Playback control deployment on November 30, 2026

Version `1322afdd-8df6-412d-8809-4e6e7e934e0e` adds `control_playback` and the
opt-in `spotify:playback-control` MCP approval. The Spotify enrollment checkbox
adds `user-modify-playback-state`; read-only MCP grants cannot discover or call
the tool. The deploy preserved both secrets, the KV namespace and the Durable
Object migrations. Local verification: 385 tests, worker typecheck and worker
suite, build, and the standalone exe build.

### Playback tools deployment on November 30, 2026

Version `05ab4e7e-9166-4cfc-87ee-a556e2e3c871` adds the four read-only playback
tools and requests the two playback scopes during read enrollment. The deploy
used the reconstructed `worker/wrangler.deploy.jsonc` (git-ignored), preserved
both secrets, and kept the existing KV namespace and Durable Object migrations.
`wrangler deployments status` reports 100% traffic on this version.

Local verification before deploy: `npm test` (358 tests), `npm run
typecheck:worker`, `npm run test:worker`, `npm run build`, and `npm run
build:exe`. The hosted smoke test still needs `OWNER_KEY` and a completed
playback re-enrollment; those are the remaining live acceptance steps.

## Playlist mutation CPU proof of concept

The earlier [private remote MCP experiment](../experiments/private-remote-mcp/README.md)
verified owner OAuth and SQLite-backed test-value storage. The hosted Spotify
Worker also uses a SQLite-backed object for its read-only credential vault.
Neither experiment measured the CPU limit of a playlist mutation RPC.

The isolated `playlist-cpu-poc` environment exposes `add_playlist_items` under
the existing owner OAuth flow. The HTTP Worker checks auth and request size,
then hands the call to `PlaylistMutation.addPlaylistItems` over a private
binding. The object runs the existing MCP schema, snapshot guard, dry-run
logic and response formatting through the shared Spotify client. Its HTTP
adapter accepts only a synthetic playlist and uses SQLite to advance a test
snapshot on a simulated POST. It has no Spotify credentials or outbound
Spotify calls. The binding exists only in the isolated environment.

### Local verification

From the repository root, using the installed dependencies, create an ephemeral
owner key and start the isolated Worker.

```sh
poc_dir="$(mktemp -d)"
(umask 077; printf 'OWNER_KEY=%s\n' "$(openssl rand -hex 32)" > "$poc_dir/owner.env")
printf 'Test env file %s\n' "$poc_dir/owner.env"
npm run typecheck:worker
npm run bundle:worker -- --env playlist-cpu-poc
npm exec -- wrangler dev --config worker/wrangler.jsonc --env playlist-cpu-poc \
  --local --ip 127.0.0.1 --port 8792 --env-file "$poc_dir/owner.env" \
  --persist-to "$poc_dir/state"
```

In another terminal, use the file path printed above.

```sh
MCP_URL=http://127.0.0.1:8792/mcp EXPECT_PLAYLIST_CPU_POC=1 \
  node --env-file=/path/to/owner.env worker/smoke.mjs
```

The smoke test checks the owner OAuth flow, anonymous mutation rejection,
the unchanged read tools, URI validation, dry runs, stale snapshots, an
unknown playlist error, and the snapshot returned and persisted by a synthetic
mutation. Local `workerd` verifies the binding and behavior. To measure the
Cloudflare-enforced limits, use the hosted procedure below.

### Verify enforcement on Cloudflare

Cloudflare documents 10 ms of active CPU per HTTP request for Workers Free.
Its Durable Objects limits table lists a 30-second default and supports SQLite
on Free, while the same page also refers to the general per-invocation Workers
limits. Verify what the account enforces for **RPC**. The outer HTTP Worker
still has its own 10 ms budget for OAuth, JSON parsing, dispatch and completion.
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)
· [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
· [Free plan quotas](https://developers.cloudflare.com/durable-objects/platform/pricing/)

1. After review, run this on a separate Worker on a Workers Free account.
   Copy `worker/wrangler.jsonc` to the ignored
   `worker/wrangler.playlist-cpu-poc.deploy.jsonc`. Give the named environment
   an explicit, unique `name`, its own HTTPS `MCP_ORIGIN`,
   a fresh OAuth KV namespace, and a separate owner key. Keep both SQLite
   migrations and the observability settings. Leave `limits.cpu_ms` unset and
   omit Spotify secrets and enrollment. Use `--env playlist-cpu-poc` with the
   copied config for both the dry run and the deployment. Verify the Worker
   name, URL and KV ID before deployment.
2. Run the same smoke test against the isolated HTTPS `MCP_URL` with
   `EXPECT_PLAYLIST_CPU_POC=1`. Run serially so each snapshot assertion tracks
   one mutation. In Workers Observability, find `event=playlist_cpu_poc` and
   match the `worker` and `durable_object` records by `probeId`. Open the
   associated trace and record `cloudflare.cpu_time_ms` and `cloudflare.outcome`
   from the HTTP Worker and the `PlaylistMutation` invocation root spans.
   Use the same trace to confirm the RPC edge and the version on each side.
   The object can still run the prior version immediately after deployment.
   If trace data is unavailable,
   use the Worker's CPU and invocation status metrics and query `cpuTime` in
   `durableObjectsInvocationsAdaptiveGroups` for this namespace and test window.
   JavaScript timers advance at I/O boundaries on Cloudflare. Use the platform
   CPU measurements to distinguish compute from elapsed time.
   [Trace attributes](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/)
   · [Durable Object metrics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)
   · [Runtime timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)
3. If the synthetic call uses under 10 ms of CPU, make two temporary builds
   of the isolated Worker with the same bounded, synchronous workload. For
   example, put this immediately after the PoC log in the HTTP Worker for the
   control build and immediately after the PoC log in the object for the RPC
   build. Keep the rounds fixed in code and adjust them between deployments
   until the object reports CPU comfortably above 10 ms.

   ```ts
   let checksum = probeId.charCodeAt(0);
   for (let i = 0; i < 20_000_000; i++) {
     checksum = Math.imul(checksum ^ i, 1664525) + 1013904223 | 0;
   }
   console.log({ event: 'playlist_cpu_probe', probeId, checksum });
   ```

   Make repeated authenticated calls with identical synthetic input for both
   builds and include both warmed and cold invocations. A successful RPC with
   object CPU above 10 ms and Worker CPU below 10 ms demonstrates headroom on
   that account. Look for repeated `exceededCpu` outcomes or Cloudflare 1102 in
   the Worker control. Cloudflare can allow occasional bursts above its limit.
   A successful call alone does not establish a numerical ceiling. For an
   effective limit estimate, increase fixed work in bounded steps and report
   the highest consistently successful tier and first consistently terminated
   tier, with measured CPU, outcome, sample count, plan and version. Remove
   the temporary workload after the experiment.

Live Spotify writes require a separately reviewed authorization change and the
appropriate Spotify playlist modification scope. [Spotify Add Items to Playlist](https://developer.spotify.com/documentation/web-api/reference/add-items-to-playlist)

### Hosted result on November 29, 2026

The hosted smoke test passed against the isolated
`spotify-playlist-rpc-cpu-poc-9324f91` Worker. The temporary benchmark build
`a115662d-408e-40f3-9053-46ac49a95293` used the same authenticated MCP request
and fixed synchronous loop for both placements. Each row used eight serial
requests. CPU ranges come from Cloudflare invocation spans matched to the
HTTP responses by Ray ID.

| Loop iterations | Placement | Successful calls | HTTP 503 / Cloudflare 1102 | HTTP Worker CPU | Durable Object CPU |
| ---: | --- | ---: | ---: | ---: | ---: |
| 0 | Baseline RPC | 8/8 | 0/8 | 2–7 ms | 2–5 ms |
| 250 million | Durable Object RPC | 8/8 | 0/8 | 1–8 ms | 347–389 ms |
| 250 million | HTTP Worker control | 2/8 | 6/8 | 10–402 ms | 3–4 ms on the two successful calls |
| 600 million | Durable Object RPC | 8/8 | 0/8 | 2–7 ms | 826–850 ms |
| 600 million | HTTP Worker control | 2/8 | 6/8 | 10–957 ms | 3–4 ms on the two successful calls |

Each successful measured RPC returned a synthetic SQLite snapshot and logged
the completed loop from `PlaylistMutation`. Cloudflare labeled those RPC
invocation spans `canceled` even though the loop completed and the HTTP
client received a valid result. Treat the application completion and response
as the success criteria for this experiment. Cloudflare recorded
`exceededCpu` for the failed control calls.

The experiment demonstrates at least 826 ms of consistently successful
Durable Object CPU across eight samples on this deployment. The exact
ceiling and the account's subscription were unverified. The billing
endpoint returned HTTP 403 for the deployment token. The Worker retained
default CPU configuration throughout. The object still reported the prior
version during the first 20- and 80-million RPC trials. Their traces lacked
the completion marker, so those trials were excluded. Example 600-million RPC trace ID
`b5fe03ef8f55df98d4c8583a359712e2`.

The isolated Worker was restored to the proof-of-concept code in version
`7822f37b-0047-496d-9059-d77ec61c519f` and passed the hosted smoke test again.

### Staging and PoC cleanup on November 30, 2026

The abandoned non-production Workers were deleted:

- `spotify-curator-write-stage-f73630c`
- `spotify-playlist-rpc-cpu-poc-9324f91`
- `spotify-private-mcp-poc`

Four abandoned KV namespaces were removed as part of the cleanup: `OAUTH_KV`,
`spotify-curator-write-bench-oauth`, `spotify-curator-write-stage-f73630c`
and `spotify-playlist-rpc-cpu-poc-9324f91`. `spotify-curator-mcp` and
`SPOTIFY_CURATOR_OAUTH` remain. Durable Object namespaces retained by the
deleted Workers were not verified; check the account's Durable Objects page
if a full cleanup is required.

## Hosted recommendation experiment

See [recommendations.md](recommendations.md) for private preference inputs, opt-in configuration, and blinded feedback.

### Drive podcast picker

Ask the owner-authenticated hosted MCP for `pick_drive_podcast`, or open
**Podcast picker** on Observer’s home screen. Both use the same private Durable
Object and the enrolled Spotify owner’s verified playback state. When live V3
is configured, the picker ranks eligible episodes with the same 90-day
decayed-show-hours podcast strategy as `recommend_podcasts`; time budget
remains a soft preference, not a hard exclusion. Continue preserves the
current Spotify-confirmed position. Another rotates without feedback; Not my
thing excludes an episode.

To connect Observer, enter the existing Worker owner key once on the picker
screen and choose **For this drive**. Observer derives a picker-only key on the
device. Only the derived key is sent and saved in private app storage, excluded
from Android backup. Rotating the Worker owner key invalidates the derived key.

Run `npm test`, `npm run typecheck:worker`, and `npm run test:worker`.
The Worker integration test exercises owner OAuth MCP discovery/calls, the
Android HTTP path, stale requests, and replay across a runtime restart.

### Observer picker: save to Spotify

Install the matching Android build and deploy this Worker revision using the
existing code-only deploy procedure above. In the picker, choose **Save to
Spotify → Enable one-tap save** and enter the owner key on the device. The app
derives a separate save-only key; the previous picker key cannot save, and the
owner key is not sent or stored by Observer. Existing Spotify enrollment must
allow library writes, and hosted write mode must be `owned`. The endpoint can
only save the current verified catalog episode, not a caller-supplied Spotify
URI. If the feature is unavailable, use the episode page in Spotify. Spotify
handles offline downloads in its app; Observer does not download Spotify audio.

### Dynamic Observer drive picks

The Android picker and `pick_drive_podcast` share an owner-only catalog and
the Spotify vault grant. Re-enroll with library access if the existing
Spotify token does not have `user-read-playback-position`. The catalog is
reused for up to 24 hours; a new topic can make a bounded Spotify search once
per window. Try another uses the cached pool and skips recently shown picks. Before returning a pick, a short (five-minute) Spotify-only cache checks its current resume point; this does not read Observer again. If Spotify is unavailable, the card can show the last observed Spotify point.
An unstarted pick starts at zero; an in-progress pick shows Spotify’s resume point and exact timeline, with manually saved positions kept separate from completion. Only Spotify's `resume_point.fully_played` qualifies an episode
as finished. Missing Spotify resume information is not treated as unfinished.

Recent Observer affinity uses the Worker’s existing `RECOMMENDATION_*` private
Supabase owner connection. Apply the `add_observer_drive_profile` migration
before deploying the configured Worker. It grants the new RPC to authenticated
users and enforces the existing Insights allowlist server-side. The daily
base refresh reads at most eight ranked show names: no raw captures, episode
IDs, or completion heuristics leave the database. If the RPC is not available,
the picker uses followed shows and topic search. No new secret, cron, or mobile
permission is required.

When `RECOMMENDATION_V3_ENABLED=true` and the digest-pinned V3 profile is
available, the existing Android endpoint loads it through the same private
owner connection. The daily candidate pool combines the 90-day V3 favorite
shows, recent Observer shows, followed shows, and bounded saved-episode reads.
The profile digest namespaces the daily catalog cache. Rotation reranks eligible
unseen episodes locally without reloading the profile or querying Spotify
catalogs; the existing short resume-point verification remains. The strict
calendar-month filter, Spotify-only completion and save-only authorization
remain unchanged. Missing/corrupt V3 profiles degrade to the previous daily
picker rather than disabling the app. Canary mode does not enable Android V3.

No new Android build is required for this integration: the existing scoped
`/observer/drive` contract and card reason already support server-side ranking.
After deploying, test a drive, rotations, a distinct topic, and a
Spotify-completed episode. A signed APK alone doesn't update the Worker.

### Android Music picker (Observer)

`POST /observer/music` uses the existing scoped picker read credential and the
same verified V3 profile + hosted `recommend_music` implementation. It returns
up to twelve ranked tracks and a ten-minute batch tied to the active Spotify
Connect device; it excludes currently playing/queued tracks. No device is
required to browse, but queueing requires an active unrestricted device and
successful queue read. The picker filters known plays from the last 24 hours
(using bounded recent Spotify reads and the profile), and stores at most 512
canonical keys of displayed tracks for rotation within the same window. Tune can
explicitly allow repeats. The optional `checkBatchId` rechecks playback and queue
without replacing a still-valid selection. Live history is not exhaustive.

`POST /observer/music/queue` requires a separately derived owner credential
(`HMAC-SHA256(owner key, "observer-music-queue-v1")`), an eligible member of the
current batch, and a request UUID. Only POST `/v1/me/player/queue` for that
exact URI and active device is permitted. The DO durably reserves each request
before the non-idempotent write, replays its recorded result without repeating
Spotify writes, and returns unknown on ambiguous outcomes. The app performs
selected additions sequentially, stops on failures, and requires refresh before
further queue attempts. Spotify playback-control enrollment is required. The
owner key is never saved in the app, and the existing podcast/save routes are
unchanged. No polling, automatic playback, or additional background service.
