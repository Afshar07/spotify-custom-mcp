<!-- toolkit:sha256=87f01ec352f09ebf9f36c7b090fcf3d2369d77bc3e808f68a4be2164367ab387 -->
# spotify-custom-mcp

## Scope

Private local-first utility that exposes selected Spotify Web API operations as
MCP tools for OpenCode and local ChatGPT Desktop, plus a private single-owner
Cloudflare Worker connector for hosted ChatGPT. The local server is stdio-only;
the Worker is a separate private deployment. It has no database, multi-user
service, or public SaaS boundary.

The long-term Adaptive Spotify Listening Engine is documented in
`.ai/vision.md`. This project currently owns the Spotify integration surface
(local MCP/plugin and hosted Worker) and the local Android observation prototype
under `experiments/spotify-session-observer/`.

## Ownership boundaries

- This project owns its implementation details and local conventions.
- Cross-project contracts belong in shared workspace context.
- Preserve Spotify playlist state and credential secrecy over convenience or
  additional abstraction.
- The Worker's canonical origin, deploy config, KV/Durable Object bindings, and
  secrets are owner-controlled and untracked; never commit them.
