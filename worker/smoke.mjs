import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = new URL(process.env.MCP_URL ?? 'http://127.0.0.1:8791/mcp');
const playlistCpuPoc = process.env.EXPECT_PLAYLIST_CPU_POC === '1';
const expandedHosted = process.env.EXPECT_EXPANDED_HOSTED === '1';
const mutationTool = 'add_playlist_items';
const fixtureArgs = { playlistId: 'cpu-poc-fixture', uris: ['spotify:track:cpupoc', 'spotify:episode:cpupoc'] };
const ownerKey = process.env.OWNER_KEY;
assert(ownerKey, 'Load the owner key from the ignored Worker environment file.');
const request = (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set('Connection', 'close');
  return fetch(input, {
    ...init, headers,
    signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(init?.signal ? [init.signal] : [])]),
  });
};

const denied = await request(url, {
  method: 'POST',
  headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
});
assert.equal(denied.status, 401);
if (playlistCpuPoc) {
  const deniedMutation = await request(url, {
    method: 'POST',
    headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: mutationTool, arguments: fixtureArgs,
    } }),
  });
  assert.equal(deniedMutation.status, 401);
}
const resourceMetadata = denied.headers.get('WWW-Authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1];
assert(resourceMetadata);
assert.equal(new URL(resourceMetadata).origin, url.origin);
const resource = await (await request(resourceMetadata)).json();
assert.equal(resource.resource, url.href);
assert.deepEqual(resource.authorization_servers, [url.origin]);
const oauth = await (await request(url.origin + '/.well-known/oauth-authorization-server')).json();
assert.equal(oauth.issuer, url.origin);
assert.equal(oauth.client_id_metadata_document_supported, true);
for (const endpoint of [oauth.registration_endpoint, oauth.authorization_endpoint, oauth.token_endpoint]) {
  assert.equal(new URL(endpoint).origin, url.origin);
}
const redirectUri = 'http://127.0.0.1:54737/callback';
const registration = await request(oauth.registration_endpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_name: 'Spotify Worker smoke', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
});
assert.equal(registration.status, 201);
const { client_id } = await registration.json();
const verifier = randomBytes(32).toString('base64url');
const state = randomBytes(32).toString('base64url');
const authorize = new URL(oauth.authorization_endpoint);
authorize.search = new URLSearchParams({
  client_id, redirect_uri: redirectUri, response_type: 'code', state, code_challenge_method: 'S256',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  resource: url.href, scope: 'spotify:read offline_access',
});
const approval = await request(authorize);
assert.equal(approval.status, 200);
assert.equal(approval.headers.get('Referrer-Policy'), 'strict-origin');
const cookie = approval.headers.get('Set-Cookie')?.split(';')[0];
const handle = (await approval.text()).match(/name="handle" value="([^"]+)"/)?.[1];
assert(cookie && handle);
const approve = (key, origin = url.origin) => request(oauth.authorization_endpoint, {
  method: 'POST', redirect: 'manual', headers: { Origin: origin, Cookie: cookie },
  body: new URLSearchParams({ handle, key, decision: 'approve' }),
});
assert.equal((await approve('intentionally-wrong')).status, 403);
assert.equal((await approve(ownerKey, 'null')).status, 403);
const approved = await approve(ownerKey);
assert.equal(approved.status, 302);
const result = new URL(approved.headers.get('Location'));
assert.equal(result.origin + result.pathname, redirectUri);
assert.equal(result.searchParams.get('state'), state);
const code = result.searchParams.get('code');
assert(code);
const callbackRejected = await request(url.origin + '/spotify/callback?state=' + state + '&code=fake', { redirect: 'manual' });
assert.equal(callbackRejected.status, 303);
assert.equal(callbackRejected.headers.get('Location'), '/spotify/result?status=expired');

const exchange = (params) => request(oauth.token_endpoint, {
  method: 'POST', body: new URLSearchParams({ client_id, ...params }),
});
const tokens = await exchange({
  grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, resource: url.href,
});
assert.equal(tokens.status, 200);
const { access_token, refresh_token } = await tokens.json();
assert(access_token && refresh_token);

const client = new Client({ name: 'read-only-spotify-smoke', version: '1.0.0' });
try {
  await client.connect(new StreamableHTTPClientTransport(url, {
    fetch: request,
    requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
  }));
  const { tools } = await client.listTools();
  const expectedTools = [
    ...(playlistCpuPoc ? [mutationTool] : []),
    'get_playlist_items', 'get_recently_played', 'list_my_playlists', 'search_tracks', 'get_track_details',
    ...(playlistCpuPoc ? [] : [
      'get_playback_state', 'get_currently_playing', 'get_playback_queue', 'get_available_devices',
    ]),
    ...(expandedHosted ? [
      'get_playlist_summary', 'get_artist_albums', 'get_album_tracks', 'analyze_playlist',
      'compare_playlists', 'search_podcasts', 'search_episodes', 'get_podcast_details', 'get_podcast_episodes',
    ] : []),
  ];
  assert.deepEqual(tools.map(tool => tool.name).sort(), expectedTools.sort());
  assert(tools.filter(tool => tool.name !== mutationTool).every(tool => tool.annotations?.readOnlyHint === true));
  for (const [name, args] of expandedHosted ? [] : [
    ['get_playlist_items', { playlistId: '0123456789012345678901', all: true }],
    ['list_my_playlists', { ownedOnly: true }],
  ]) {
    const refusal = await client.callTool({ name, arguments: args });
    assert(refusal.isError);
    assert.match(refusal.content[0]?.text ?? '', /one page per request/);
  }
  const read = await client.callTool({ name: 'list_my_playlists', arguments: { limit: 1 } });
  if (process.env.EXPECT_SPOTIFY === 'connected') {
    assert(!read.isError, 'Expected a successful Spotify API response. No response content is printed.');
    console.log('PASS: live, authenticated Spotify playlist listing');
  } else {
    assert(read.isError);
    assert.match(read.content[0]?.text ?? '', /Spotify (?:authorization is not configured|is not connected)/);
    console.log('PASS: Spotify reads fail closed before account enrollment');
  }
  if (!playlistCpuPoc) {
    const playback = await client.callTool({ name: 'get_playback_state', arguments: {} });
    if (process.env.EXPECT_SPOTIFY === 'connected') {
      assert(!playback.isError, 'Expected a successful playback read. Re-enroll Spotify with playback access if this fails.');
      const payload = JSON.parse(playback.content[0]?.text ?? '{}');
      assert.equal(typeof payload.available, 'boolean');
      console.log(`PASS: live playback state read (available=${payload.available})`);
    } else {
      assert(playback.isError);
    }
  }
  if (playlistCpuPoc) {
    assert.notEqual(tools.find(tool => tool.name === mutationTool)?.annotations?.readOnlyHint, true);
    const call = args => client.callTool({ name: mutationTool, arguments: { ...fixtureArgs, ...args } });
    const preview = async () => {
      const result = await call({ dryRun: true });
      assert(!result.isError);
      const payload = JSON.parse(result.content[0].text);
      assert.match(payload.currentSnapshotId, /^poc-\d+$/);
      assert.deepEqual(payload, {
        playlistId: fixtureArgs.playlistId, dryRun: true, operation: mutationTool,
        currentSnapshotId: payload.currentSnapshotId,
        requestedUris: fixtureArgs.uris,
      });
      return payload.currentSnapshotId;
    };
    const before = await preview();
    assert.equal(await preview(), before);
    const invalid = await call({ uris: ['invalid'] });
    assert(invalid.isError);
    const stale = await call({ expectedSnapshotId: 'stale' });
    assert(stale.isError);
    assert.match(stale.content[0].text, /snapshot mismatch/i);
    const unknownPlaylist = await call({ playlistId: 'other-synthetic-fixture' });
    assert(unknownPlaylist.isError);
    assert.match(unknownPlaylist.content[0].text, /Spotify API 404/);
    assert.equal(await preview(), before);
    const added = await call({ expectedSnapshotId: before, position: 0 });
    assert(!added.isError);
    const after = `poc-${Number(before.slice(4)) + 1}`;
    assert.deepEqual(JSON.parse(added.content[0].text), { snapshot_id: after });
    assert.equal(await preview(), after);
    console.log('PASS: authenticated mutation RPC, validation, snapshot guard, dry run and SQLite update');
  }
} finally {
  await client.close();
  await exchange({ token: refresh_token, token_type_hint: 'refresh_token' });
}
console.log('PASS: MCP protocol, owner OAuth, tool allowlist, page budgets, and callback guard');
