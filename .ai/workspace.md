<!-- toolkit:sha256=e3116c46f7da69948e393852233213d34a07ad1b9f8a5fd41f7d52570acb9be8 -->
# spotify-custom-mcp Workspace

## Purpose

This workspace contains the foundation for the Adaptive Spotify Listening
Engine (`.ai/vision.md`): a private, local-first TypeScript MCP server/plugin
for Spotify integration from OpenCode and local ChatGPT Desktop, a private
single-owner Cloudflare Worker connector for hosted ChatGPT, and a local Kotlin
playback-observer prototype. The long-term engine is deterministic and
LLM-independent; the Worker is deployed separately from the Windows installer.

Shared context belongs in this root. Project-specific implementation detail belongs in the owning project's local index.
