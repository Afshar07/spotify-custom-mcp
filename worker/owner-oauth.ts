import { AuthorizationError, CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { createHash, timingSafeEqual } from 'node:crypto';
import { CONNECT_PAGE_STYLE } from './connect-page.js';

export const owner = 'owner';
export const ownerScope = 'spotify:read';
export const playlistWriteScope = 'spotify:playlist-write';
export const playlistManageScope = 'spotify:playlist-manage';
export const libraryReadScope = 'spotify:library-read';
export const libraryWriteScope = 'spotify:library-write';
export const playbackControlScope = 'spotify:playback-control';
export const isStrongKey = (key: string | undefined): key is string => !!key && /^[a-f0-9]{64}$/.test(key);
const hash = (value: string) => createHash('sha256').update(value).digest();
export const ownerGrant = (key: string) => hash(key).toString('hex');
export const verifyOwnerKey = (submitted: string, expected: string) =>
  timingSafeEqual(hash(submitted), hash(expected));
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

export function html(
  body: string,
  headers = new Headers(),
  style?: string,
  title?: string,
): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  // The form submits to this Worker, then redirects to the registered OAuth
  // callback. Some browsers apply form-action to that subsequent redirect.
  const nonce = style ? crypto.randomUUID().replace(/-/g, '') : '';
  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; frame-ancestors 'none'; base-uri 'none'${style ? `; style-src 'nonce-${nonce}'` : ''}`,
  );
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${title ? `<title>${escapeHtml(title)}</title>` : ''}${style ? `<style nonce="${nonce}">${style}</style>` : ''}</head><body>${body}</body></html>`,
    { headers },
  );
}

export async function ownerForm(request: Request, origin: string): Promise<URLSearchParams | Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
  }
  if (request.headers.get('Origin') !== origin) return new Response('Submit from the Worker page.', { status: 403 });
  const length = Number(request.headers.get('Content-Length'));
  if (!Number.isInteger(length) || length < 1 || length > 4096) return new Response(null, { status: 400 });
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    return new Response(null, { status: 415 });
  }
  return new URLSearchParams(await request.text());
}

function consentPermission(name: string, title: string, detail: string): string {
  return `<label class="perm">
    <span class="perm-copy"><strong>${title}</strong><span>${detail}</span></span>
    <input type="checkbox" name="${name}" value="yes" checked>
  </label>`;
}

export async function authorizeOwner(
  request: Request, oauth: OAuthHelpers, origin: string, key: string | undefined,
  playlistWrite: boolean, libraryRead: boolean, libraryWrite: boolean, playbackControl: boolean,
): Promise<Response> {
  if (!isStrongKey(key)) return new Response('Owner sign-in is unavailable.', { status: 503 });
  try {
    if (request.method === 'GET') {
      const auth = await oauth.parseAuthRequest(request);
      if (auth.codeChallengeMethod !== 'S256') return new Response('S256 PKCE is required.', { status: 400 });
      const details = await oauth.describeConsent(auth);
      const { headers, handle } = await oauth.beginConsent(auth);
      const permissions = [
        playlistWrite ? consentPermission('playlistWrite', 'Playlist edits', 'Add items to your unpublished Spotify playlists.') : '',
        playlistWrite ? consentPermission('playlistManage', 'Playlist management', 'Create and manage unpublished playlists, including removing or replacing tracks.') : '',
        libraryRead ? consentPermission('libraryRead', 'Library reads', 'Read saved tracks, podcasts, podcast listening progress and top items.') : '',
        libraryWrite ? consentPermission('libraryWrite', 'Library saves', 'Read your library and podcast progress, and save tracks or podcast episodes.') : '',
        playbackControl ? consentPermission('playbackControl', 'Playback control', 'Play, pause, skip, seek, volume, repeat, shuffle, transfer and queue. Requires Spotify Premium.') : '',
      ].filter(Boolean).join('');
      return html(`<div class="shell">
  <header class="brand">
    <span class="logo" aria-hidden="true"></span>
    <span>Spotify Curator</span>
    <span class="brand-tag">OAuth consent</span>
  </header>
  <main>
    <p class="eyebrow">Private worker authorization</p>
    <h1>Connect Spotify Curator</h1>
    <p class="lead">Authorize this client to read selected data from your Spotify account and refresh its access. Continue only if you initiated this connection and recognize the destination.</p>
    <section class="card">
      <p><span class="field-label">Client</span><br><strong>${escapeHtml(details.clientName)}</strong></p>
      <p>${details.clientDomain ? `Client domain: <strong>${escapeHtml(details.clientDomain)}</strong>.` : 'The client name is self-reported.'}</p>
      <p>Returns to: <strong>${escapeHtml(details.redirectHost)}</strong>. ${details.redirectIsLoopback ? 'This is an app on your computer.' : ''}</p>
    </section>
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}">
      <section class="card key-card">
        <label class="field-label" for="owner-key">Owner key</label>
        <input id="owner-key" type="password" name="key" autocomplete="off" maxlength="64" required>
        <p class="hint">Enter only <strong>OWNER_KEY</strong>. Never enter or share <strong>SPOTIFY_VAULT_KEY</strong>.</p>
      </section>
      ${permissions ? `<fieldset>
        <legend>Permissions</legend>
        <p class="hint">All permissions are preselected. Uncheck anything you do not want to grant.</p>
        <div class="perm-grid">${permissions}</div>
      </fieldset>` : ''}
      <div class="actions">
        <button type="submit" name="decision" value="approve">Approve</button>
        <button class="secondary" type="submit" name="decision" value="deny">Deny</button>
        <p class="notice">You can change permissions later by reconnecting.</p>
      </div>
    </form>
  </main>
  <footer class="footer">
    <span>Secrets stay encrypted in a private Durable Object.</span>
    <span>No Spotify credentials are stored in the browser.</span>
  </footer>
</div>`, headers, CONNECT_PAGE_STYLE, 'Connect Spotify Curator');
    }
    const form = await ownerForm(request, origin);
    if (form instanceof Response) return form;
    const handle = form.get('handle') ?? '';
    if (form.get('decision') === 'deny') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    if (form.get('decision') !== 'approve' || !verifyOwnerKey(form.get('key') ?? '', key)) {
      return new Response('Owner key rejected. Restart the connection to try again.', { status: 403 });
    }
    const scope = [ownerScope, 'offline_access'];
    const manage = playlistWrite && form.get('playlistManage') === 'yes';
    if (playlistWrite && (manage || form.get('playlistWrite') === 'yes')) scope.push(playlistWriteScope);
    if (manage) scope.push(playlistManageScope);
    const saveLibrary = libraryWrite && form.get('libraryWrite') === 'yes';
    if (libraryRead && (saveLibrary || form.get('libraryRead') === 'yes')) scope.push(libraryReadScope);
    if (saveLibrary) scope.push(libraryWriteScope);
    if (playbackControl && form.get('playbackControl') === 'yes') scope.push(playbackControlScope);
    const approved = await oauth.approveConsent(request, handle, { scope });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: owner,
      metadata: {},
      scope: approved.request.scope,
      props: ownerGrant(key),
    });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo && request.method === 'GET') {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      return new Response('OAuth request invalid or expired. Restart the connection.', { status: 400 });
    }
    throw error;
  }
}
