export interface IConnectPageOptions {
  write: boolean;
  libraryRead: boolean;
  libraryWrite: boolean;
  playbackControl: boolean;
}

export const CONNECT_PAGE_STYLE = `
:root {
  color-scheme: dark;
  --bg: #070908;
  --panel: rgba(255, 255, 255, 0.045);
  --panel-strong: rgba(255, 255, 255, 0.075);
  --line: rgba(255, 255, 255, 0.13);
  --text: #f5f7f4;
  --muted: #a8b0ab;
  --green: #1ed760;
  --green-dark: #0f8a3d;
  --radius: 18px;
}
* { box-sizing: border-box; }
html { min-height: 100%; }
body {
  margin: 0;
  min-height: 100vh;
  color: var(--text);
  background:
    radial-gradient(900px 520px at 12% -10%, rgba(30, 215, 96, 0.16), transparent 62%),
    radial-gradient(720px 460px at 100% 0%, rgba(70, 120, 255, 0.10), transparent 58%),
    var(--bg);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  line-height: 1.5;
}
.shell {
  width: min(920px, 100%);
  margin: 0 auto;
  padding: clamp(20px, 4vw, 48px) clamp(16px, 4vw, 40px) 40px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 700;
  letter-spacing: -0.01em;
  margin-bottom: clamp(28px, 5vw, 48px);
}
.logo {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: var(--green);
  box-shadow: 0 0 0 6px rgba(30, 215, 96, 0.12);
  position: relative;
  flex: none;
}
.logo::after {
  content: "";
  position: absolute;
  inset: 9px 8px;
  border-top: 2px solid #071009;
  border-radius: 50%;
  transform: rotate(-9deg);
  box-shadow: 0 4px 0 -1px #071009, 0 8px 0 -2px #071009;
}
.brand-tag {
  margin-left: auto;
  font-size: 0.72rem;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--muted);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 5px 10px;
}
.eyebrow {
  margin: 0 0 8px;
  color: var(--green);
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}
h1 {
  margin: 0 0 14px;
  font-size: clamp(1.9rem, 5.2vw, 3rem);
  line-height: 1.06;
  letter-spacing: -0.045em;
}
.lead {
  margin: 0 0 clamp(24px, 4vw, 34px);
  max-width: 62ch;
  color: var(--muted);
  font-size: clamp(0.98rem, 1.7vw, 1.08rem);
}
.card {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: clamp(16px, 3vw, 24px);
}
.card p { margin: 0 0 8px; }
.card p:last-child { margin-bottom: 0; }
form { display: grid; gap: 16px; }
.key-card { display: grid; gap: 8px; }
.field-label {
  font-size: 0.85rem;
  font-weight: 700;
  letter-spacing: 0.02em;
}
input[type="password"] {
  width: 100%;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: rgba(0, 0, 0, 0.35);
  color: var(--text);
  padding: 14px 16px;
  font: inherit;
  font-size: 1rem;
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
input[type="password"]:focus-visible {
  border-color: var(--green);
  box-shadow: 0 0 0 3px rgba(30, 215, 96, 0.22);
}
.hint {
  margin: 0;
  color: var(--muted);
  font-size: 0.82rem;
}
fieldset {
  margin: 0;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
  padding: clamp(16px, 3vw, 24px);
}
legend {
  padding: 0 8px;
  font-size: 0.85rem;
  font-weight: 700;
}
.perm-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-top: 12px;
}
.perm {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.025);
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease, transform 140ms ease;
}
.perm:hover { background: var(--panel-strong); transform: translateY(-1px); }
.perm:has(input:checked) {
  border-color: rgba(30, 215, 96, 0.45);
  background: rgba(30, 215, 96, 0.07);
}
.perm-copy { display: grid; gap: 2px; min-width: 0; flex: 1; }
.perm-copy strong { font-size: 0.94rem; }
.perm-copy span { color: var(--muted); font-size: 0.8rem; }
.perm input[type="checkbox"] {
  appearance: none;
  width: 46px;
  height: 26px;
  margin: 0;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.12);
  position: relative;
  flex: none;
  cursor: pointer;
  transition: background 160ms ease, border-color 160ms ease;
}
.perm input[type="checkbox"]::after {
  content: "";
  position: absolute;
  top: 3px;
  left: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #dfe7e2;
  transition: transform 160ms ease, background 160ms ease;
}
.perm input[type="checkbox"]:checked {
  background: var(--green);
  border-color: var(--green);
}
.perm input[type="checkbox"]:checked::after {
  transform: translateX(20px);
  background: #071009;
}
.perm input[type="checkbox"]:focus-visible {
  outline: 2px solid var(--green);
  outline-offset: 3px;
}
.actions { display: grid; gap: 12px; }
button {
  appearance: none;
  border: 0;
  border-radius: 999px;
  padding: 15px 22px;
  width: 100%;
  background: linear-gradient(180deg, #2eea73, var(--green));
  color: #04130a;
  font: inherit;
  font-weight: 800;
  font-size: 1rem;
  cursor: pointer;
  box-shadow: 0 10px 30px rgba(30, 215, 96, 0.18);
  transition: transform 140ms ease, box-shadow 140ms ease, filter 140ms ease;
}
button:hover { transform: translateY(-1px); filter: brightness(1.04); }
button:active { transform: translateY(0); }
button:focus-visible { outline: 2px solid #fff; outline-offset: 3px; }
button.secondary {
  background: var(--panel-strong);
  color: var(--text);
  border: 1px solid var(--line);
  box-shadow: none;
}
button.secondary:hover { filter: none; background: rgba(255, 255, 255, 0.10); }
.notice {
  margin: 0;
  color: var(--muted);
  font-size: 0.8rem;
  text-align: center;
}
.notice strong { color: var(--text); }
.footer {
  margin-top: 28px;
  color: var(--muted);
  font-size: 0.78rem;
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
}
@media (max-width: 560px) {
  .brand-tag { display: none; }
  .perm-grid { grid-template-columns: 1fr; }
  .perm { align-items: flex-start; }
  .perm input[type="checkbox"] { margin-top: 2px; }
  .lead { margin-bottom: 22px; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; }
}
`;

function permission(
  name: string,
  title: string,
  detail: string,
): string {
  return `<label class="perm">
    <span class="perm-copy"><strong>${title}</strong><span>${detail}</span></span>
    <input type="checkbox" name="${name}" value="yes" checked>
  </label>`;
}

export function renderConnectPage(options: IConnectPageOptions): string {
  return `<div class="shell">
  <header class="brand">
    <span class="logo" aria-hidden="true"></span>
    <span>Spotify Curator</span>
    <span class="brand-tag">Owner setup</span>
  </header>
  <main>
    <p class="eyebrow">Private worker enrollment</p>
    <h1>Connect your Spotify account</h1>
    <p class="lead">Authorize this Worker to read selected Spotify data. Spotify enrollment and MCP client authorization are separate steps, and Spotify will still ask you to approve the permissions below.</p>
    <form method="post" action="/spotify/connect">
      <section class="card key-card">
        <label class="field-label" for="owner-key">Owner key</label>
        <input id="owner-key" type="password" name="key" autocomplete="off" maxlength="64" required>
        <p class="hint">Enter only <strong>OWNER_KEY</strong>. Never enter or share <strong>SPOTIFY_VAULT_KEY</strong>.</p>
      </section>
      <fieldset>
        <legend>Permissions</legend>
        <p class="hint">All permissions are preselected. Uncheck anything you do not want to grant.</p>
        <div class="perm-grid">
          ${options.write ? permission('playlistWrite', 'Playlist edits', 'Add items to your unpublished playlists.') : ''}
          ${options.write ? permission('playlistCover', 'Cover uploads', 'Also allows JPEG cover uploads on those playlists.') : ''}
          ${options.libraryRead ? permission('libraryRead', 'Library reads', 'Read saved tracks, podcasts, podcast listening progress and top items.') : ''}
          ${options.libraryWrite ? permission('libraryWrite', 'Library saves', 'Read your library and podcast listening progress, and save tracks or episodes.') : ''}
          ${options.playbackControl ? permission('playbackControl', 'Playback control', 'Play, pause, skip, seek, volume, repeat, shuffle, transfer and queue. Requires Spotify Premium.') : ''}
        </div>
      </fieldset>
      <div class="actions">
        <button type="submit">Continue to Spotify</button>
        <p class="notice">You can change this later by enrolling again from <strong>/spotify/connect</strong>.</p>
      </div>
    </form>
  </main>
  <footer class="footer">
    <span>Secrets stay encrypted in a private Durable Object.</span>
    <span>No Spotify credentials are stored in the browser.</span>
  </footer>
</div>`;
}
