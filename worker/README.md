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
