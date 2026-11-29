import {
  OAuthProvider, insufficientScope, type OAuthHelpers, type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { DurableObject } from 'cloudflare:workers';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpCore } from '../src/mcp-core.js';
import { SpotifyClient } from '../src/spotify.js';
import { errorResult } from '../src/tools/shared.js';
import { spotifyIdSchema } from '../src/utils/uri.js';
import { authorizeOwner, html, isStrongKey, owner, ownerForm, ownerGrant, ownerScope, playlistWriteScope, verifyOwnerKey } from './owner-oauth.js';
import { playlistWriteMode } from './playlist-write-mode.js';
import { callbackPath, EEnrollmentResult, isSpotifyConfigured, SpotifyVault, type ISpotifyVaultEnv, type ISpotifyWriteGrant } from './spotify-vault.js';

export { SpotifyVault };

interface IEnv extends ISpotifyVaultEnv, Pick<Cloudflare.Env,
  'OAUTH_KV' | 'SPOTIFY_VAULT' | 'PLAYLIST_MUTATION' | 'HOSTED_PLAYLIST_MUTATION'
> {
  OAUTH_PROVIDER: OAuthHelpers;
}

const enrollPath = '/spotify/connect';
const resultPath = '/spotify/result';
const enrollmentCookie = '__Host-spotify-enroll';
const maxSubrequests = 10;
const maxBodySize = 16 * 1024;
const maxToolTimeMs = 10_000;
const tools = [
  'search_tracks', 'list_my_playlists', 'get_playlist_items', 'get_recently_played',
] as const;
const mutationTool = 'add_playlist_items';
const fixturePlaylist = '/v1/playlists/cpu-poc-fixture';
const unknownWrite = 'The Spotify write outcome is unknown. Re-read the playlist before trying again.';

function liveMutationBinding(env: IEnv) {
  return playlistWriteMode(env) === 'off' ? undefined : env.HOSTED_PLAYLIST_MUTATION;
}

interface IMutationResponse {
  status: number;
  headers: [string, string][];
  body: string;
}

type TWriteOutcome = 'refused' | 'busy' | 'spotify_auth' | 'rate_limited' | 'spotify_rejected' | 'unknown' | 'written';

interface IWriteClient {
  access: () => Promise<ISpotifyWriteGrant>;
  note: (outcome: TWriteOutcome) => void;
}

export class HostedPlaylistMutation extends DurableObject<IEnv> {
  private busyUntil = 0;

  async addPlaylistItems(headers: [string, string][], message: unknown, probeId: string): Promise<IMutationResponse> {
    const now = Date.now();
    const busy = this.busyUntil > now;
    // The lease outlives the upstream request budget, including when an RPC is canceled.
    const limit = now + maxToolTimeMs + 1_000;
    if (!busy) this.busyUntil = limit;
    let outcome: TWriteOutcome = busy ? 'busy' : 'refused';
    console.log({ event: 'playlist_write', stage: 'durable_object', probeId });
    try {
      let grant: ISpotifyWriteGrant | undefined;
      const spotify = createSpotifyClient(this.env, {
        access: async () => {
          try {
            const current: ISpotifyWriteGrant = await this.env.SPOTIFY_VAULT.getByName(owner).writeAccess();
            grant = current;
            return current;
          } catch (error) {
            outcome = 'spotify_auth';
            throw error;
          }
        },
        note: next => { outcome = next; },
      });
      const request = new Request(this.env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
      const response = await runMcp(request, message, spotify, {
        enabledTools: [mutationTool],
        playlistAddPreflight: async playlistId => {
          if (busy) throw new Error('A hosted playlist operation is in progress. Try again after it completes.');
          const mode = playlistWriteMode(this.env);
          if (mode === 'off') throw new Error('Hosted playlist writes are disabled.');
          if (!spotifyIdSchema.safeParse(playlistId).success ||
              (mode === 'pilot' && playlistId !== this.env.PLAYLIST_WRITE_PILOT_ID)) {
            throw new Error('This playlist is outside the hosted write policy.');
          }
          const playlist = await spotify.getPlaylist(playlistId);
          if (playlist?.id !== playlistId || playlist.public !== false ||
              !grant || playlist.owner?.id !== grant.userId) {
            throw new Error('Hosted writes require a playlist you own that Spotify marks as unpublished.');
          }
          return typeof playlist.snapshot_id === 'string' && playlist.snapshot_id ? playlist.snapshot_id : undefined;
        },
      });
      return { status: response.status, headers: [...response.headers], body: await response.text() };
    } finally {
      if (!busy && this.busyUntil === limit) this.busyUntil = 0;
      console.log({ event: 'playlist_write', stage: 'durable_object_result', probeId, outcome });
    }
  }
}

// The isolated PoC runs the real tool and SpotifyClient against synthetic responses.
// This client has no path to the vault, Spotify credentials, or global fetch.
export class PlaylistMutation extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)');
  }

  async addPlaylistItems(request: Request, message: unknown, probeId: string): Promise<Response> {
    console.log({ event: 'playlist_cpu_poc', stage: 'durable_object', probeId });
    const spotify = new SpotifyClient({
      clientId: '', clientSecret: '', refreshToken: '', redirectUri: '',
    }, {
      tokenProvider: {
        getAccessToken: async () => ({ accessToken: 'synthetic', expiresInSeconds: 60, scopes: [] }),
      },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === 'GET' && url.pathname === fixturePlaylist) {
          const [row] = this.ctx.storage.sql.exec<{ revision: number }>('SELECT revision FROM fixture WHERE id = 1').toArray();
          return Response.json({ snapshot_id: `poc-${row?.revision ?? 0}` });
        }
        if (init?.method === 'POST' && url.pathname === fixturePlaylist + '/items') {
          const { revision } = this.ctx.storage.sql.exec<{ revision: number }>(
            'INSERT INTO fixture VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET revision = revision + 1 RETURNING revision',
          ).one();
          return Response.json({ snapshot_id: `poc-${revision}` }, { status: 201 });
        }
        return Response.json({ error: { message: 'Use the synthetic CPU proof-of-concept playlist.' } }, { status: 404 });
      },
      maxRateLimitRetries: 0,
      maxServerErrorRetries: 0,
    });
    return runMcp(request, message, spotify, { enabledTools: [mutationTool] });
  }
}

const cookie = (state: string, ttl: number) =>
  `${enrollmentCookie}=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${ttl}`;

function redirect(location: string, setCookie: string): Response {
  return new Response(null, { status: 303, headers: { Location: location, 'Set-Cookie': setCookie } });
}

async function enroll(request: Request, env: IEnv): Promise<Response> {
  const key = env.OWNER_KEY;
  if (!isStrongKey(key) || !isSpotifyConfigured(env)) return new Response('Spotify enrollment is not configured.', { status: 503 });
  if (request.method === 'GET') {
    return html(`<title>Enroll Spotify</title><h1>Enroll your Spotify account</h1>
      <p>This authorizes the Worker to read selected Spotify data. You will be sent to Spotify to sign in.
      This is separate from authorizing a ChatGPT connection.</p>
      <form method="post" action="${enrollPath}">
        <label>Owner key <input type="password" name="key" autocomplete="off" maxlength="64" required></label>
          ${liveMutationBinding(env) ? '<label><input type="checkbox" name="playlistWrite" value="yes"> Also allow the Worker to add items to my unpublished playlists</label>' : ''}
        <button>Continue to Spotify</button>
      </form>`);
  }
  const form = await ownerForm(request, env.MCP_ORIGIN);
  if (form instanceof Response) return form;
  if (!verifyOwnerKey(form.get('key') ?? '', key)) return new Response('Owner key rejected.', { status: 403 });
  const write = form.get('playlistWrite') === 'yes';
  if (write && !liveMutationBinding(env)) return new Response('Spotify write enrollment is disabled.', { status: 403 });
  const { state, challenge, scopes } = await env.SPOTIFY_VAULT.getByName(owner).startEnrollment(write);
  const query = new URLSearchParams({
    response_type: 'code', client_id: env.SPOTIFY_CLIENT_ID!,
    scope: scopes.join(' '), redirect_uri: env.MCP_ORIGIN + callbackPath,
    code_challenge_method: 'S256', code_challenge: challenge, state,
  });
  return redirect(`https://accounts.spotify.com/authorize?${query}`, cookie(state, 600));
}

async function finishEnrollment(request: Request, env: IEnv): Promise<Response> {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
  const params = new URL(request.url).searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const browserState = request.headers.get('Cookie')?.split(';').map(x => x.trim())
    .find(x => x.startsWith(`${enrollmentCookie}=`))?.slice(enrollmentCookie.length + 1);
  // Require browser continuity as well as the short-lived, one-use state in the vault.
  if (!/^[A-Za-z0-9_-]{43}$/.test(state) || browserState !== state) {
    return redirect(`${resultPath}?status=${EEnrollmentResult.Expired}`, cookie('', 0));
  }
  let result = EEnrollmentResult.Denied;
  try {
    if (code && code.length <= 2048) result = await env.SPOTIFY_VAULT.getByName(owner).finishEnrollment(state, code);
  } catch {
    result = EEnrollmentResult.Unexpected;
  }
  // Scrub the single-use code from the visible result URL.
  return redirect(`${resultPath}?status=${result}`, cookie('', 0));
}

const enrollmentMessages = new Map<string, string>([
  [EEnrollmentResult.Connected, 'Spotify is connected. You can now try a read from ChatGPT.'],
  [EEnrollmentResult.WriteConnected, 'Spotify playlist write access is connected. A separate write approval is required in your MCP client.'],
  [EEnrollmentResult.WriteUnavailable, 'Spotify playlist write enrollment is disabled.'],
  [EEnrollmentResult.ReadEnrollmentRequired, 'Enroll Spotify for read access before enrolling for playlist writes.'],
  [EEnrollmentResult.Expired, 'Enrollment expired or opened in a different browser.'],
  [EEnrollmentResult.Denied, 'Spotify did not return an authorization code.'],
  [EEnrollmentResult.TokenExchange, 'The Worker could not exchange the authorization code with Spotify.'],
  [EEnrollmentResult.TokenTransport, 'The Worker could not reach Spotify’s token endpoint.'],
  [EEnrollmentResult.TokenTimeout, 'Spotify’s token endpoint timed out.'],
  [EEnrollmentResult.TokenInvalidGrant, 'Spotify rejected the authorization code as invalid or expired.'],
  [EEnrollmentResult.TokenPkce, 'Spotify rejected the PKCE verifier or challenge.'],
  [EEnrollmentResult.TokenRedirect, 'Spotify rejected the callback redirect URI during token exchange.'],
  [EEnrollmentResult.TokenClient, 'Spotify rejected the app’s client identification during token exchange.'],
  [EEnrollmentResult.TokenForbidden, 'Spotify denied the token request (HTTP 403).'],
  [EEnrollmentResult.TokenRateLimit, 'Spotify rate-limited the token request (HTTP 429).'],
  [EEnrollmentResult.TokenUpstream, 'Spotify’s token endpoint returned a server error.'],
  [EEnrollmentResult.TokenResponse, 'Spotify did not return a usable token response.'],
  [EEnrollmentResult.MissingScopes, 'Spotify did not grant all requested permissions.'],
  [EEnrollmentResult.PublicWriteScope, 'Spotify included permission to edit public playlists. Connect using a private-playlist-only grant.'],
  [EEnrollmentResult.Profile, 'The Worker could not verify the Spotify account through the profile endpoint.'],
  [EEnrollmentResult.ProfileTransport, 'The Worker could not reach Spotify’s profile endpoint.'],
  [EEnrollmentResult.ProfileTimeout, 'Spotify’s profile endpoint timed out.'],
  [EEnrollmentResult.ProfileUnauthorized, 'Spotify’s profile endpoint rejected the access token (HTTP 401).'],
  [EEnrollmentResult.ProfileForbidden, 'Spotify refused profile access (HTTP 403). Check Premium and Development Mode app access.'],
  [EEnrollmentResult.ProfileRateLimit, 'Spotify rate-limited the profile request (HTTP 429).'],
  [EEnrollmentResult.ProfileRedirect, 'Spotify unexpectedly redirected the profile request. No credential was forwarded.'],
  [EEnrollmentResult.ProfileResponse, 'Spotify’s profile response did not include an account identifier.'],
  [EEnrollmentResult.AccountMismatch, 'This is not the Spotify account already enrolled with the Worker.'],
  [EEnrollmentResult.Storage, 'The Worker could not save the Spotify grant securely.'],
  [EEnrollmentResult.Unexpected, 'The Worker encountered an unexpected enrollment error.'],
]);

function enrollmentResult(request: Request): Response {
  const status = new URL(request.url).searchParams.get('status') ?? '';
  const message = enrollmentMessages.get(status) ?? 'No enrollment result was provided.';
  return html(`<title>Spotify enrollment result</title><h1>${message}</h1>
    ${status === EEnrollmentResult.Connected || status === EEnrollmentResult.WriteConnected ? '' : `<p><a href="${enrollPath}">Restart enrollment</a>.</p>`}`);
}

function createSpotifyClient(env: IEnv, write?: IWriteClient): SpotifyClient {
  let remaining = maxSubrequests;
  const end = Date.now() + maxToolTimeMs;
  const vault = () => env.SPOTIFY_VAULT.getByName(owner);
  const reserve = () => {
    if (remaining <= 0 || Date.now() >= end) throw new Error('Hosted Spotify request budget exceeded. Use a smaller request.');
    remaining--;
  };
  return new SpotifyClient({
    clientId: env.SPOTIFY_CLIENT_ID ?? '', clientSecret: '', refreshToken: '',
    redirectUri: env.MCP_ORIGIN + callbackPath,
  }, {
    tokenProvider: {
      getAccessToken: () => {
        // Reserve for a possible network refresh even if the vault serves a cached token.
        reserve();
        return write ? write.access() : vault().access();
      },
      invalidateAccessToken: token => vault().rejectAccess(token),
    },
    fetch: async (input, init) => {
      reserve();
      const method = init?.method ?? 'GET';
      if (method !== 'GET' && (!write || method !== 'POST')) throw new Error('Hosted Spotify method is disabled.');
      const signal = AbortSignal.any([
        AbortSignal.timeout(Math.max(1, end - Date.now())),
        ...(init?.signal ? [init.signal] : []),
      ]);
      const isWrite = method === 'POST';
      if (isWrite) write?.note('unknown');
      const response = await fetch(input, { ...init, redirect: 'manual', signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error('Spotify unexpectedly redirected the request.');
      }
      if (write && !response.ok) {
        const { status } = response;
        if (status === 401 || status === 403) write.note('spotify_auth');
        else if (status === 429) write.note('rate_limited');
        else if (status < 500) write.note('spotify_rejected');
        const retryAfter = response.headers.get('Retry-After');
        await response.body?.cancel();
        return new Response(null, {
          status, statusText: 'Hosted Spotify request rejected',
          headers: retryAfter === null ? undefined : { 'Retry-After': retryAfter },
        });
      }
      if (isWrite) {
        const result = await response.json<{ snapshot_id?: unknown }>();
        if (typeof result?.snapshot_id !== 'string' || !result.snapshot_id || result.snapshot_id.length > 256) {
          throw new Error(unknownWrite);
        }
        write?.note('written');
        return Response.json({ snapshot_id: result.snapshot_id }, { status: response.status });
      }
      return response;
    },
    timeoutMs: 4_000,
    maxRateLimitRetries: 0,
    maxServerErrorRetries: 0,
    retryUnauthorizedWrites: false,
  });
}

async function handleMcp(request: Request, env: IEnv, ctx: ExecutionContext): Promise<Response> {
  if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 });
  const auth = (ctx as OAuthResourceContext<unknown>).auth;
  const key = env.OWNER_KEY;
  if (!isStrongKey(key) || auth?.userId !== owner || ctx.props !== ownerGrant(key)) {
    return new Response(null, {
      status: 401,
      headers: { 'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${env.MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"` },
    });
  }
  if (!auth.scope.includes(ownerScope)) return insufficientScope(auth, [ownerScope]);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  if (Number(request.headers.get('Content-Length')) > maxBodySize) return new Response(null, { status: 413 });
  const reader = request.body?.getReader();
  let size = 0;
  const decoder = new TextDecoder();
  let body = '';
  if (reader) {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBodySize) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();
  }
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } }, { status: 400 });
  }
  if (Array.isArray(message)) {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one MCP message per request.' } }, { status: 400 });
  }

  const method = typeof message === 'object' && message !== null && 'method' in message ? message.method : undefined;
  const params = typeof message === 'object' && message !== null && 'params' in message ? message.params : undefined;
  const writeCall = method === 'tools/call' && typeof params === 'object' && params !== null &&
    'name' in params && params.name === mutationTool;
  const fixture = env.PLAYLIST_MUTATION;
  const live = liveMutationBinding(env);
  const writer = auth.scope.includes(playlistWriteScope) ? live : undefined;
  if (writeCall && live && !writer) return insufficientScope(auth, [ownerScope, playlistWriteScope]);
  if (writeCall && (fixture || writer)) {
    const probeId = crypto.randomUUID();
    const headers: [string, string][] = [];
    for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = request.headers.get(name);
      if (value !== null) headers.push([name, value]);
    }
    if (fixture) {
      console.log({ event: 'playlist_cpu_poc', stage: 'worker', probeId });
      const rpcRequest = new Request(env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
      return fixture.getByName(owner).addPlaylistItems(rpcRequest, message, probeId);
    }
    const args = 'arguments' in params ? params.arguments : undefined;
    const id = typeof args === 'object' && args !== null && 'playlistId' in args ? args.playlistId : undefined;
    const playlist = spotifyIdSchema.safeParse(id);
    console.log({ event: 'playlist_write', stage: 'worker', probeId });
    try {
      const result = await writer!.getByName(playlist.success ? playlist.data : 'invalid-playlist')
        .addPlaylistItems(headers, message, probeId);
      return new Response(result.body || null, { status: result.status, headers: result.headers });
    } catch {
      console.warn({ event: 'playlist_write', stage: 'worker_result', probeId, outcome: 'rpc_unknown' });
      const id = typeof message === 'object' && message !== null && 'id' in message ? message.id : null;
      if (typeof id === 'number' || typeof id === 'string') {
        return Response.json({ jsonrpc: '2.0', id, result: errorResult(unknownWrite) });
      }
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: unknownWrite } }, { status: 500 });
    }
  }

  return runMcp(request, message, createSpotifyClient(env), {
    enabledTools: (fixture || writer) && method === 'tools/list' ? [...tools, mutationTool] : tools,
    readOnlyTools: tools,
    guardTool: (name, args) => {
      const unbounded = typeof args === 'object' && args !== null && (
        name === 'get_playlist_items' && 'all' in args && args.all === true ||
        name === 'list_my_playlists' && (
          'ownedOnly' in args && args.ownedOnly === true ||
          'nameFilter' in args && typeof args.nameFilter === 'string'
        )
      );
      if (unbounded) return {
        isError: true,
        content: [{ type: 'text', text: 'The hosted Worker supports one page per request. Use limit/offset without a full scan or filter.' }],
      };
    },
  });
}

async function runMcp(
  request: Request, message: unknown, spotify: SpotifyClient, options: Parameters<typeof createMcpCore>[1],
): Promise<Response> {
  const server = createMcpCore(spotify, options);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody: message });
  } finally {
    await server.close();
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== env.MCP_ORIGIN) return new Response(null, { status: 404 });
    const origin = request.headers.get('Origin');
    if (url.pathname === '/mcp' && origin !== null && origin !== env.MCP_ORIGIN) return new Response(null, { status: 403 });
    const provider = new OAuthProvider<IEnv>({
      apiRoute: '/mcp',
      apiHandler: { fetch: handleMcp },
      defaultHandler: {
        fetch: (req, bindings) => {
          switch (new URL(req.url).pathname) {
            case '/authorize': return authorizeOwner(
              req, bindings.OAUTH_PROVIDER, bindings.MCP_ORIGIN, bindings.OWNER_KEY, !!liveMutationBinding(bindings),
            );
            case enrollPath: return enroll(req, bindings);
            case callbackPath: return finishEnrollment(req, bindings);
            case resultPath: return enrollmentResult(req);
            default: return new Response(null, { status: 404 });
          }
        },
      },
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [ownerScope, 'offline_access', ...(env.HOSTED_PLAYLIST_MUTATION ? [playlistWriteScope] : [])],
      requiredScopes: [ownerScope],
      resourceMetadata: {
        resource: `${env.MCP_ORIGIN}/mcp`,
        authorization_servers: [env.MCP_ORIGIN],
        resource_name: liveMutationBinding(env) ? 'Spotify Curator' : 'Spotify Curator (read only)',
      },
      accessTokenTTL: 3600,
      refreshTokenTTL: 30 * 24 * 3600,
    });
    const response = await provider.fetch(request, env, ctx);
    const uncached = new Response(response.body, response);
    uncached.headers.set('Cache-Control', 'no-store');
    const consentPage = (url.pathname === '/authorize' || url.pathname === enrollPath) && request.method === 'GET' &&
      response.headers.get('Content-Type')?.startsWith('text/html');
    // Preserve the browser's same-origin POST Origin without forwarding the query.
    uncached.headers.set('Referrer-Policy', consentPage ? 'strict-origin' : 'no-referrer');
    return uncached;
  },
} satisfies ExportedHandler<IEnv>;
