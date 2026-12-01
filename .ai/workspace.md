<!-- toolkit:sha256=c4ace445f1a90bd9320c4de0453d6286ee6b46130a640cd60f9042008cf1faf3 -->
# spotify-custom-mcp Workspace

## Purpose

This workspace contains one private, local-first TypeScript MCP server/plugin
for safely reading and changing Spotify playlist state from OpenCode and local
ChatGPT Desktop, plus a private single-owner Cloudflare Worker connector for
hosted ChatGPT. The Worker is deployed separately from the Windows installer
and shares the project's Spotify tool surface.

Shared context belongs in this root. Project-specific implementation detail belongs in the owning project's local index.
