import {
  OAuthProvider, insufficientScope, type OAuthHelpers, type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { DurableObject } from 'cloudflare:workers';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpCore } from '../src/mcp-core.js';
import { SpotifyClient } from '../src/spotify.js';
import { authorizeOwner, html, isStrongKey, owner, ownerForm, ownerGrant, ownerScope, verifyOwnerKey } from './owner-oauth.js';
import { callbackPath, EEnrollmentResult, isSpotifyConfigured, spotifyScopes, SpotifyVault, type ISpotifyVaultEnv } from './spotify-vault.js';

export { SpotifyVault };

interface IEnv extends ISpotifyVaultEnv, Pick<Cloudflare.Env, 'OAUTH_KV' | 'SPOTIFY_VAULT' | 'PLAYLIST_MUTATION'> {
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
        <button>Continue to Spotify</button>
      </form>`);
  }
  const form = await ownerForm(request, env.MCP_ORIGIN);
  if (form instanceof Response) return form;
  if (!verifyOwnerKey(form.get('key') ?? '', key)) return new Response('Owner key rejected.', { status: 403 });
  const { state, challenge } = await env.SPOTIFY_VAULT.getByName(owner).startEnrollment();
  const query = new URLSearchParams({
    response_type: 'code', client_id: env.SPOTIFY_CLIENT_ID!,
    scope: spotifyScopes.join(' '), redirect_uri: env.MCP_ORIGIN + callbackPath,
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
  [EEnrollmentResult.MissingScopes, 'Spotify did not grant all requested read permissions.'],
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
    ${status === EEnrollmentResult.Connected ? '' : `<p><a href="${enrollPath}">Restart enrollment</a>.</p>`}`);
}

function createSpotifyClient(env: IEnv): SpotifyClient {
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
        return vault().access();
      },
      invalidateAccessToken: token => vault().rejectAccess(token),
    },
    fetch: async (input, init) => {
      reserve();
      const signal = AbortSignal.any([
        AbortSignal.timeout(Math.max(1, end - Date.now())),
        ...(init?.signal ? [init.signal] : []),
      ]);
      const response = await fetch(input, { ...init, redirect: 'manual', signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error('Spotify unexpectedly redirected the request.');
      }
      return response;
    },
    timeoutMs: 4_000,
    maxRateLimitRetries: 0,
    maxServerErrorRetries: 0,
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

  const mutation = env.PLAYLIST_MUTATION;
  if (mutation && typeof message === 'object' && message !== null &&
      'method' in message && message.method === 'tools/call' &&
      'params' in message && typeof message.params === 'object' && message.params !== null &&
      'name' in message.params && message.params.name === mutationTool) {
    const probeId = crypto.randomUUID();
    console.log({ event: 'playlist_cpu_poc', stage: 'worker', probeId });
    const headers = new Headers();
    for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const rpcRequest = new Request(env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
    return mutation.getByName(owner).addPlaylistItems(rpcRequest, message, probeId);
  }

  return runMcp(request, message, createSpotifyClient(env), {
    enabledTools: mutation && typeof message === 'object' && message !== null &&
      'method' in message && message.method === 'tools/list' ? [...tools, mutationTool] : tools,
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
            case '/authorize': return authorizeOwner(req, bindings.OAUTH_PROVIDER, bindings.MCP_ORIGIN, bindings.OWNER_KEY);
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
      scopesSupported: [ownerScope, 'offline_access'],
      requiredScopes: [ownerScope],
      resourceMetadata: {
        resource: `${env.MCP_ORIGIN}/mcp`,
        authorization_servers: [env.MCP_ORIGIN],
        resource_name: 'Spotify Curator (read only)',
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
