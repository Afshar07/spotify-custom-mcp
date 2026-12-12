<!-- toolkit:sha256=1e3ba6362963ea05d1303491cc02c1586ccc2d99ec51ed9bfb9924adfee1a388 -->
# .ai/ - Project Context for AI Agents

At workspace-router step 3, select one route below; defer its documents until
step 7, then follow the route exactly in order.

## Product direction

`vision.md` is the canonical long-term vision: an adaptive, LLM-independent
Spotify listening engine. Read it before roadmap or cross-component architecture
work. The current MCP/Worker/observer are integration and observation
foundations, not the recommendation engine itself.

## Files

| File | Read when you're... |
| --- | --- |
| `vision.md` | planning the adaptive listening engine, roadmap, or cross-component architecture |
| `future-work.md` | planning not-yet-started engine milestones, including session-aware preference adaptation |
| `project-overview.md` | changing any project behavior or needing the architecture, setup, and invariants |
| `mcp-tools.md` | adding or changing an MCP tool, its schema, output, or safety behavior |
| `spotify-integration.md` | changing Spotify requests, OAuth, token handling, paging, or playlist mutations |
| `opencode-integration.md` | changing local OpenCode MCP setup or runtime behavior |
| `../docs/windows-distribution.md` | changing the installer, packaging, release or acceptance process |
| `../docs/plugin.md` | changing plugin packaging, migration, default covers or optional local music history |
| `../docs/chatgpt-desktop.md` | touching local ChatGPT Desktop registration, verification, or manual acceptance |
| `../worker/README.md` | changing the hosted Worker, OAuth consent, Worker tool catalog, or deploy process |
| `../supabase/README.md` | querying or changing private listening analytics, ingestion, or the Observer History read API |
| `../supabase/observer-sync.md` | changing the hourly observer-sync workflow, dashboard RPC, or its supported intervals |
| `ongoing/README.md` | continuing an in-progress task; read only the matching task document |

## Rules

- This folder is the local source of truth for AI task context in `spotify-custom-mcp`.
- Keep file descriptions and task routes updated when project-specific decisions or boundaries change.
- Read only the files selected by the applicable task route or an exact user-named file.

## Task routes

- Plugin, migration, cover or imported-history change: `project-overview.md` → `../docs/plugin.md` → applicable MCP/Spotify or packaging route → source.

- Vision, roadmap or adaptive-engine architecture: `vision.md` → `project-overview.md` → applicable implementation route.
- Planned engine milestone (not yet started): `future-work.md` → `vision.md` → the relevant experiment README → source.
- Continuing in-progress work: `ongoing/README.md` → only the matching task document → source.
- General implementation: `project-overview.md` → source.
- MCP tool or response change: `project-overview.md` → `mcp-tools.md` → `spotify-integration.md` → `src/tools/*` → `src/services/*` → `src/spotify.ts`.
- Spotify API, authentication, or mutation change: `project-overview.md` → `spotify-integration.md` → `src/config.ts` / `src/scopes.ts` / `src/authorize.ts` / `src/spotify.ts`.
- OpenCode setup change: `project-overview.md` → `opencode-integration.md` → `opencode.example.jsonc` → `README.md`.
- ChatGPT Desktop setup change: `project-overview.md` → `../docs/chatgpt-desktop.md` → `../docs/windows-distribution.md` → `src/clients/chatgpt-adapter.ts` / `src/setup/` / `src/cli.ts`.
- Installer, packaging, release or setup wizard change: `project-overview.md` → `../docs/windows-distribution.md` → `.github/workflows/windows-installer.yml` / `scripts/build-exe.mjs` / `installer/` / `scripts/gitflow-*` / `src/setup/` / `src/clients/`.
- Hosted Worker, OAuth consent or Worker deploy change: `project-overview.md` → `../worker/README.md` → `worker/index.ts` / `worker/owner-oauth.ts` / `worker/connect-page.ts` / `worker/wrangler.jsonc`.
- Private listening analytics or Observer History data: `project-overview.md` → `../supabase/README.md` → the relevant SQL query or migration in `../supabase/`. For unfinished analytics work, also follow the matching ongoing route.
- Observer sync workflow or dashboard change: `project-overview.md` → `../supabase/observer-sync.md` → `.github/workflows/observer-sync.yml` and the TypeScript projection / dashboard migration in `../supabase/`.
- Git-flow release tooling change: `project-overview.md` → `../docs/windows-distribution.md` → `scripts/gitflow-sync-version.mjs` / `scripts/gitflow-hooks/` / `scripts/install-gitflow-hooks.mjs`.
- Route format: `README.md` (this file) → optional domain context → source. Inspect an exact user-named source file first.
