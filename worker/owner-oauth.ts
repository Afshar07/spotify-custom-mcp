import { AuthorizationError, CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { createHash, timingSafeEqual } from 'node:crypto';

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

export function html(body: string, headers = new Headers(), style?: string): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  // The form submits to this Worker, then redirects to the registered OAuth
  // callback. Some browsers apply form-action to that subsequent redirect.
  const nonce = style ? crypto.randomUUID().replace(/-/g, '') : '';
  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; frame-ancestors 'none'; base-uri 'none'${style ? `; style-src 'nonce-${nonce}'` : ''}`,
  );
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${style ? `<style nonce="${nonce}">${style}</style>` : ''}</head><body>${body}</body></html>`,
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
      return html(`<title>Connect Spotify Curator</title><h1>Connect Spotify Curator</h1>
        <p>Client: <strong>${escapeHtml(details.clientName)}</strong>.
        ${details.clientDomain ? `Client domain: <strong>${escapeHtml(details.clientDomain)}</strong>.` : 'The client name is self-reported.'}</p>
        <p>Returns to: <strong>${escapeHtml(details.redirectHost)}</strong>.
        ${details.redirectIsLoopback ? 'This is an app on your computer.' : ''}</p>
        <p>Authorize this client to read selected data from your Spotify account and refresh its access.
        Continue only if you initiated this connection and recognize the destination.</p>
        <form method="post" action="/authorize">
          <input type="hidden" name="handle" value="${escapeHtml(handle)}">
          <label>Owner key <input type="password" name="key" autocomplete="off" maxlength="64"></label>
          ${playlistWrite ? '<label><input type="checkbox" name="playlistWrite" value="yes"> Allow this client to add items to my unpublished Spotify playlists</label><label><input type="checkbox" name="playlistManage" value="yes"> Allow this client to create and manage my unpublished playlists, including removing or replacing their tracks</label>' : ''}
          ${libraryRead ? '<label><input type="checkbox" name="libraryRead" value="yes"> Allow this client to read my saved tracks, podcasts, podcast listening progress and top items</label>' : ''}
          ${libraryWrite ? '<label><input type="checkbox" name="libraryWrite" value="yes"> Allow this client to read my library and podcast listening progress and save tracks and podcast episodes</label>' : ''}
          ${playbackControl ? '<label><input type="checkbox" name="playbackControl" value="yes"> Allow this client to control playback, including play, pause, skip, volume, repeat, shuffle, device transfer and the queue</label>' : ''}
          <button name="decision" value="approve">Approve</button>
          <button name="decision" value="deny">Deny</button>
        </form>`, headers);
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
