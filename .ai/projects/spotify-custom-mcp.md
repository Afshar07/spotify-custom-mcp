<!-- toolkit:sha256=99cd2d41c6d6bdfd0f678e5912ede9d491ddae5df75a650944a829801e8d7c4e -->
# spotify-custom-mcp

## Scope

Private local-first utility that exposes selected Spotify Web API operations as
MCP tools for OpenCode and local ChatGPT Desktop, plus a private single-owner
Cloudflare Worker connector for hosted ChatGPT. The local server is stdio-only;
the Worker is a separate private deployment. It has no database, multi-user
service, or public SaaS boundary.

## Ownership boundaries

- This project owns its implementation details and local conventions.
- Cross-project contracts belong in shared workspace context.
- Preserve Spotify playlist state and credential secrecy over convenience or
  additional abstraction.
- The Worker's canonical origin, deploy config, KV/Durable Object bindings, and
  secrets are owner-controlled and untracked; never commit them.
