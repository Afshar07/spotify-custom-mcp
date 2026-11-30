# Spotify integration

## Responsibility split

`src/config.ts` loads environment configuration. `src/scopes.ts` defines the
OAuth scopes. `src/auth/spotify-auth-service.ts` performs Authorization Code + PKCE (S256, random
`state`, loopback listener on `127.0.0.1:<port>/callback`, default 8888, no client
secret) for new installs and supplies tokens to `SpotifyClient` through
`ITokenProvider`. `src/authorize.ts` is the legacy Client-Secret bootstrap. `src/spotify.ts` holds the in-memory token cache and makes all
Spotify Web API calls: endpoint details, URI encoding, status handling,
retries, scope checks and batch assertions stay there.

## Authentication flow

PKCE flow (setup wizard / `spotify-curator connect`): user-supplied Client ID, redirect
`http://127.0.0.1:8888/callback` registered in the user's Spotify app; code exchange
sends `client_id` + `code_verifier`; refresh sends `client_id` only. The connect step
refuses to save if scopes are missing or `/me` returns 403 (Development Mode user not
allowlisted). Errors are `AuthError`s with friendly messages. Spotify facts here come
from search summaries of Spotify docs (primary pages were unreachable at build time);
re-verify against developer.spotify.com when touching this.

Legacy: `npm run auth` starts a temporary callback server at `SPOTIFY_REDIRECT_URI`
(host must be `127.0.0.1`), creates a random state, requests `REQUESTED_SCOPES`,
exchanges the code, and prints the refresh token for `.env`.

Scopes: `playlist-modify-public`, `playlist-modify-private`,
`playlist-read-private`, `playlist-read-collaborative`, `user-library-read`,
`user-library-modify`, `user-top-read`, `user-read-recently-played`,
`user-read-playback-state`, `user-read-currently-playing`, `user-read-playback-position`,
`user-modify-playback-state`, `ugc-image-upload`.
Changing this list requires users to re-run `npm run auth` (or reconnect in
Setup) when an older grant lacks a tool's required scopes.

For MCP calls `SpotifyClient` refreshes an access token on demand, caches it
until 30 s before expiry, and records the `scope` string Spotify returns. A
request that declares `scopes: { allOf | anyOf }` fails with `SpotifyScopeError`
(before sending) when a scope is known to be missing. The original nine tools
declare no scopes, to stay compatible with older refresh tokens.

## Request handling

v0.4 additionally requests `ugc-image-upload` for `PUT /playlists/{id}/images`
(base64 JPEG body, `image/jpeg`, at most 256 KB encoded, success HTTP 202).
Old refresh tokens remain usable for non-cover operations; browser consent
with the existing Client ID grants the additional scope. The shared request
transport sends image bodies verbatim rather than JSON-stringifying them.

- Timeout 15 s per request (`AbortSignal.timeout`).
- 401: clear token, refresh and retry once.
- 429: wait `Retry-After` (min 1 s) and retry up to 3 times; stop with a
  `SpotifyApiError(429)` if the wait exceeds 30 s. Retrying 429 is safe for
  mutations because the request was not applied.
- 5xx and network errors/timeouts: GET is retried up to 2 times. Mutations are
  never retried; the error states the outcome is unknown.
- 403 messages mention missing scope or Development Mode access.
- Do not log token-bearing requests or Spotify response bodies.

## Endpoints used (Development Mode, February 2026 API)

`GET /search` (limit ≤ 10), `GET /tracks/{id}`, `GET /me`, `GET /me/playlists`,
`POST /me/playlists`, `GET|PUT /playlists/{id}` (metadata/update),
`GET|POST|PUT|DELETE /playlists/{id}/items`, `GET /me/top/{tracks|artists}`,
`GET /me/player/recently-played`, `GET /me/tracks`,
`GET /me/library/contains`, `PUT /me/library`, `GET /artists/{id}/albums`,
`GET /albums/{id}/tracks`, `GET /me/player` (`additional_types=track,episode`),
`GET /me/player/currently-playing`, `GET /me/player/queue`,
`GET /me/player/devices`; playback control: `PUT /me/player/play|pause|seek|volume|repeat|shuffle`,
`POST /me/player/next|previous|queue`, `PUT /me/player` (transfer).

Podcast endpoints: `GET /search?type=show|episode`, `GET /shows/{id}`,
`GET /shows/{id}/episodes`, `GET /me/episodes`, `GET /me/shows`,
`GET /me/library/contains`, `PUT /me/library` (episode URIs, ≤ 40).
Verified against Spotify's February 2026 changelog: removed `GET /shows`,
`GET /episodes`, `PUT|DELETE /me/{shows,episodes}`, `GET /me/{shows,episodes}/contains`
(never used). Show `publisher`/`available_markets` are deprecated, so
publisher may be missing. Podcast listening progress needs a user grant with
`user-read-playback-position` to populate `resume_point` on show episode pages.
Saved-show discovery reads `GET /me/shows` with `user-library-read`. Resume
points contain no listening dates.

Not used: `POST /users/{id}/playlists`, `/playlists/{id}/tracks`, batch
`GET /tracks|artists|albums`, Recommendations, Audio Features/Analysis,
Related Artists, browse endpoints.

## API behavior that matters

- Playlist reads accept 1–100 per page; `all=true` pages via `collectPages`
  (bounded at 11,000 items). Other lists use ≤ 50 per page.
- Playlist objects use `items` (not `tracks`) for the count reference and each
  playlist item uses `item` (legacy `track` is tolerated). Items can be `null`
  (removed/unavailable), local files or episodes; normalization reports them.
- In Development Mode, playlist contents are readable only for playlists the
  user owns or collaborates on; others return metadata only (403 on `/items`).
- The app owner needs Premium; new Development Mode apps have a small authorized
  user cap. Existing apps were granted a postponement of some changes, so do
  not assume identical behavior.
- Track `popularity` / `available_markets` and artist `followers` / `popularity`
  are not returned; never depend on them.
- Playlist add, remove, replace are capped at 100 URIs per request; Liked Songs
  calls at 40. Snapshots: `expectedSnapshotId` is a pre-write read check;
  remove and reorder also pass `snapshot_id` to Spotify's native guard.
- `recently-played`: `after` and `before` are mutually exclusive Unix-ms cursors
  and Spotify exposes only a short history.
- Playback reads: `/me/player` and `/me/player/currently-playing` return 204 when
  nothing is active; `/me/player/queue` returns 404 when no device is active;
  `/me/player/devices` returns an empty `devices` array. Normalization sends
  `additional_types=track,episode` and returns compact item summaries, so a
  track/episode mix is safe. Queue requires both playback scopes; the other
  reads need only `user-read-playback-state`, except currently-playing, which
  needs only `user-read-currently-playing`.
- Playback control requires Premium and `user-modify-playback-state`; commands are
  `PUT` (idempotent) or `POST` (skip/queue, never retried after an unknown
  outcome). No active device returns 404; restricted devices and non-Premium
  accounts return 403. Playback control does not use a snapshot or dry run.

## Error and state safety

Spotify errors become `Error` messages (`SpotifyApiError` carries `status` and the retry delay on HTTP 429).
Low-level mutations do not prevent duplicates, and a successful snapshot does
not prove a prior read is still current. Preserve snapshot checks when a
decision depends on current playlist state.

The hosted Worker uses its existing encrypted credential vault for a separate
owner-approved Spotify re-enrollment for playlist management, optional cover
uploads, and library access. It requests `playlist-modify-private` for
playlist writes and checks Spotify's playlist owner and `public: false` before
modifying an existing playlist. Library enrollment requests `user-library-read`,
`user-top-read`, and `user-read-playback-position`. Saves also require
`user-library-modify`. Hosted write requests
never replay automatically after an upstream response or transport failure.
Read enrollment also requests `user-read-playback-state` and
`user-read-currently-playing`; the four playback read tools are part of the
default read grant and fail with a re-enrollment message until the stored grant
has those scopes. Playback control is opt-in at both layers: the Spotify
enrollment checkbox adds `user-modify-playback-state`, and the MCP approval
`spotify:playback-control` must be selected before `control_playback` is
discovered or callable. [Hosted rollout](../worker/README.md)
