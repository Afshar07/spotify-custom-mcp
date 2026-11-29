import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const wrangler = require.resolve('wrangler');
// Use the workerd emulator already pinned by the project's Wrangler installation.
const { convertV4MiniflareOptions, Miniflare, NoOpLog, Response } = createRequire(wrangler)('miniflare');
const config = 'worker/wrangler.jsonc';
const origin = 'http://127.0.0.1:8791';
const resource = origin + '/mcp';
const readScope = 'spotify:read';
const writeScope = 'spotify:playlist-write';
const readScopes = 'playlist-read-private playlist-read-collaborative user-read-recently-played';
const writeScopes = readScopes + ' playlist-modify-private';
const mutation = 'add_playlist_items';
const playlistId = 'ownedUnpublished';
const uris = ['spotify:track:synthetic', 'spotify:episode:synthetic'];
const ownerKey = randomBytes(32).toString('hex');
const redirectUri = 'http://127.0.0.1:54737/callback';

test('hosted playlist writes through MCP OAuth, the vault and Durable Object RPC', { timeout: 45_000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'spotify-worker-test-'));
  const wranglerEnv = { ...process.env, XDG_CONFIG_HOME: temp, WRANGLER_SEND_METRICS: 'false' };
  let runtime;
  let issuedProfile;
  let playlist;
  let postBehavior;
  let postGate;
  let enteredPost;
  const writes = [];
  const outbound = [];
  const grants = new Map();
  try {
    const dist = join(temp, 'bundle');
    execFileSync(process.execPath, [join(dirname(wrangler), '../bin/wrangler.js'), 'deploy', '--dry-run',
      '--config', config, '--env=', '--outdir', dist], { env: wranglerEnv, timeout: 20_000, stdio: 'pipe' });
    const baseOptions = {
      name: 'hosted-write-test',
      compatibilityDate: '2026-11-28',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      modulesRoot: dist,
      modules: [{ type: 'ESModule', path: join(dist, 'index.js'), contents: await readFile(join(dist, 'index.js'), 'utf8') }],
      kvNamespaces: ['OAUTH_KV'],
      durableObjects: {
        SPOTIFY_VAULT: { className: 'SpotifyVault', useSQLite: true },
        HOSTED_PLAYLIST_MUTATION: { className: 'HostedPlaylistMutation', useSQLite: true },
      },
      outboundService: async request => {
        const url = new URL(request.url);
        outbound.push(`${request.method} ${url.pathname}`);
        if (url.href === 'https://accounts.spotify.com/api/token') {
          const form = new URLSearchParams(await request.text());
          const grant = grants.get(form.get('code') ?? form.get('refresh_token'));
          assert(grant, 'Expected a configured synthetic Spotify grant');
          return Response.json(grant);
        }
        assert.equal(url.origin, 'https://api.spotify.com', 'Unexpected outbound destination');
        if (url.pathname === '/v1/me') return Response.json(issuedProfile);
        if (url.pathname === '/v1/me/playlists') return Response.json({ items: [], total: 0, next: null });
        if (request.method === 'GET' && url.pathname.startsWith('/v1/playlists/')) {
          return Response.json({ ...playlist, id: url.pathname.split('/').at(-1) });
        }
        if (request.method === 'POST' && url.pathname === `/v1/playlists/${playlistId}/items`) {
          writes.push({ path: url.pathname, position: url.searchParams.get('position'), body: await request.json() });
          if (enteredPost) enteredPost();
          if (postGate) await postGate;
          return postBehavior();
        }
        throw new Error('Unexpected synthetic Spotify request');
      },
    };
    const options = (mode, pilotId = '') => convertV4MiniflareOptions({
      kvPersist: join(temp, 'kv'),
      durableObjectsPersist: join(temp, 'objects'),
      log: new NoOpLog(),
      workers: [{
        ...baseOptions,
        bindings: {
          MCP_ORIGIN: origin, OWNER_KEY: ownerKey, SPOTIFY_CLIENT_ID: 'a'.repeat(32),
          SPOTIFY_VAULT_KEY: 'b'.repeat(64), PLAYLIST_WRITE_MODE: mode, PLAYLIST_WRITE_PILOT_ID: pilotId,
        },
      }],
    });
    runtime = new Miniflare(options('pilot', playlistId));
    const request = (path, init) => runtime.dispatchFetch(new URL(path, origin), init);
    const formPost = (path, fields, headers = {}, redirect = 'manual') => {
      const body = new URLSearchParams(fields).toString();
      return request(path, {
        method: 'POST', redirect,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(Buffer.byteLength(body)), ...headers },
        body,
      });
    };
    let rpcId = 0;
    const rpc = (token, method, params) => request('/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    const call = (token, args = {}, name = mutation) => rpc(token, 'tools/call', {
      name, arguments: { playlistId, uris, ...args },
    });
    const tool = async response => {
      assert.equal(response.status, 200, await response.clone().text());
      const { result } = await response.json();
      assert(result);
      return { isError: result.isError === true, text: result.content[0].text };
    };
    const listed = async token => (await (await rpc(token, 'tools/list')).json()).result.tools.map(t => t.name);
    const exchange = async (client_id, fields) => {
      const response = await formPost('/oauth/token', { client_id, ...fields });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const consent = async ({ requestedWrite = false, approvedWrite = false } = {}) => {
      const registration = await request('/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Hosted write test', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
      });
      assert.equal(registration.status, 201);
      const { client_id } = await registration.json();
      const verifier = randomBytes(32).toString('base64url');
      const query = new URLSearchParams({
        client_id, redirect_uri: redirectUri, resource, response_type: 'code', state: 'test-state',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        scope: `${readScope} offline_access${requestedWrite ? ' ' + writeScope : ''}`,
      });
      const approval = await request(`/authorize?${query}`);
      assert.equal(approval.status, 200);
      const page = await approval.text();
      assert.match(page, /type="checkbox" name="playlistWrite" value="yes">/);
      const handle = page.match(/name="handle" value="([^"]+)"/)?.[1];
      const cookie = approval.headers.get('Set-Cookie')?.split(';')[0];
      assert(handle && cookie);
      const approved = await formPost('/authorize', {
        handle, key: ownerKey, decision: 'approve', ...(approvedWrite ? { playlistWrite: 'yes' } : {}),
      }, { Origin: origin, Cookie: cookie });
      assert.equal(approved.status, 302, await approved.clone().text());
      const callback = new URL(approved.headers.get('Location'));
      assert.equal(callback.searchParams.get('state'), 'test-state');
      const code = callback.searchParams.get('code');
      assert(code);
      const tokens = await exchange(client_id, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, resource });
      return { ...tokens, client_id };
    };
    const enroll = async (code, write, profile, scopes) => {
      issuedProfile = profile;
      const grant = { access_token: `${code}-access`, refresh_token: `${code}-refresh`, scope: scopes, expires_in: 3600 };
      grants.set(code, grant);
      grants.set(grant.refresh_token, grant);
      const started = await formPost('/spotify/connect', {
        key: ownerKey, ...(write ? { playlistWrite: 'yes' } : {}),
      }, { Origin: origin });
      assert.equal(started.status, 303);
      const url = new URL(started.headers.get('Location'));
      assert.equal(url.origin, 'https://accounts.spotify.com');
      assert.equal(url.searchParams.get('scope'), write ? writeScopes : readScopes);
      const cookie = started.headers.get('Set-Cookie')?.split(';')[0];
      const query = new URLSearchParams({ code, state: url.searchParams.get('state') });
      const callback = await request(`/spotify/callback?${query}`, { headers: { Cookie: cookie }, redirect: 'manual' });
      assert.equal(callback.status, 303);
      return new URL(callback.headers.get('Location'), origin).searchParams.get('status');
    };

    assert.equal((await call(null)).status, 401);
    const read = await consent({ requestedWrite: true });
    assert.equal(read.scope.includes(writeScope), false);
    assert.equal((await listed(read.access_token)).includes(mutation), false);
    const denied = await call(read.access_token, { dryRun: true });
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('WWW-Authenticate'), /spotify:playlist-write/);
    const write = await consent({ approvedWrite: true });
    assert(write.scope.includes(writeScope));
    const refreshed = await exchange(write.client_id, { grant_type: 'refresh_token', refresh_token: write.refresh_token, resource });
    const token = refreshed.access_token;
    assert(refreshed.scope.includes(writeScope));
    assert((await listed(token)).includes(mutation));
    assert.match((await tool(await call(token))).text, /Spotify is not connected/);

    const profile = { account_id: 'stableAccount', id: 'publicSpotifyUserId' };
    assert.equal(await enroll('initial', false, profile, readScopes), 'connected');
    assert.match((await tool(await call(token))).text, /Spotify write permission is missing/);
    assert.equal(await enroll('mismatch', true, { ...profile, account_id: 'differentAccount' }, writeScopes), 'account-mismatch');
    assert.equal(await enroll('missing', true, profile, readScopes), 'missing-scopes');
    assert.equal(await enroll('publicScope', true, profile, writeScopes + ' playlist-modify-public'), 'public-write-scope');
    assert.match((await tool(await call(token))).text, /Spotify write permission is missing/);
    assert.equal((await tool(await rpc(read.access_token, 'tools/call', { name: 'list_my_playlists', arguments: { limit: 1 } }))).isError, false);
    assert.equal(await enroll('write', true, profile, writeScopes), 'write-connected');
    assert.equal((await tool(await rpc(read.access_token, 'tools/call', { name: 'list_my_playlists', arguments: { limit: 1 } }))).isError, false);

    playlist = { owner: { id: profile.id }, public: false, snapshot_id: 'before' };
    const preview = await tool(await call(token, { dryRun: true, expectedSnapshotId: 'before' }));
    assert.deepEqual(JSON.parse(preview.text), {
      dryRun: true, playlistId, operation: mutation, requestedUris: uris, currentSnapshotId: 'before',
    });
    assert.match((await tool(await call(token, { expectedSnapshotId: 'stale' }))).text, /snapshot mismatch/i);
    assert.match((await tool(await call(token, { playlistId: 'otherOwned' }))).text, /outside the hosted write policy/);
    assert.equal((await tool(await call(token, { uris: ['invalid'] }))).isError, true);
    for (const metadata of [
      { public: true }, { public: null }, { public: undefined },
      { owner: { id: profile.account_id } }, { owner: undefined },
    ]) {
      const before = playlist;
      playlist = { ...playlist, ...metadata };
      assert.match((await tool(await call(token))).text, /playlist you own.*unpublished/);
      playlist = before;
    }
    assert.equal(writes.length, 0);

    postBehavior = () => Response.json({ snapshot_id: 'after' }, { status: 201 });
    let finishPost;
    postGate = new Promise(resolve => { finishPost = resolve; });
    const postEntered = new Promise(resolve => { enteredPost = resolve; });
    const inFlight = call(token, { position: 0, expectedSnapshotId: 'before' });
    try {
      await Promise.race([postEntered, inFlight.then(() => assert.fail('Expected to reach the Spotify POST'))]);
      assert.match((await tool(await call(token))).text, /in progress/);
    } finally {
      finishPost();
      postGate = undefined;
      enteredPost = undefined;
    }
    const added = await tool(await inFlight);
    assert.equal(added.isError, false);
    assert.deepEqual(JSON.parse(added.text), { snapshot_id: 'after' });
    assert.deepEqual(writes, [{ path: `/v1/playlists/${playlistId}/items`, position: '0', body: { uris } }]);

    for (const scenario of [
      { respond: () => new Response('mock-private-data', { status: 429, headers: { 'Retry-After': '3' } }), text: /retry after 3 seconds/i },
      { respond: () => new Response('mock-private-data', { status: 401 }), text: /Spotify API 401/ },
      { respond: () => new Response('mock-private-data', { status: 503 }), text: /re-read/i },
      { respond: () => Response.json({ unexpected: true }, { status: 201 }), text: /outcome is unknown.*re-read/i },
      { respond: () => new Response('not JSON', { status: 201 }), text: /outcome is unknown.*re-read/i },
      { respond: async () => { await delay(4_250); return Response.json({ snapshot_id: 'late' }, { status: 201 }); },
        text: /outcome is unknown.*re-read/i },
    ]) {
      const count = writes.length;
      postBehavior = scenario.respond;
      const failure = await tool(await call(token));
      assert(failure.isError);
      assert.match(failure.text, scenario.text);
      assert.doesNotMatch(failure.text, /mock-private-data/);
      assert.equal(writes.length, count + 1);
    }

    await runtime.setOptions(options('owned'));
    assert.equal((await tool(await call(token, { playlistId: 'otherOwned', dryRun: true }))).isError, false);
    await runtime.setOptions(options('off'));
    assert.equal((await listed(token)).includes(mutation), false);
    const beforeOff = outbound.length;
    assert.equal((await tool(await call(token))).isError, true);
    assert.equal(outbound.length, beforeOff);
    assert.equal((await tool(await rpc(read.access_token, 'tools/call', { name: 'list_my_playlists', arguments: { limit: 1 } }))).isError, false);
  } finally {
    await runtime?.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});
