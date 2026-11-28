# Private remote MCP proof of concept

This Worker is separate from the local Spotify MCP. It has no Spotify
credentials, APIs, or data. The only application state is one replaceable
test string.

## Connect in ChatGPT on desktop web

1. In **Plugins**, select **+ → Add custom MCP server**. If your account shows
   the legacy interface instead, use **Settings → Apps → Create**. If **Create**
   is hidden and **Developer mode** is available in **Apps → Advanced settings**,
   enable it and return to **Apps**.
2. Name it **Private MCP POC**. Under **Connection**, enter
   `https://spotify-private-mcp-poc.mr-afshar.workers.dev/mcp`.
   Choose **OAuth** (not **No authentication**). Leave optional client ID and
   secret fields blank: the Worker supports OAuth discovery with Client ID
   Metadata Documents and Dynamic Client Registration.
3. Acknowledge the warning and choose **Create as a plugin** (legacy: **Scan
   Tools**, then **Create**). When sent to the Worker’s authorization page,
   verify the hostname matches the endpoint above and the callback is the one
   for the ChatGPT connection you just started. Enter only the value after
   `OWNER_KEY=` from the local, ignored `.env.production` file, then select
   **Approve**. Never paste it into ChatGPT, client configuration, or a message.
4. Review the discovered tools and finish setup. In a new chat, select the
   plugin/app for the message (the attachment/tools menu or an `@` mention,
   depending on the UI).

### Account acceptance

- Confirm setup and OAuth complete, or note the step and exact error.
- Ask it to call `get_server_info` and `echo_message` with `hello-poc`.
  Check the actual tool calls, not just the assistant’s text.
- Ask it to call `set_test_value` with `chatgpt-write-ok`. Approve the write
  if prompted, then call `get_server_info` and check `testValue`.
- Start a new desktop-web chat and check whether the same connection is
  selectable and usable without reconnecting. This is separate from whether
  the app must be selected again for the new message.
- On Android, using the same account, check separately if the app is
  selectable and if an actual read call works. OpenAI currently documents
  that custom MCP servers are not directly available on mobile; record what
  the account actually does.

## Local and deployed smoke test

Use Node.js 24+ in this directory:

```sh
npm ci
npm run typecheck
npm run bundle
# Create this only if .dev.vars does not already exist.
(umask 077; set -C; printf 'OWNER_KEY=%s\n' "$(openssl rand -hex 32)" > .dev.vars)
npm run dev
```

In another terminal:

```sh
node --env-file=.dev.vars scripts/smoke.mjs
MCP_URL=https://spotify-private-mcp-poc.mr-afshar.workers.dev/mcp \
  node --env-file=.env.production scripts/smoke.mjs
```

The smoke test performs OAuth and real MCP calls, **overwrites the single
test value**, and reads it on a fresh connection. It does not log secrets.

For [Codex](https://developers.openai.com/codex/mcp), run
`codex mcp add private-mcp-poc --url <endpoint>` and, if not already prompted
to authenticate, `codex mcp login private-mcp-poc`. For
[OpenCode v2](https://opencode.ai/docs/mcp-servers/), run
`opencode mcp add private-mcp-poc --global --url <endpoint>`, then choose the
server from `/mcps` to sign in. Approve the expected loopback callback only
when you initiated it from your own local client.

## Cloudflare setup and security

- One Worker, one Workers KV namespace for OAuth, and one SQLite-backed
  Durable Object for immediate read-after-write of the test value. No paid
  add-ons, identity provider, custom domain, or tunnel is required.
- The checked-in `wrangler.jsonc` is for local development. For a new
  deployment, sign in with `npx wrangler login`, verify the account uses
  Workers Free, then run `npx wrangler kv namespace create OAUTH_KV
  --update-config=false` once. Copy `wrangler.jsonc` to `wrangler.deploy.jsonc`
  and replace the local origin with the intended HTTPS `workers.dev` origin
  (no trailing slash) and `local-only` with the namespace ID. Generate a
  separate `OWNER_KEY` with `openssl rand -hex 32` into a mode-0600
  `.env.production` file in `OWNER_KEY=<value>` format, without printing the
  key. Deploy with `npx wrangler deploy --config wrangler.deploy.jsonc
  --secrets-file .env.production`. Do not provision another namespace on
  redeploy. The local and production keys/configs are separate.
- Only someone with the owner key can approve a grant. Discovery and client
  registration are intentionally public; neither exposes tools or grants
  access. The approval page uses browser-bound consent, a same-origin POST,
  and authorization code with S256 PKCE. The Worker accepts only valid
  resource-bound tokens with the owner grant and `mcp:use` scope. Access
  tokens last one hour; refresh grants expire after 30 days and refresh
  tokens rotate. Replacing the owner key blocks old grants from using tools;
  reconnect clients after rotating it. Never reuse this key elsewhere.
- To decommission, remove the test connection from your clients, delete this
  Worker with `npx wrangler delete --config wrangler.deploy.jsonc`, and delete
  its dedicated KV namespace by ID. Deleting the Worker also removes its
  Durable Object storage. Do not delete any other Worker or namespace.

## Research

- [Cloudflare MCP transport](https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/),
  [authorization](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/),
  and the [supported one-Worker OAuth provider](https://github.com/cloudflare/workers-oauth-provider#one-worker-oauthprovider).
- [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http):
  a stateless endpoint can answer POST with JSON and decline optional SSE
  GET requests with `405`. No deprecated HTTP+SSE endpoint is exposed.
- [OpenAI custom MCP setup and eligibility](https://help.openai.com/en/articles/12584461-chatgpt-business-enterprise-and-edu-connectors-in-chatgpt):
  this proof of concept tests the interface visible on the actual account;
  documentation alone cannot establish Plus entitlement or write support.
- [Workers Free limits](https://developers.cloudflare.com/workers/platform/limits/)
  include 100,000 requests/day and 10 ms CPU/request. OAuth also uses
  [KV Free quotas](https://developers.cloudflare.com/kv/platform/limits/)
  (100,000 reads/day, 1,000 writes/day); the test value uses
  [SQLite Durable Object Free quotas](https://developers.cloudflare.com/durable-objects/platform/pricing/),
  including 100,000 requests/day and 100,000 rows written/day.
