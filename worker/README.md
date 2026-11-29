# Private Spotify Curator Worker

This is the hosted transport for the shared Spotify MCP core. The local STDIO
server and the compatibility proof of concept are separate and remain available.
The initial hosted release exposes only `search_tracks`, `list_my_playlists`,
`get_playlist_items`, and `get_recently_played`. It does not have Spotify write
scopes. Playlist tools are limited to one page per call, without full scans or
cross-page filters; local listening history and cover files never leave the
local installation.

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
npm run bundle:worker
MCP_URL=https://spotify-curator-mcp.mr-afshar.workers.dev/mcp \
  EXPECT_SPOTIFY=connected node --env-file=worker/.env.production worker/smoke.mjs
```

Omit `EXPECT_SPOTIFY=connected` to verify the fail-closed behavior on an
unenrolled deployment instead. The smoke script does not print Spotify data or
perform a Spotify mutation. Keep the local regression suite green with `npm test`.

## Operate

- `worker/wrangler.jsonc` defines local defaults. The ignored
  `worker/wrangler.deploy.jsonc` contains the deployed canonical origin,
  Spotify Client ID, and dedicated OAuth KV namespace. The initial deployment
  uses `wrangler deploy --config worker/wrangler.deploy.jsonc --secrets-file
  worker/.env.production`; later code-only redeployments keep existing secrets
  without passing the secrets file. Never rotate the vault key without a
  credential recovery plan. Rotating the owner key prevents existing MCP
  grants from accessing the tools.
- The Worker counts a potential refresh against the per-call budget of ten
  Spotify HTTP requests. It does not retry 429s or 5xx responses; it returns a
  retry hint for Spotify 429s. No cron, polling, or data mirroring is enabled.
- Before enabling the write pilot, verify live Spotify reads and Worker CPU
  metrics, then nominate one private test playlist. The current deployment
  cannot write. To roll back remote access, remove its ChatGPT connection and
  disable or remove this Worker, leaving local STDIO unchanged.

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
