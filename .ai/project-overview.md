# Project overview

Long-term product direction: `.ai/vision.md` (Adaptive Spotify Listening
Engine). This document covers the current integration and observation
foundation, not the recommendation engine itself.

## Purpose and boundary

`spotify-custom-mcp` is a local-first Node.js/TypeScript MCP server (stdio) for
OpenCode and other local MCP clients. It lets an AI assistant explore Spotify,
read listening history, create/update/analyze/compare playlists, and propose or
apply better track orders through Spotify's Web API in Development Mode.

It also includes a private, single-owner Cloudflare Worker (`worker/`) for the
hosted ChatGPT connector. The Worker exposes the Spotify-backed tool catalog
over MCP at `/mcp`, runs its own OAuth consent flow, and keeps Spotify
credentials in an encrypted Durable Object vault. The local server has no
remote/HTTP transport or database dependency; the Worker is a separate private
deployment. Private Supabase listening analytics are a separate project
surface, not the local server's data layer. The project is not a Spotify client
application, multi-user service, scheduler, or public SaaS, and has no external
LLM integration. It ships as a Windows installer (`spotify-curator.exe`, see
`docs/windows-distribution.md`) with a local setup wizard; ChatGPT Desktop
registration uses the officially documented shared desktop/Codex host TOML
config (`docs/chatgpt-desktop.md`). Startup/tool discovery is verified
separately from live desktop UI acceptance. The MCP client does the
creative/taste reasoning; this server does deterministic validation,
bookkeeping and statistics. Keep dependencies and abstractions small.

## Runtime flow

The v0.4 plugin bundles this server with skills (`plugins/spotify-curator`).
`src/plugin/installer.ts` handles local migration and rollback; `plugin-mcp`
reuses private legacy environment settings. `src/history/` owns the optional
per-user music index. Cover generation belongs to the host assistant, with
JPEG validation/upload in the server. See `docs/plugin.md` for boundaries and
acceptance limits. The index is a local file, not a hosted database.

1. `src/server.ts` (dev) or `spotify-curator.exe mcp` (`src/cli.ts`) calls
   `startMcpServer` (`src/mcp-main.ts`): `createRuntimeSpotifyClient`
   (`src/runtime.ts`) picks credentials (env-var install, else PKCE settings +
   secure store, else a client that explains how to connect), builds the server
   with `createMcpServer` (`src/mcp-server.ts`) and connects stdio.
   `SPOTIFY_DISABLED_TOOLS` (comma-separated) leaves tools unregistered.
2. A tool call is validated by its Zod schema in `src/tools/*`, then delegates
   to `SpotifyClient` (`src/spotify.ts`) directly or through pure/orchestrating
   modules in `src/services/*`.
3. The client refreshes/caches the access token, checks granted OAuth scopes,
   calls Spotify (timeouts, bounded 429/5xx handling) and returns a result or a
   Spotify error.
4. Tools return compact JSON text (`jsonResult`), or `errorResult` /
   `jsonErrorResult` (structured body with `isError`) on failure.

`src/authorize.ts` is the legacy interactive OAuth bootstrap (Client Secret flow);
new installs use `src/auth/` (PKCE). Requested scopes live in `src/scopes.ts`.

## Hosted Worker

`worker/` is a separate private Cloudflare Worker for the hosted ChatGPT
connector, not part of the local stdio server. `worker/index.ts` mounts `/mcp`,
`/authorize`, `/spotify/connect` and `/spotify/callback`; `worker/owner-oauth.ts`
renders the OAuth consent page and verifies the owner key;
`worker/connect-page.ts` owns the shared enrollment/consent page style;
`worker/spotify-vault.ts` stores credentials; `worker/hosted-tools.ts` builds the
hosted tool surface. The consent page uses the shared responsive style and
preselects all available permissions; users can uncheck them. Deploy with
`npx wrangler deploy --config worker/wrangler.deploy.jsonc` (the ignored config
contains the canonical origin/IDs; code-only redeploys keep existing secrets).
The Windows installer/release workflow does not deploy or update the Worker.

## Private listening analytics

The Android Observer can back up captures to private Supabase Storage. The
separate `supabase/` layer versions the private `listening_analytics` schema
for finalized Spotify archive records and reconstructed Observer sessions.
Backup does not automatically ingest captures or publish new reconstructions.
Keep the schema off the Data API; Android History uses the bounded,
allowlisted `observer_history_page` RPC. Android **Listening insights** uses the
separate, owner-only `observer_insights` RPC over a private snapshot; History
access does not grant it, and the snapshot refreshes when an archive is
finalized. The owner still runs the ad-hoc analytics SQL separately. Do not mix
Spotify-reported durations with Observer estimates or sum across Observer runs
and thresholds. See [the Supabase guide](../supabase/README.md) for access
boundaries, provisioning, and the versioned archive analyses. There is no
deployed analytics dashboard or notebook outside the app screen.

An approved (not yet deployed) opt-in GitHub Actions workflow
(`.github/workflows/observer-sync.yml`, documented in
[`supabase/observer-sync.md`](../supabase/observer-sync.md)) runs hourly on the
default branch. It reads the existing private Storage captures, runs the
TypeScript Observer projection, and persists results through the admin-only
ingestion functions. The dashboard surface is an owner-only
`public.observer_dashboard(p_days)` RPC gated by `insights_readers`, returning
UTC 7/30/90-day windows that include today, by playback end. Its intervals come
from the latest 15-minute `observer_snapshot` analysis run and are supported
strictly after each media's latest finalized archive cutoff (music and podcast
cutoffs are independent). Observer estimates are combined only under separate
labels and never pooled across archive runs or thresholds; the archive-only
`observer_insights` RPC keeps its unchanged scope.

## Source layout

| Path | Responsibility |
| --- | --- |
| `src/server.ts` | stdio entry; no logic beyond wiring |
| `src/mcp-server.ts` | `createMcpServer(spotify, options)` registers all tool modules (also used by tests) |
| `src/spotify.ts` | all Spotify HTTP: auth, scopes, retries, paging params, endpoint methods; re-exports `src/models/spotify.ts` types |
| `src/scopes.ts` | scope constants and `REQUESTED_SCOPES` |
| `src/models/` | `spotify.ts` API shapes, `curation.ts` normalized/analysis/flow/generation types and enums, `playlist.ts` tool-level results |
| `src/tools/` | MCP handlers: `legacy.ts` (original nine), `playlists.ts`, `library.ts`, `playback.ts`, `discovery.ts`, `curation.ts`, `shared.ts` |
| `src/services/` | `playlist-items.ts` (normalization), `playlist-analysis.ts`, `playlist-comparison.ts`, `playlist-flow.ts`, `playlist-generation.ts`, `playlist-creation.ts`, `playlist-listing.ts`, `playback.ts` (playback/device normalization), `playback-control.ts` (command validation) |
| `src/utils/` | `uri.ts` (URI/ID schemas, dedupe, chunk), `pagination.ts` (`collectPages`) |
| `src/auth/` | PKCE auth service (`spotify-auth-service.ts`), loopback listener, DPAPI `credential-store.ts`, `settings.ts`, `app-paths.ts`, `redact.ts` |
| `src/clients/` | `IMcpClientAdapter` implementations: `opencode-adapter.ts` (JSONC-safe edits, backup/rollback), `chatgpt-adapter.ts` (TOML-safe shared desktop/Codex config, backup/rollback), `generic-config.ts`, `mcp-handshake.ts` |
| `src/setup/`, `src/diagnostics.ts`, `src/cli.ts` | setup wizard server + UI, diagnostics, CLI entry (`mcp`, `setup`, `doctor`, `cleanup`, ...) |
| `scripts/build-exe.mjs`, `installer/`, `.github/workflows/` | Node SEA build, Inno Setup installer, tag-push Windows release workflow |
| `scripts/gitflow-sync-version.mjs`, `scripts/gitflow-hooks/`, `scripts/install-gitflow-hooks.mjs` | git-flow release version sync and hook installer |
| `worker/` | private Cloudflare Worker: `/mcp`, OAuth consent (`owner-oauth.ts`), enrollment/style (`connect-page.ts`), encrypted vault, hosted tool catalog |
| `supabase/` | private listening-analytics migrations and owner-run SQL; separate from the local MCP runtime |
| `src/tools/podcasts.ts`, `src/services/podcast-*.ts`, `src/models/podcast.ts` | podcast tools (8), see `mcp-tools.md` |
| `tests/` | `unit/`, `integration/` (in-memory MCP client + fake Spotify HTTP), `helpers/fake-spotify.ts` |

## Preserve these invariants

- Never expose Spotify client credentials, access tokens, refresh tokens, or
  authorization codes in MCP outputs or logs. The one refresh-token rotation
  notice goes only to stderr and does not print its value.
- MCP server stdout is protocol-only. Send diagnostics to stderr. The
  standalone authorization program may print bootstrap instructions to stdout.
- Playlist mutations operate on validated Spotify track or episode URIs
  returned by Spotify search or a prior read. Do not infer IDs from names or
  URLs. Liked Songs accepts track URIs only.
- A `dryRun: true` call must never send a Spotify mutation request (reads are
  fine).
- Read before changing when duplicates, positions or current contents matter.
  Prefer `add_unique_playlist_items` for ordinary additions; use remove,
  reorder or replacement only when the requested state is explicit.
- Respect batch limits: at most 100 playlist URIs and 40 Liked Songs URIs per
  call; 50 per Spotify page (100 for playlist items); search max 10.
- Never silently retry a non-idempotent mutation after an unknown outcome;
  playlist creation is attempted once.
- Do not depend on removed/deprecated Spotify data: recommendations, audio
  features/analysis, related artists, track `popularity`, `available_markets`.
  Never fabricate such data; report a limitation instead.
- Original nine tool names, input contracts and output fields are a
  compatibility contract (covered by `tests/integration/regression-legacy-tools.test.ts`).

## Environment and commands

New installs need no environment values: Client ID + redirect port live in
`%LOCALAPPDATA%\SpotifyCurator\settings.json` and the refresh token in the DPAPI
store (`SPOTIFY_CURATOR_DATA_DIR` overrides the folder). Legacy env installs
still work when `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, and
`SPOTIFY_REFRESH_TOKEN` are all set. `SPOTIFY_REDIRECT_URI`
defaults to `http://127.0.0.1:8888/callback`. Optional:
`SPOTIFY_DISABLED_TOOLS`. Keep `.env` local and untracked; `.env.example`
contains names only.

| Command | Purpose |
| --- | --- |
| `npm install` | install dependencies |
| `npm run auth` | local OAuth bootstrap; prints a refresh token to save in `.env` (re-run when scopes change) |
| `npm run dev` | run the server from TypeScript |
| `npm run typecheck` / `typecheck:tests` | strict TypeScript check of `src` / of `src`+`tests` |
| `npm test` | Vitest: unit, integration and regression tests (mocked Spotify, no network) |
| `npm run build` | compile `src` to `dist` |
| `npm run build:exe` | build `build/spotify-curator(.exe)` (esbuild + Node SEA); run `REQUIRE_STANDALONE=1 npm test` to include `tests/runtime` |
| `npm run setup` | run the setup wizard from source |
| `npm start` | run compiled `dist/server.js` |
| `npm run typecheck:worker` | strict TypeScript check of `worker/` |
| `npm run test:worker` | hosted Worker runtime tests (mocked Spotify) |
| `npm run bundle:worker` | Wrangler dry-run bundle for the Worker |
| `npm run gitflow:hooks` | install git-flow release version hooks |

Worker deployment is separate from the Windows release:
`npx wrangler deploy --config worker/wrangler.deploy.jsonc`. The deploy config
is ignored and owner-controlled; later code-only deploys keep existing secrets.

## Conventions and limitations

- Named interfaces with the `I` prefix, enums with the `E` prefix, `T` for
  type aliases; avoid inline object types for reusable contracts. Keep changes
  compatible with NodeNext ESM and strict TypeScript.
- Local MCP stack: native `fetch`, `@modelcontextprotocol/sdk`, Zod,
  `@decimalturn/toml-patch` for comment-preserving desktop config edits, and
  Vitest for tests. No database dependency.
- Access tokens are cached in memory per process. With PKCE credentials a rotated
  refresh token is persisted to the secure store (and re-read if another process
  rotated it first); with legacy env installs it is only reported to stderr.
- Development Mode: playlist contents are only readable for playlists the user
  owns or collaborates on; the app owner needs Premium. See `spotify-integration.md`.

## Decisions not to casually change

- Keep MCP transport on stdio for local use.
- Secrets only ever live in the per-user secure store (PKCE installs) or the
  legacy environment variables; never in client config files, `settings.json`,
  logs or MCP output. `SPOTIFY_CURATOR_PACKAGED=1` (set by the SEA launcher)
  disables `.env` loading from the working directory.
- Keep mutation controls at the MCP/Zod and Spotify-client boundaries; keep
  Spotify HTTP inside `SpotifyClient` and business logic in `src/services`.
- Do not turn the client into a generic Spotify SDK, add a data layer, or add
  an LLM provider.
- Curation tools stay deterministic: subjective inputs (scores, orders,
  candidates) come from the caller.
- Windows release publication is driven by pushing a `v*` tag; the
  `Windows installer` workflow builds the installer and creates/updates the
  GitHub release. CI intentionally runs no tests or type checks; run local
  checks before tagging.
- Git-flow release hooks sync `package.json`, the root `package-lock.json`
  versions, and `src/version.ts` to the release version and commit the bump.
  The plugin version in `plugins/spotify-curator/plugin.json` is independent.
  Keep `dev` at least as new as `main` before cutting a release.
- Keep hosted Worker deployment separate from the Windows installer. The
  consent page uses `CONNECT_PAGE_STYLE` and preselects all available
  permissions; the owner-key check and scope checks remain server-side.
