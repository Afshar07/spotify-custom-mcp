# Windows distribution

## Install (end users)

For v0.4 plugin migration, install the updated package over the current app,
then choose **Upgrade to plugin** in Setup. Sign-in remains in the per-user
data directory. The installer ships `plugin/` resources beside the executable.
See [plugin migration and optional history](plugin.md). This requires neither
new Spotify credentials nor an image-provider key; cover upload permission
may need one browser consent step.

1. Download `SpotifyCurator-Setup-<version>.exe` from the project's release/CI artifact and run it. It installs per user to `%LOCALAPPDATA%\Programs\SpotifyCurator`; no administrator rights are needed.
2. Spotify Curator Setup opens in your browser (also in Start menu → *Spotify Curator Setup*).
3. Create a free Spotify developer app (the wizard explains how), add `http://127.0.0.1:8888/callback` as its Redirect URI, add your Spotify account under *User management*, and paste the **Client ID** (no Client Secret is needed or stored).
4. Choose **Connect Spotify**, approve in the browser, then choose **OpenCode**, **ChatGPT Desktop**, or both and **Set up selected apps**. Registration succeeds only after the program starts and lists its tools.
5. Restart the selected AI app and ask: "Show me my Spotify playlists." For ChatGPT Desktop use a local chat and `/mcp` to check connected servers.

Upgrading: run a newer installer over the old one. Credentials and settings live in `%LOCALAPPDATA%\SpotifyCurator`, outside the install folder, so they are preserved. Uninstall asks whether to also remove the saved Spotify sign-in and the OpenCode and ChatGPT Desktop entries (`/REMOVEDATA=1` for silent uninstalls).

## Spotify restrictions that still apply

- Development Mode (per Spotify's Feb 2026 changes, from search summaries of Spotify's blog and migration guide): the app **owner needs Premium**, one Development Mode Client ID per developer, **up to 5 authorized users** per Client ID, reduced endpoint set. PKCE does not lift any of this. Friends other than the app owner must be added under *User management*; a 403 on connect means the account is not on that list.
- "Pre-authorized user" mode = a Client ID whose app already lists the user; "bring your own app" = the wizard walkthrough. Never share a Client Secret.

## Architecture decisions

- **Packaging:** Node.js Single Executable Application. `esbuild` bundles `src/cli.ts` to one CJS file, which is injected into a copy of `node.exe` (`scripts/build-exe.mjs`). One `spotify-curator.exe` serves both roles: `spotify-curator.exe mcp` (stdio MCP, never opens the wizard) and `spotify-curator.exe setup` (wizard). Rejected: bundling `node.exe` + loose JS (many files, path/working-directory fragility); `pkg`/`bun compile` (extra toolchains, MCP SDK compatibility untested). Tradeoff: ~85 MB installed. Tested on Linux with an empty `PATH` (`tests/runtime`), and by CI on Windows.
- **Setup UI:** a loopback-only local web wizard served by the same executable, opened in the default browser, instead of Tauri + Vue. Reason: it needs no Rust/WebView toolchain, is fully testable (headless Chromium) and shares one TypeScript codebase with the auth service. Protections: per-run secret cookie, Host/Origin checks, strict CSP. A Tauri shell can later wrap the same local API.
- **Credentials:** refresh token encrypted with Windows DPAPI (`CurrentUser`) via the built-in Windows PowerShell and stored in `%LOCALAPPDATA%\SpotifyCurator\credentials.bin`. Only non-secret data (Client ID, port) is in `settings.json`; nothing secret goes in OpenCode config. No background service: the MCP process reads the store itself and persists refresh-token rotation.
- **Signing:** the installer and exe are **unsigned**, so Windows SmartScreen will warn ("Windows protected your PC" → *More info* → *Run anyway*) until a code-signing certificate (OV/EV or Azure Trusted Signing) is added. Add a `signtool` step after `build:exe` and after `iscc` and update this file. Always publish `SHA256SUMS.txt`.

## Release checklist

- [ ] Bump `version` in `package.json` **and** `src/version.ts` (a test enforces they match).
- [ ] `npm run typecheck && npm run typecheck:tests && npm test` green locally. CI does not run tests or type checks.
- [ ] Commit and push the version bump.
- [ ] Protect `v*` tags so only release owners can publish them.
- [ ] Push an annotated version tag whose name is `v` + the `package.json` version, for example `git push origin v0.7.2`.
- [ ] The `Windows installer` workflow builds the executable and installer, creates the GitHub release if it does not exist, and attaches the installer and checksums. Builds run only on `v*` tag pushes.
- [ ] Verify the release assets and `SHA256SUMS.txt`; scan for secrets (only the executable and plugin resources are packaged).
- [ ] Run the manual acceptance on a clean Windows 11 VM (below); if it fails, delete the release, fix, and push a new version tag.
- [ ] If signing is required, replace the CI-built assets with signed ones before announcing; signing is not automated.

## Git-flow release hook

Run `npm run gitflow:hooks` once per clone. It installs two hooks into git-flow's
configured hooks directory:

- `post-flow-release-start` updates `package.json`, `package-lock.json`, and
  `src/version.ts` to the release version and commits the bump on the release
  branch.
- `pre-flow-release-finish` applies or verifies the same version before the tag
  is created, so the tag and package version cannot drift.

The hook uses the version supplied to `git flow release start <version>`; it
does not choose major/minor/patch. The plugin version in
`plugins/spotify-curator/plugin.json` is independent and is not bumped by this
hook.

The release branch is cut from `dev`. Keep `dev` at least as new as `main`
before starting a release, and fast-forward `dev` to `main` after a release.

## Manual acceptance (clean Windows 11, no Node/Git) — status: NOT YET RUN

- [ ] **A OpenCode:** install → connect → select OpenCode → open OpenCode → tools listed → list playlists → `generate_playlist` with `dryRun: true` creates nothing.
- [ ] **B ChatGPT Desktop:** install → connect → select ChatGPT Desktop → restart ChatGPT → `/mcp` in a local chat → tools listed → read-only search → confirm write approvals. Registration and STDIO checks are automated; desktop UI acceptance remains manual. See `docs/chatgpt-desktop.md`.
- [ ] **C Repair:** edit/delete the `spotify-curator` entry in `~/.config/opencode/opencode.json(c)` → open Setup → Test connection shows the problem → Repair → Test passes.
- [ ] **D Upgrade:** install N-1, connect, install N → still connected, OpenCode entry intact.
- [ ] Confirm no console window flashes when OpenCode starts the MCP, and that `~/.config/opencode` is the file OpenCode actually reads on Windows (see `.ai/opencode-integration.md`).
