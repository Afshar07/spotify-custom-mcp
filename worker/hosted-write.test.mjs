import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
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
const readScopes = 'playlist-read-private playlist-read-collaborative user-read-recently-played user-read-playback-state user-read-currently-playing';
const writeScopes = readScopes + ' playlist-modify-private';
const controlScope = 'spotify:playback-control';
const controlSpotifyScope = 'user-modify-playback-state';
const expandedScopes = writeScopes + ' ugc-image-upload user-library-read user-top-read user-read-playback-position user-library-modify';
const allScopes = expandedScopes + ' ' + controlSpotifyScope;
const mutation = 'add_playlist_items';
const playlistId = 'ownedUnpublished';
const uris = ['spotify:track:synthetic', 'spotify:episode:synthetic'];
const ownerKey = randomBytes(32).toString('hex');
const redirectUri = 'http://127.0.0.1:54737/callback';

test('hosted playlist writes through MCP OAuth, the vault and Durable Object RPC', { timeout: 65_000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'spotify-worker-test-'));
  const wranglerEnv = { ...process.env, XDG_CONFIG_HOME: temp, WRANGLER_SEND_METRICS: 'false' };
  let runtime;
  let issuedProfile;
  let playlist;
  let postBehavior;
  let postGate;
  let enteredPost;
  let episodeStatus = 200;
  const writes = [];
  const controls = [];
  const outbound = [];
  const grants = new Map();
  let recommendationLibrary = false;
  let musicFixture = false;
  let activeMusicDevice = 'dev1';
  let noActiveMusicDevice = false;
  let musicSpotifyDelayMs = 0;
  let musicSpotifyInFlight = 0;
  let maxMusicSpotifyInFlight = 0;
  let queueFailure = 0;
  let queueReadFailure = false;
  const queuedMusic = [];
  const musicTracks = [1, 2, 3, 4, 5, 6, 7].map(n => ({ id: String(n).repeat(22), uri: 'spotify:track:' + String(n).repeat(22),
    name: 'Synthetic music ' + n, artists: [{ name: 'Synthetic artist ' + n }], album: { name: 'Fixture' }, duration_ms: 210_000 }));
  const libraryOffsets = [];
  const privateObjects = new Map();
  const privateWrites = [];
  const recommendationOwner = '11111111-1111-4111-8111-111111111111';
  const inputTime = Date.now() - 60_000;
  const recentRelease = new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 10);
  const historyInput = JSON.stringify({
    schemaVersion: 1, algorithm: 'history-only-v2', asOfMs: inputTime,
    archiveSha256: 'c'.repeat(64), observations: 1,
    tracks: [['spotify:track:synthetic204', 1, 1, 1]], artists: [['synthetic artist', 1, 1, 1]],
  });
  const baselineInput = JSON.stringify({
    schemaVersion: 1, algorithm: 'observer-v1', asOfMs: inputTime, sessions: 1,
    scores: {
      tracks: [{ key: 'spotify:track:synthetic0', uri: 'spotify:track:synthetic0', score: 1, confidence: 1, plays: 1, evidence: [] }],
      artists: [{ key: 'synthetic artist', name: 'Synthetic artist', score: 1, confidence: 1, plays: 1, evidence: [] }],
    },
  });
  const profileHash = createHash('sha256').update(historyInput).digest('hex');
  const baselineHash = createHash('sha256').update(baselineInput).digest('hex');
  privateObjects.set(`preferences-v1-${profileHash}.json`, historyInput);
  privateObjects.set(`baseline-v1-${baselineHash}.json`, baselineInput);
  const v3EpFinishedId = '5555555555555555555555';
  const v3EpActiveId = '6666666666666666666666';
  const v3EpSavedUnverifiedId = '7777777777777777777777';
  const v3DriveSavedId = '8888888888888888888888';
  const uniformHourlyInt = Array.from({ length: 24 }, () => 42);
  const v3CompactInput = JSON.stringify({
    schemaVersion: 3,
    algorithm: 'adaptive-v3',
    encoding: 'compact-v3',
    builtAtMs: inputTime,
    asOfMs: inputTime,
    timeZone: 'UTC',
    stats: {
      archiveMusicPlays: 12,
      observerMusicPlays: 3,
      archivePodcastPlays: 4,
      observerPodcastPlays: 2,
      firstEventMs: inputTime - 60 * 86_400_000,
      lastEventMs: inputTime,
    },
    music: {
      totals: [15, 3, 2, 1],
      globalHourly: uniformHourlyInt,
      globalWeekendShare: 350,
      clusters: [['c0', 'Synthetic artist', ['Synthetic artist'], 1, 15, 1.2, uniformHourlyInt, 350]],
      artists: [['synthetic artist', 'Synthetic artist', 6, 6, 10, 10, 15, 15, 14, 2, 15, 14, 1, 2, 10, 1, 0, [0, 100], 350, 1.2]],
      tracks: [
        ['synthetic0', 'Synthetic track 0', 0, 4, 4, 6, 6, 10, 10, 9, 1, 10, 9, 1, 2, 0],
        ['synthetic204', 'Synthetic track 204', 0, 2, 2, 4, 4, 5, 5, 5, 1, 5, 5, 0, 500, 750],
      ],
      trackGraph: [[0, 1, 800, 4]],
      artistGraph: [],
      artistTransitions: [],
      clusterTransitions: [],
      forgottenFavoriteIdxs: [1],
    },
    podcast: {
      totals: [6, 4.5, 1, 3, 3],
      globalHourly: uniformHourlyInt,
      globalWeekendShare: 300,
      shows: [['systems craft', 'Systems Craft', 'show1', 2.5, 3.5, 4.5, 4.5, 5, 1, 3, 0, 3, 0, 4, 4, 2, 45, 1.3, 300, 600, ['systems', 80], null, 3.1]],
      episodes: [
        [v3EpFinishedId, 'Finished On Phone', 0, 900, 2400, 1, 24, 375, 2, 0],
        [v3EpActiveId, 'Still Active V3 Episode', 0, 900, 2400, 1, 12, 375, 2, 0],
        [v3EpSavedUnverifiedId, 'Saved Missing Scope Episode', 0, 1080, 2700, 1, 6, 400, 2, 0],
      ],
      showGraph: [],
      topics: [['systems', 80, 1.4, 1]],
    },
  });
  const v3ProfileHash = createHash('sha256').update(v3CompactInput).digest('hex');
  privateObjects.set(`engine-profile-v3-${v3ProfileHash}.json`, v3CompactInput);
  const v3TamperedHash = 'd'.repeat(64);
  privateObjects.set(`engine-profile-v3-${v3TamperedHash}.json`, v3CompactInput);
  const v3OversizedPayload = 'x'.repeat(2 * 1024 * 1024 + 64);
  const v3OversizedHash = createHash('sha256').update(v3OversizedPayload).digest('hex');
  privateObjects.set(`engine-profile-v3-${v3OversizedHash}.json`, v3OversizedPayload);
  const recommendationBindings = {
    RECOMMENDATION_PROJECT_REF: 'a'.repeat(20), RECOMMENDATION_PUBLISHABLE_KEY: 'sb_publishable_synthetic',
    RECOMMENDATION_OWNER_ID: recommendationOwner, RECOMMENDATION_EMAIL: 'synthetic@example.test',
    RECOMMENDATION_PASSWORD: 'synthetic-password', RECOMMENDATION_PROFILE_SHA256: profileHash,
    RECOMMENDATION_BASELINE_SHA256: baselineHash,
  };
  try {
    const dist = join(temp, 'bundle');
    // On Windows the Wrangler child sometimes exits well after the bundle is written.
    execFileSync(process.execPath, [join(dirname(wrangler), '../bin/wrangler.js'), 'deploy', '--dry-run',
      '--config', config, '--env=', '--outdir', dist], { env: wranglerEnv, timeout: 35_000, stdio: 'pipe' });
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
        if (url.origin === `https://${'a'.repeat(20)}.supabase.co`) {
          assert.equal(request.headers.get('apikey'), recommendationBindings.RECOMMENDATION_PUBLISHABLE_KEY);
          if (url.pathname === '/auth/v1/token') {
            assert.equal(request.method, 'POST');
            assert.equal(url.searchParams.get('grant_type'), 'password');
            assert.deepEqual(await request.json(), { email: 'synthetic@example.test', password: 'synthetic-password' });
            return Response.json({ access_token: 'synthetic-supabase-token', expires_in: 3600 });
          }
          assert.equal(request.headers.get('Authorization'), 'Bearer synthetic-supabase-token');
          if (url.pathname === '/auth/v1/user') return Response.json({ id: recommendationOwner });
          if (url.pathname === '/rest/v1/rpc/observer_drive_profile') {
            assert.equal(request.method, 'POST');
            return Response.json({ asOf: new Date().toISOString(), shows: ['Observer favorite'] });
          }
          const reading = request.method === 'GET';
          const root = `/storage/v1/object/${reading ? 'authenticated/' : ''}streaming-history/${recommendationOwner}/`;
          assert(url.pathname.startsWith(root), 'Expected existing Supabase owner root');
          const name = url.pathname.slice(root.length);
          assert(!name.includes('/'), 'Expected flat private object key');
          if (reading) {
            return privateObjects.has(name)
              ? new Response(privateObjects.get(name), { headers: { 'Content-Type': 'application/json' } })
              : new Response(null, { status: 404 });
          }
          assert.equal(request.method, 'POST');
          assert.equal(request.headers.get('x-upsert'), 'false');
          const body = await request.text();
          privateWrites.push({ name, body });
          if (privateObjects.has(name)) return new Response(null, { status: 409 });
          privateObjects.set(name, body);
          return Response.json({ Key: name }, { status: 201 });
        }
        if (url.href === 'https://accounts.spotify.com/api/token') {
          const form = new URLSearchParams(await request.text());
          const grant = grants.get(form.get('code') ?? form.get('refresh_token'));
          assert(grant, 'Expected a configured synthetic Spotify grant');
          return Response.json(grant);
        }
        assert.equal(url.origin, 'https://api.spotify.com', 'Unexpected outbound destination');
        if (musicSpotifyDelayMs > 0) {
          musicSpotifyInFlight += 1;
          if (musicSpotifyInFlight > maxMusicSpotifyInFlight) maxMusicSpotifyInFlight = musicSpotifyInFlight;
          await new Promise(resolve => setTimeout(resolve, musicSpotifyDelayMs));
          musicSpotifyInFlight -= 1;
        }
        if (url.pathname === '/v1/me') return Response.json(issuedProfile);
        if (['PUT', 'POST'].includes(request.method) &&
            (url.pathname === '/v1/me/player' || url.pathname.startsWith('/v1/me/player/'))) {
          controls.push({ method: request.method, path: url.pathname, query: url.search });
          if (musicFixture && url.pathname === '/v1/me/player/queue') {
            if (queueFailure) return new Response(null, { status: queueFailure });
            queuedMusic.push(url.searchParams.get('uri'));
          }
          return new Response(null, { status: 204 });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/player') {
          if (musicFixture && noActiveMusicDevice) return new Response(null, { status: 204 });
          return Response.json({
            is_playing: true, progress_ms: 60_000, shuffle_state: true, repeat_state: 'off',
            device: { id: activeMusicDevice, is_active: true, is_private_session: false, is_restricted: false, name: 'Test device', type: 'computer', volume_percent: 50, supports_volume: true },
            item: { id: 'syntheticTrack', name: 'Synthetic track', uri: 'spotify:track:synthetic', duration_ms: 240_000, explicit: false,
              artists: [{ id: 'syntheticArtist', name: 'Synthetic artist', uri: 'spotify:artist:syntheticArtist' }],
              album: { id: 'syntheticAlbum', name: 'Synthetic album', uri: 'spotify:album:syntheticAlbum' } },
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/player/queue' && musicFixture) {
          if (queueReadFailure) return new Response(null, { status: 403 });
          return Response.json({ currently_playing: null, queue: queuedMusic.map(uri => ({ uri })) });
        }
        if (request.method === 'GET' && url.pathname === '/v1/tracks/syntheticTrack') {
          return Response.json({ id: 'syntheticTrack', uri: 'spotify:track:syntheticTrack',
            name: 'Synthetic recording', artists: [{ name: 'Artist' }],
            album: { id: 'album1', name: 'Album' }, duration_ms: 225146, explicit: false,
            external_ids: { isrc: 'USUM71211793' } });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/playlists') return Response.json({ items: [], total: 0, next: null });
        if (url.pathname === '/v1/me/tracks') {
          if (musicFixture) return Response.json({ items: musicTracks.map(track => ({ track })), total: musicTracks.length, next: null });
          if (!recommendationLibrary) return Response.json({ items: [], total: 0, next: null });
          const offset = Number(url.searchParams.get('offset'));
          assert.equal(url.searchParams.get('limit'), '50');
          libraryOffsets.push(offset);
          return Response.json({
            items: Array.from({ length: Math.min(50, 205 - offset) }, (_, index) => {
              const id = `synthetic${offset + index}`;
              return { added_at: '2026-01-01T00:00:00Z', track: {
                id, uri: `spotify:track:${id}`, name: `Synthetic track ${offset + index}`, is_local: false,
                artists: [{ id: 'syntheticArtist', name: 'Synthetic artist' }],
                album: { id: 'syntheticAlbum', name: 'Synthetic album' }, duration_ms: 240_000,
              } };
            }),
            total: 205, offset, limit: 50,
            next: offset + 50 < 205 ? `https://api.spotify.com/v1/me/tracks?offset=${offset + 50}&limit=50` : null,
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/search') {
          if (url.searchParams.get('type') === 'show') {
            return Response.json({ shows: { items: [{ id: 'a'.repeat(22), name: 'Observer favorite', images: [{ url: 'https://i.scdn.co/image/showtest', width: 256 }] }], total: 1 } });
          }
          return Response.json({ episodes: { items: [], total: 0 } });
        }
        if (request.method === 'GET' && url.pathname === '/v1/shows/' + 'a'.repeat(22) + '/episodes') {
          return Response.json({ items: [1, 2, 3, 4].map(n => ({
            id: String(n).repeat(22), name: 'Engineering story ' + n, description: 'A practical engineering episode.',
            duration_ms: 79 * 60_000, release_date: n === 2 ? recentRelease : '1999-11-20', release_date_precision: 'day',
            resume_point: { fully_played: n === 1 },
          })), total: 4 });
        }
        if (request.method === 'GET' && /^\/v1\/episodes\/[234]{22}$/.test(url.pathname)) {
          const id = url.pathname.split('/').pop();
          return Response.json({ id, duration_ms: 79 * 60_000,
            ...(id.startsWith('4') ? { release_date: '2026-10-01', release_date_precision: 'month' } : {}),
            resume_point: { fully_played: id.startsWith('3'), resume_position_ms: id.startsWith('2') ? 985000 : 0 } });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/player/recently-played') {
          if (musicFixture) {
            assert.equal(url.searchParams.get('limit'), url.searchParams.has('after') ? '50' : '20');
            return Response.json({ items: [
              { played_at: new Date(Date.now() - 8 * 60 * 60_000).toISOString(), track: musicTracks[3] },
              { played_at: new Date(Date.now() - 9 * 60 * 60_000).toISOString(), track: { ...musicTracks[6], uri: 'spotify:track:' + '8'.repeat(22) } },
            ] });
          }
          return Response.json({
            items: [{
              played_at: new Date(inputTime).toISOString(),
              track: {
                id: 'synthetic0', uri: 'spotify:track:synthetic0', name: 'Synthetic track 0', is_local: false,
                artists: [{ id: 'syntheticArtist', name: 'Synthetic artist' }],
                album: { id: 'syntheticAlbum', name: 'Synthetic album' }, duration_ms: 240_000,
              },
            }],
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/player/currently-playing') {
          return new Response(null, { status: 204 });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/episodes') {
          if (url.searchParams.get('limit') === '20') return Response.json({ items: [
            { episode: { id: v3DriveSavedId, uri: 'spotify:episode:' + v3DriveSavedId, name: 'Fresh Systems Episode',
              duration_ms: 40 * 60_000, release_date: recentRelease, release_date_precision: 'day',
              show: { name: 'Systems Craft', id: 'b'.repeat(22) }, resume_point: { fully_played: false, resume_position_ms: 0 } } },
            { episode: { id: v3EpSavedUnverifiedId, name: 'Unverified', duration_ms: 40 * 60_000,
              show: { name: 'Systems Craft' } } },
          ], total: 2, next: null });
          // Both v3EpActiveId and v3EpSavedUnverifiedId appear in saved_episodes WITHOUT resume_point
          // (exact reproduced audit scenario: hosted Worker MUST still call /v1/episodes/:id!).
          return Response.json({
            items: [
              {
                episode: {
                  id: v3EpActiveId, uri: `spotify:episode:${v3EpActiveId}`, name: 'Still Active V3 Episode',
                  duration_ms: 2_400_000, release_date: recentRelease, release_date_precision: 'day',
                  show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
                },
              },
              {
                episode: {
                  id: v3EpSavedUnverifiedId, uri: `spotify:episode:${v3EpSavedUnverifiedId}`, name: 'Saved Missing Scope Episode',
                  duration_ms: 2_700_000, release_date: recentRelease, release_date_precision: 'day',
                  show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
                },
              },
            ],
            total: 2, limit: 30, offset: 0, next: null,
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/episodes/' + v3DriveSavedId) {
          return Response.json({ id: v3DriveSavedId, name: 'Fresh Systems Episode', duration_ms: 40 * 60_000,
            release_date: recentRelease, release_date_precision: 'day',
            show: { name: 'Systems Craft', id: 'b'.repeat(22) }, resume_point: { fully_played: false, resume_position_ms: 0 } });
        }
        if (request.method === 'GET' && url.pathname === `/v1/episodes/${v3EpFinishedId}`) {
          return Response.json({
            id: v3EpFinishedId, uri: `spotify:episode:${v3EpFinishedId}`, name: 'Finished On Phone',
            duration_ms: 2_400_000, release_date: recentRelease, release_date_precision: 'day',
            show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
            resume_point: { fully_played: true, resume_position_ms: 2_400_000 },
          });
        }
        if (request.method === 'GET' && url.pathname === `/v1/episodes/${v3EpActiveId}`) {
          return Response.json({
            id: v3EpActiveId, uri: `spotify:episode:${v3EpActiveId}`, name: 'Still Active V3 Episode',
            duration_ms: 2_400_000, release_date: recentRelease, release_date_precision: 'day',
            show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
            resume_point: { fully_played: false, resume_position_ms: 1_500_000 },
          });
        }
        if (request.method === 'GET' && url.pathname === `/v1/episodes/${v3EpSavedUnverifiedId}`) {
          // Simulates missing user-read-playback-position scope (no resume_point returned)
          return Response.json({
            id: v3EpSavedUnverifiedId, uri: `spotify:episode:${v3EpSavedUnverifiedId}`, name: 'Saved Missing Scope Episode',
            duration_ms: 2_700_000, release_date: recentRelease, release_date_precision: 'day',
            show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/shows') {
          return Response.json({
            items: ['podcast', 'later'].map(id => ({ show: { id, name: 'Synthetic podcast' } })),
            total: 2, next: null,
          });
        }
        if (request.method === 'GET' && /^\/v1\/shows\/(podcast|later)\/episodes$/.test(url.pathname)) {
          if (episodeStatus === 429) return new Response(null, { status: 429, headers: { 'Retry-After': '12' } });
          return Response.json({
            items: [{ id: 'finished', uri: 'spotify:episode:finished', name: 'Synthetic episode', duration_ms: 100,
              resume_point: { fully_played: true, resume_position_ms: 0 } }],
            total: 1, next: null,
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/me/library/contains') {
          return Response.json(url.searchParams.get('uris').split(',').map(() => false));
        }
        if (request.method === 'PUT' && url.pathname === '/v1/me/library') {
          writes.push({ path: url.pathname, uris: url.searchParams.get('uris') });
          return new Response(null, { status: 204 });
        }
        if (request.method === 'GET' && url.pathname.endsWith('/items')) {
          return Response.json({ items: [], total: 0, limit: 100, offset: 0, next: null });
        }
        if (request.method === 'GET' && url.pathname.startsWith('/v1/playlists/')) {
          return Response.json({ ...playlist, id: url.pathname.split('/').at(-1) });
        }
        if (request.method === 'POST' && url.pathname === `/v1/playlists/${playlistId}/items`) {
          writes.push({ path: url.pathname, position: url.searchParams.get('position'), body: await request.json() });
          if (enteredPost) enteredPost();
          if (postGate) await postGate;
          return postBehavior();
        }
        if (request.method === 'PUT' && url.pathname === `/v1/playlists/${playlistId}`) {
          writes.push({ path: url.pathname, body: await request.json() });
          return new Response(null, { status: 204 });
        }
        if (['PUT', 'DELETE'].includes(request.method) && url.pathname === `/v1/playlists/${playlistId}/items`) {
          writes.push({ method: request.method, path: url.pathname, body: await request.json() });
          return Response.json({ snapshot_id: 'edited' });
        }
        if (request.method === 'POST' && url.pathname === '/v1/me/playlists') {
          writes.push({ path: url.pathname, body: await request.json() });
          return Response.json({ ...playlist, id: 'justCreated', name: 'Hosted mix', public: false }, { status: 201 });
        }
        if (request.method === 'POST' && url.pathname === '/v1/playlists/justCreated/items') {
          writes.push({ path: url.pathname, body: await request.json() });
          return Response.json({ snapshot_id: 'populated' }, { status: 201 });
        }
        if (request.method === 'PUT' && url.pathname === `/v1/playlists/${playlistId}/images`) {
          writes.push({ path: url.pathname, body: await request.text() });
          return new Response(null, { status: 202 });
        }
        throw new Error('Unexpected synthetic Spotify request');
      },
    };
    const options = (mode, pilotId = '', recommendations = {}) => convertV4MiniflareOptions({
      kvPersist: join(temp, 'kv'),
      durableObjectsPersist: join(temp, 'objects'),
      log: new NoOpLog(),
      workers: [{
        ...baseOptions,
        bindings: {
          MCP_ORIGIN: origin, OWNER_KEY: ownerKey, SPOTIFY_CLIENT_ID: 'a'.repeat(32),
          SPOTIFY_VAULT_KEY: 'b'.repeat(64), PLAYLIST_WRITE_MODE: mode, PLAYLIST_WRITE_PILOT_ID: pilotId,
          ...recommendations,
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
    const rpc = (token, method, params, headers = {}) => request('/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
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
    const consent = async ({ requestedWrite = false, approvedWrite = false, manage = false, library = false, libraryRead = false, control = false } = {}) => {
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
        scope: `${readScope} offline_access${requestedWrite ? ' ' + writeScope : ''}${control ? ' ' + controlScope : ''}`,
      });
      const approval = await request(`/authorize?${query}`);
      assert.equal(approval.status, 200);
      const page = await approval.text();
      assert.match(page, /name="playlistWrite" value="yes"/);
      assert.match(page, /name="playbackControl" value="yes"/);
      const handle = page.match(/name="handle" value="([^"]+)"/)?.[1];
      const cookie = approval.headers.get('Set-Cookie')?.split(';')[0];
      assert(handle && cookie);
      const approved = await formPost('/authorize', {
        handle, key: ownerKey, decision: 'approve',
        ...(approvedWrite ? { playlistWrite: 'yes' } : {}),
        ...(manage ? { playlistManage: 'yes' } : {}),
        ...(libraryRead ? { libraryRead: 'yes' } : {}),
        ...(library ? { libraryWrite: 'yes' } : {}),
        ...(control ? { playbackControl: 'yes' } : {}),
      }, { Origin: origin, Cookie: cookie });
      assert.equal(approved.status, 302, await approved.clone().text());
      const callback = new URL(approved.headers.get('Location'));
      assert.equal(callback.searchParams.get('state'), 'test-state');
      const code = callback.searchParams.get('code');
      assert(code);
      const tokens = await exchange(client_id, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, resource });
      return { ...tokens, client_id };
    };
    const enroll = async (code, write, profile, scopes, expanded = false, control = false) => {
      issuedProfile = profile;
      const grant = { access_token: `${code}-access`, refresh_token: `${code}-refresh`, scope: scopes, expires_in: 3600 };
      grants.set(code, grant);
      grants.set(grant.refresh_token, grant);
      const started = await formPost('/spotify/connect', {
        key: ownerKey, ...(write ? { playlistWrite: 'yes' } : {}),
        ...(expanded ? { libraryWrite: 'yes', playlistCover: 'yes' } : {}),
        ...(control ? { playbackControl: 'yes' } : {}),
      }, { Origin: origin });
      assert.equal(started.status, 303);
      const url = new URL(started.headers.get('Location'));
      assert.equal(url.origin, 'https://accounts.spotify.com');
      const expectedScopes = control
        ? (expanded ? allScopes : `${write ? writeScopes : readScopes} ${controlSpotifyScope}`)
        : (expanded ? expandedScopes : write ? writeScopes : readScopes);
      assert.equal(url.searchParams.get('scope'), expectedScopes);
      const cookie = started.headers.get('Set-Cookie')?.split(';')[0];
      const query = new URLSearchParams({ code, state: url.searchParams.get('state') });
      const callback = await request(`/spotify/callback?${query}`, { headers: { Cookie: cookie }, redirect: 'manual' });
      assert.equal(callback.status, 303);
      return new URL(callback.headers.get('Location'), origin).searchParams.get('status');
    };

    assert.equal((await call(null)).status, 401);
    const read = await consent({ requestedWrite: true });
    const scopedKey = createHmac('sha256', ownerKey).update('observer-drive-picker-v1').digest('hex');
    const android = (input, key = scopedKey) => {
      const body = JSON.stringify(input);
      return request('/observer/drive', { method: 'POST', body, headers: {
        Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)),
      } });
    };
    const saveKey = createHmac('sha256', ownerKey).update('observer-drive-save-v1').digest('hex');
    const savePicker = (input, key = saveKey) => {
      const body = JSON.stringify(input);
      return request('/observer/drive/saved', { method: 'PUT', body, headers: {
        Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)),
      } });
    };
    assert.equal((await savePicker({ expectedPick: 'invalid' }, scopedKey)).status, 401);
    assert.equal((await savePicker({ expectedPick: 'invalid', uri: 'spotify:track:fake' })).status, 400);
    assert.equal((await savePicker({ expectedPick: 'invalid' })).status, 403);
    assert.equal((await android({}, 'another-account')).status, 401);
    assert.equal(read.scope.includes(writeScope), false);
    assert.equal((await listed(read.access_token)).includes(mutation), false);
    assert.equal((await listed(read.access_token)).includes('pick_drive_podcast'), false);
    const beforeDeniedDrive = outbound.length;
    const deniedDrive = await rpc(read.access_token, 'tools/call', {
      name: 'pick_drive_podcast', arguments: { action: 'drive', topic: 'engineering', budgetMinutes: 30 },
    });
    assert.equal(deniedDrive.status, 403);
    assert.match(deniedDrive.headers.get('WWW-Authenticate') ?? '', /spotify:library-read/);
    assert.equal(outbound.length, beforeDeniedDrive);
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
    assert.equal((await listed(read.access_token)).length, 18);
    const trackTools = (await (await rpc(read.access_token, 'tools/list')).json()).result.tools;
    assert.equal(trackTools.find(t => t.name === 'get_track_details')?.annotations?.readOnlyHint, true);
    const details = JSON.parse((await tool(await call(read.access_token, { trackId: 'syntheticTrack' }, 'get_track_details'))).text);
    assert.equal(details.requestedTrackId, 'syntheticTrack');
    assert.equal(details.isrc, 'USUM71211793');
    assert.equal(details.relinked, false);

    assert.equal((await listed(read.access_token)).includes('pick_drive_podcast'), false);
    assert.equal((await listed(read.access_token)).includes('control_playback'), false);
    assert.equal((await listed(read.access_token)).includes('get_listened_episodes'), false);
    const playback = JSON.parse((await tool(await rpc(read.access_token, 'tools/call', {
      name: 'get_playback_state', arguments: {},
    }))).text);
    assert.equal(playback.available, true);
    assert.equal(playback.item.id, 'syntheticTrack');
    assert.equal(playback.progress.percent, 25);
    assert.equal(playback.device.id, 'dev1');
    assert.equal((await call(token, {}, 'remove_playlist_items')).status, 403);
    assert.equal((await call(read.access_token, {}, 'get_liked_tracks')).status, 403);
    assert.equal((await call(read.access_token, {}, 'get_listened_episodes')).status, 403);
    const manager = (await consent({ manage: true, library: true, control: true })).access_token;
    const libraryReader = await consent({ libraryRead: true });
    assert((await listed(libraryReader.access_token)).includes('pick_drive_podcast'));
    const drive = async args => tool(await rpc(libraryReader.access_token, 'tools/call', { name: 'pick_drive_podcast', arguments: args }));
    const canary = await consent({ library: true });
    const fullList = await (await rpc(manager, 'tools/list')).json();
    assert.equal(fullList.result.tools.length, 37);
    assert(fullList.result.tools.some(t => t.name === 'control_playback'));
    assert(fullList.result.tools.some(t => t.name === 'get_listened_episodes'));
    const cover = fullList.result.tools.find(t => t.name === 'set_playlist_cover');
    assert(cover?.inputSchema.properties.jpegBase64);
    assert(!cover.inputSchema.properties.imagePath);
    assert.match((await tool(await call(manager, {}, 'get_liked_tracks'))).text, /Spotify library permission is missing/);
    assert.match((await tool(await call(manager, {}, 'get_listened_episodes'))).text, /Spotify library permission is missing/);
    assert.equal(await enroll('legacy-library', true, profile, allScopes.replace(' user-read-playback-position', ''), true, true), 'missing-scopes');
    assert.equal(await enroll('expanded', true, profile, allScopes, true, true), 'write-connected');
    await runtime.setOptions(options('owned', '', recommendationBindings));
    const firstDrive = JSON.parse((await drive({ topic: 'engineering', budgetMinutes: 30 })).text);
    assert.equal(firstDrive.minutes, 79);
    assert.equal(firstDrive.spotifyEpisodeId, '2'.repeat(22)); // Spotify finished episode 1.
    assert.equal(firstDrive.durationLabel, 'Good across several drives');
    assert.equal(firstDrive.startSeconds, 985);
    assert.equal(firstDrive.showArtworkUrl, 'https://i.scdn.co/image/showtest');
    assert.equal(firstDrive.spotifyShowId, 'a'.repeat(22));
    assert.equal(firstDrive.releaseDate, recentRelease);
    assert.deepEqual({ ...firstDrive.spotifyProgress, checkedAt: true },
      { positionSeconds: 985, totalSeconds: 4740, checkedAt: true });
    const beforeContinue = outbound.length;
    const continuedDrive = JSON.parse((await drive({ action: 'continue' })).text);
    assert.equal(continuedDrive.startSeconds, 985);
    assert.equal(outbound.length, beforeContinue, 'a recent Spotify position is reused');
    const beforeRotate = outbound.length;
    const rotate = { action: 'another', expectedPick: firstDrive.pickId, requestId: 'rotate-test' };
    const nextDrive = (await (await android(rotate)).json()).pick;
    assert.equal(nextDrive.spotifyEpisodeId, '4'.repeat(22));
    assert.equal(nextDrive.releaseDate, '2026-10');
    assert.deepEqual(JSON.parse((await drive(rotate)).text), nextDrive);
    assert.equal((await android({ ...rotate, requestId: 'other-request' })).status, 409);
    assert.deepEqual(outbound.slice(beforeRotate), ['GET /v1/episodes/' + '3'.repeat(22), 'GET /v1/episodes/' + '4'.repeat(22)],
      'skip an episode completed since catalog discovery without rereading Observer or refetching retries');

    assert.equal((await savePicker({ expectedPick: firstDrive.pickId })).status, 409);
    const beforePickerSave = writes.length;
    const pickerSave = await savePicker({ expectedPick: nextDrive.pickId });
    assert.equal(pickerSave.status, 200);
    assert.deepEqual(await pickerSave.json(), { saved: true });
    assert.deepEqual(writes.slice(beforePickerSave), [{ path: '/v1/me/library', uris: 'spotify:episode:' + nextDrive.spotifyEpisodeId }]);
    const recent = (await (await android({ releaseRange: 'month' })).json()).pick;
    assert.equal(recent.spotifyEpisodeId, '2'.repeat(22));
    assert.equal(recent.releaseDate, recentRelease);
    const exhausted = await android({ action: 'another', expectedPick: recent.pickId, requestId: 'range-empty' });
    assert.equal(exhausted.status, 200);
    assert.equal((await exhausted.json()).pick, null);
    assert.equal((await android({ releaseRange: 'not-supported' })).status, 409);
    const listened = await tool(await call(manager, {}, 'get_listened_episodes'));
    assert.equal(listened.isError, false);
    assert.equal(JSON.parse(listened.text).episodes[0].completionPercent, 100);
    assert.equal(JSON.parse(listened.text).scan.matchingEpisodesDiscovered, 1);
    episodeStatus = 429;
    const beforeRateLimit = outbound.length;
    const rateLimited = await tool(await call(manager, {}, 'get_listened_episodes'));
    assert.equal(rateLimited.isError, true);
    assert.equal(JSON.parse(rateLimited.text).scan.partialFailures[0].retryAfterSeconds, 12);
    assert.deepEqual(outbound.slice(beforeRateLimit), ['GET /v1/me/shows', 'GET /v1/shows/podcast/episodes']);
    episodeStatus = 200;
    const control = JSON.parse((await tool(await rpc(manager, 'tools/call', {
      name: 'control_playback', arguments: { action: 'pause', deviceId: 'syntheticDevice' },
    }))).text);
    assert.deepEqual(control, { action: 'pause', status: 'ok', deviceId: 'syntheticDevice' });
    assert.deepEqual(controls.at(-1), { method: 'PUT', path: '/v1/me/player/pause', query: '?device_id=syntheticDevice' });
    assert.deepEqual(JSON.parse((await tool(await call(manager, {}, 'get_liked_tracks'))).text).items, []);
    assert.equal(JSON.parse((await tool(await call(read.access_token, {}, 'get_playlist_summary'))).text).snapshotId, 'before');

    const beforeLibrary = writes.length;
    const previewSave = await tool(await call(manager, { uris: [uris[0]], dryRun: true }, 'add_liked_tracks'));
    assert.equal(JSON.parse(previewSave.text).dryRun, true);
    assert.equal(writes.length, beforeLibrary);
    const saveLiked = await tool(await call(manager, { uris: [uris[0]] }, 'add_liked_tracks'));
    assert.deepEqual(JSON.parse(saveLiked.text).addedUris, [uris[0]]);
    assert.deepEqual(writes.at(-1), { path: '/v1/me/library', uris: uris[0] });
    const savePodcast = await tool(await rpc(manager, 'tools/call', {
      name: 'save_episode', arguments: { episodeUris: [uris[1]], dryRun: false },
    }));
    assert.equal(savePodcast.isError, false, savePodcast.text);
    assert.deepEqual(writes.at(-1), { path: '/v1/me/library', uris: uris[1] });

    const beforePlaylist = writes.length;
    assert.match((await tool(await call(manager, { public: true }, 'update_playlist_details'))).text, /unpublished/);
    assert.match((await tool(await call(manager, { name: 'Published', public: true }, 'create_playlist'))).text, /unpublished/);
    const oldPlaylist = playlist;
    playlist = { ...playlist, public: true };
    assert.match((await tool(await call(manager, {}, 'replace_playlist_items'))).text, /playlist you own.*unpublished/);
    playlist = oldPlaylist;
    assert.match((await tool(await call(manager, { expectedSnapshotId: 'stale' }, 'remove_playlist_items'))).text, /snapshot mismatch/i);
    assert.equal(writes.length, beforePlaylist);
    assert.equal((await tool(await call(manager, { name: 'New name' }, 'update_playlist_details'))).isError, false);
    assert.deepEqual(writes.at(-1), { path: `/v1/playlists/${playlistId}`, body: { name: 'New name' } });
    assert.equal((await tool(await call(manager, { snapshotId: 'before' }, 'remove_playlist_items'))).isError, false);
    assert.equal(writes.at(-1).method, 'DELETE');
    assert.equal(writes.at(-1).body.snapshot_id, 'before');
    assert.equal((await tool(await call(manager, {
      rangeStart: 0, insertBefore: 2, snapshotId: 'before',
    }, 'reorder_playlist_items'))).isError, false);
    assert.deepEqual(writes.at(-1).body, { range_start: 0, insert_before: 2, snapshot_id: 'before' });
    postBehavior = () => Response.json({ snapshot_id: 'after' }, { status: 201 });
    const addedUnique = await tool(await call(manager, { uris: [uris[0], uris[0]] }, 'add_unique_playlist_items'));
    assert.equal(addedUnique.isError, false, addedUnique.text);
    assert.deepEqual(writes.at(-1).body, { uris: [uris[0]] });
    assert.equal((await tool(await call(manager, { uris: [] }, 'replace_playlist_items'))).isError, false);
    assert.deepEqual(writes.at(-1).body, { uris: [] });
    const created = await tool(await call(manager, {
      name: 'Hosted mix', public: false, trackUris: [uris[0]], allowDuplicateName: true, coverArt: false,
    }, 'create_playlist'));
    assert.equal(created.isError, false, created.text);
    assert.equal(writes.at(-2).body.public, false);
    assert.deepEqual(writes.at(-1), { path: '/v1/playlists/justCreated/items', body: { uris: [uris[0]] } });
    assert.equal((await tool(await call(manager, { imagePath: '/arbitrary.jpg' }, 'set_playlist_cover'))).isError, true);
    // Build a structural JPEG fixture with a comment to exceed the usual 16 KiB request limit.
    const comment = Buffer.alloc(20_000);
    comment.writeUInt16BE(0xfffe);
    comment.writeUInt16BE(comment.length - 2, 2);
    const frame = Buffer.from('ffc0000b080001000101011100', 'hex');
    const scan = Buffer.from('ffda0008010100003f0000ffd9', 'hex');
    const jpegBase64 = Buffer.concat([Buffer.from('ffd8', 'hex'), comment, frame, scan]).toString('base64');
    assert.equal((await tool(await call(manager, { jpegBase64, dryRun: false }, 'set_playlist_cover'))).isError, false);
    assert.equal(writes.at(-1).body, jpegBase64);
    assert.equal((await call(manager, { extra: jpegBase64 })).status, 413);
    assert.equal((await rpc(manager, 'tools/call', { name: 'pick_drive_podcast', arguments: { topic: jpegBase64 } })).status, 413);
    assert.equal((await call(token, { jpegBase64 }, 'set_playlist_cover')).status, 413);

    await runtime.setOptions(options('off'));
    assert.equal((await listed(token)).includes(mutation), false);
    assert(!(await listed(manager)).includes('add_liked_tracks'));
    assert((await listed(manager)).includes('get_liked_tracks'));
    const beforeOff = outbound.length;
    assert.equal((await tool(await call(token))).isError, true);
    assert.equal(outbound.length, beforeOff);
    assert.equal((await tool(await rpc(read.access_token, 'tools/call', { name: 'list_my_playlists', arguments: { limit: 1 } }))).isError, false);

    const recommendationNames = ['get_personal_recommendations', 'submit_recommendation_feedback'];
    const recommendationCall = (accessToken, name, args = {}) => rpc(accessToken, 'tools/call',
      { name, arguments: args });
    const canaryOptions = clientId => options('off', '', {
      ...recommendationBindings, RECOMMENDATIONS_ENABLED: 'canary', RECOMMENDATION_CANARY_CLIENT_ID: clientId,
    });
    await runtime.setOptions(canaryOptions(read.client_id));
    for (const name of recommendationNames) {
      assert(!(await listed(read.access_token)).includes(name), 'Matching client still needs library-read approval');
      const beforeDenied = outbound.length;
      assert.equal((await recommendationCall(read.access_token, name, { canary: true })).status, 403);
      assert.equal(outbound.length, beforeDenied);
    }

    await runtime.setOptions(canaryOptions(canary.client_id));
    const canaryDiscovery = await rpc(canary.access_token, 'tools/list');
    assert.equal(canaryDiscovery.status, 200);
    const canaryTools = (await canaryDiscovery.json()).result.tools;
    for (const name of recommendationNames) {
      const schema = canaryTools.find(tool => tool.name === name)?.inputSchema;
      assert(schema);
      assert(schema.required.includes('canary'));
      const marker = schema.properties.canary;
      assert.deepEqual(marker.const === undefined ? marker.enum : [marker.const], [true]);
      assert(!(await listed(manager)).includes(name), 'Other library-approved owner clients cannot discover canary tools');
      const beforeDenied = outbound.length;
      assert.equal((await recommendationCall(manager, name, { canary: true })).status, 412);
      assert.equal((await recommendationCall(canary.access_token, name)).status, 412);
      for (const canaryMarker of [false, null, 'true', 1, {}, []]) {
        assert.equal((await recommendationCall(canary.access_token, name, { canary: canaryMarker })).status, 412);
      }
      assert.equal((await rpc(canary.access_token, 'tools/call', { name, arguments: {} },
        { 'X-Spotify-Recommendation-Mode': 'canary' })).status, 412, 'A request header cannot replace the argument marker');
      assert.equal((await recommendationCall(null, name, { canary: true })).status, 401);
      assert.equal(outbound.length, beforeDenied, 'Denied calls must not reach Spotify or Supabase');
    }
    recommendationLibrary = true;
    const spotifyWritesBeforeCanary = writes.length;
    const controlsBeforeCanary = controls.length;
    const continuedResponse = await recommendationCall(canary.access_token, recommendationNames[0], { pairs: 2, canary: true });
    const continued = await tool(continuedResponse);
    assert.equal(continued.isError, false, continued.text);
    const progress = JSON.parse(continued.text);
    assert.equal(progress.status, 'continue');
    assert.equal(progress.scanned, 200);
    assert.equal(progress.total, 205);
    assert(!('recommendations' in progress), 'No partial recommendations before completing library coverage');
    assert.deepEqual(libraryOffsets, [0, 50, 100, 150]);
    assert.equal(privateWrites.length, 0);

    const ready = await tool(await recommendationCall(canary.access_token, recommendationNames[0], {
      continuationId: progress.continuationId, canary: true,
    }));
    assert.equal(ready.isError, false, ready.text);
    const trial = JSON.parse(ready.text);
    assert.equal(trial.status, 'ready');
    assert.equal(trial.trialId, progress.continuationId);
    assert.equal(trial.libraryRows, 205);
    assert.equal(trial.eligibleRows, 205);
    assert.equal(trial.recommendations.length, 4);
    assert.equal(new Set(trial.recommendations.map(item => item.uri)).size, 4);
    assert.deepEqual(libraryOffsets, [0, 50, 100, 150, 200]);
    assert.doesNotMatch(ready.text, /"(?:arm|rank|score|profileHash|baselineHash|algorithm)"/);
    for (const item of trial.recommendations) {
      assert.deepEqual(Object.keys(item).sort(), ['album', 'artists', 'durationMs', 'name', 'recommendationId', 'uri']);
      assert.match(item.uri, /^spotify:track:synthetic\d+$/);
    }
    const trialKey = `recommendation-canary-trial-${trial.trialId}.json`;
    assert.deepEqual(privateWrites.map(write => write.name), [trialKey]);
    const storedTrial = JSON.parse(privateObjects.get(trialKey));
    assert.equal(storedTrial.profileHash, profileHash);
    assert.equal(storedTrial.baselineHash, baselineHash);
    assert.equal(storedTrial.items.filter(item => item.arm === 'v1').length, 2);
    assert.equal(storedTrial.items.filter(item => item.arm === 'history-only-v2').length, 2);
    assert(storedTrial.items.every(item => Number.isFinite(item.rank)));
    assert.deepEqual(storedTrial.items.map(item => item.id), trial.recommendations.map(item => item.recommendationId));
    const writesBeforeRetry = privateWrites.length;
    const retry = await tool(await recommendationCall(canary.access_token, recommendationNames[0], {
      continuationId: trial.trialId, canary: true,
    }));
    assert.equal(retry.isError, false, retry.text);
    assert.deepEqual(JSON.parse(retry.text), trial);
    assert.equal(privateWrites.length, writesBeforeRetry);
    assert.equal(libraryOffsets.length, 5);

    const feedbackArgs = {
      trialId: trial.trialId, recommendationId: trial.recommendations[0].recommendationId,
      fit: 'yes', replay: 'somewhat',
    };
    const feedbackKey = `recommendation-canary-feedback-${feedbackArgs.recommendationId}.json`;
    const feedback = await tool(await recommendationCall(canary.access_token, recommendationNames[1], { ...feedbackArgs, canary: true }));
    assert.equal(feedback.isError, false, feedback.text);
    const feedbackBody = privateObjects.get(feedbackKey);
    assert.deepEqual(JSON.parse(feedbackBody), {
      schemaVersion: 1, trialId: trial.trialId, itemId: feedbackArgs.recommendationId, fit: 'yes', replay: 'somewhat',
    });
    const identical = await tool(await recommendationCall(canary.access_token, recommendationNames[1], { ...feedbackArgs, canary: true }));
    assert.equal(identical.isError, false, identical.text);
    assert.deepEqual(JSON.parse(identical.text), JSON.parse(feedback.text));
    assert.equal(privateObjects.get(feedbackKey), feedbackBody);
    const conflict = await tool(await recommendationCall(canary.access_token, recommendationNames[1], {
      ...feedbackArgs, fit: 'no', canary: true,
    }));
    assert.equal(conflict.isError, true);
    assert.equal(privateObjects.get(feedbackKey), feedbackBody, 'Conflicting verdict cannot overwrite immutable feedback');
    assert.deepEqual(privateWrites.map(write => write.name), [trialKey, feedbackKey, feedbackKey, feedbackKey]);
    assert(privateWrites.every(write => /^recommendation-canary-(trial|feedback)-[a-f0-9-]+(?:-[1-9][0-9]?)?\.json$/.test(write.name)));
    assert.equal(writes.length, spotifyWritesBeforeCanary);
    assert.equal(controls.length, controlsBeforeCanary);

    // Recreate the canary runtime to check the snapshot works across DO restarts.
    await runtime.setOptions(canaryOptions(canary.client_id));
    const warmResult = await tool(await recommendationCall(canary.access_token, recommendationNames[0], {
      pairs: 2, canary: true,
    }));
    assert.equal(warmResult.isError, false, warmResult.text);
    const warmTrial = JSON.parse(warmResult.text);
    assert.equal(warmTrial.status, 'ready');
    assert.equal(warmTrial.librarySource, 'cache');
    assert.equal(warmTrial.libraryRows, 205);
    assert.equal(warmTrial.eligibleRows, 205);
    assert.notEqual(warmTrial.trialId, trial.trialId);
    assert.equal(libraryOffsets.length, 5, 'Warm trials make no Spotify library calls');

    const refreshResult = await tool(await recommendationCall(canary.access_token, recommendationNames[0], {
      pairs: 2, canary: true, refreshLibrary: true,
    }));
    assert.equal(refreshResult.isError, false, refreshResult.text);
    const refresh = JSON.parse(refreshResult.text);
    assert.equal(refresh.status, 'continue');
    assert.equal(refresh.librarySource, 'spotify');
    const refreshedResult = await tool(await recommendationCall(canary.access_token, recommendationNames[0], {
      canary: true, continuationId: refresh.continuationId,
    }));
    assert.equal(refreshedResult.isError, false, refreshedResult.text);
    const refreshedTrial = JSON.parse(refreshedResult.text);
    assert.equal(refreshedTrial.status, 'ready');
    assert.equal(refreshedTrial.libraryRows, 205);
    assert.equal(refreshedTrial.librarySource, 'spotify');
    assert.deepEqual(libraryOffsets, [0, 50, 100, 150, 200, 0, 50, 100, 150, 200]);

    await runtime.setOptions(options('off', '', {
      ...recommendationBindings, RECOMMENDATIONS_ENABLED: 'true', RECOMMENDATION_CANARY_CLIENT_ID: canary.client_id,
    }));
    const productionLists = await Promise.all([canary.access_token, manager].map(async accessToken =>
      (await (await rpc(accessToken, 'tools/list')).json()).result.tools));
    for (const name of recommendationNames) {
      for (const tools of productionLists) {
        const schema = tools.find(tool => tool.name === name)?.inputSchema;
        assert(schema, 'Both the same canary client and normal clients discover production tools');
        assert(!Object.hasOwn(schema.properties, 'canary'), 'Production schemas have no canary marker');
        assert(!schema.required?.includes('canary'));
      }
      const beforeDenied = outbound.length;
      for (const accessToken of [canary.access_token, manager]) {
        for (const canaryMarker of [true, false, null, 'true', 1, {}, []]) {
          assert.equal((await recommendationCall(accessToken, name, { ...feedbackArgs, canary: canaryMarker })).status, 412);
        }
      }
      assert.equal(outbound.length, beforeDenied);
    }
    for (const accessToken of [canary.access_token, manager]) {
      const productionFeedback = await tool(await recommendationCall(accessToken, recommendationNames[1], feedbackArgs));
      assert.equal(productionFeedback.isError, true, 'Production cannot read a canary trial');
    }
    assert.equal(privateWrites.length, 6, 'No production records were written');

    const browserPost = (action, data, session, from = origin) => request('/trial/'+action, {
      method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json',
        ...(session && { Cookie: session }) }, body: JSON.stringify(data),
    });
    const page = await request('/trial');
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('Cache-Control'), 'no-store');
    assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    assert.match(await page.text(), /Observer password/);
    const script = await request('/trial/app.js');
    assert.equal(script.status, 200);
    assert.match(await script.text(), /Open in Spotify/);
    const beforeWeb = outbound.length;
    assert.equal((await browserPost('start', {})).status, 401);
    assert.equal((await browserPost('feedback', feedbackArgs)).status, 401);
    assert.equal((await browserPost('start', {}, '__Host-spotify-trial='+'0'.repeat(64))).status, 401);
    const loginArgs = { email: 'synthetic@example.test', password: 'synthetic-password' };
    assert.equal((await browserPost('login', loginArgs, undefined, 'https://other.invalid')).status, 403);
    assert.equal((await browserPost('login', { ...loginArgs, password: 'incorrect' })).status, 401);
    assert.equal(outbound.length, beforeWeb, 'Denied browser requests never call external APIs');
    const loggedIn = await browserPost('login', loginArgs);
    assert.equal(loggedIn.status, 200);
    const cookieHeader = loggedIn.headers.get('Set-Cookie');
    assert.match(cookieHeader, /^__Host-spotify-trial=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600$/);
    const sessionCookie = cookieHeader.split(';')[0];
    assert.deepEqual(await loggedIn.json(), { signedIn: true });
    assert.equal((await browserPost('start', {}, sessionCookie, 'https://other.invalid')).status, 403);
    const webCold = await browserPost('start', {}, sessionCookie);
    assert.equal(webCold.status, 200);
    const webProgress = await webCold.json();
    assert.equal(webProgress.status, 'continue');
    assert.equal(webProgress.librarySource, 'spotify');
    const webDone = await browserPost('start', { continuationId: webProgress.continuationId }, sessionCookie);
    assert.equal(webDone.status, 200);
    const webTrial = await webDone.json();
    assert.equal(webTrial.status, 'ready');
    assert.equal(webTrial.libraryRows, 205);
    assert.equal(webTrial.recommendations.length, 2);
    assert(!webTrial.recommendations.some(item => Object.hasOwn(item,'arm')||Object.hasOwn(item,'rank')));
    const webFeedback = { trialId:webTrial.trialId, recommendationId:webTrial.recommendations[0].recommendationId, fit:'yes', replay:'unsure' };
    assert.equal((await browserPost('feedback', webFeedback, sessionCookie)).status, 200);
    assert.equal((await browserPost('feedback', webFeedback, sessionCookie)).status, 200);
    assert.equal((await browserPost('feedback', { ...webFeedback, fit:'no' }, sessionCookie)).status, 409);
    const roundTrip = await browserPost('start', { continuationId: webTrial.trialId }, sessionCookie);
    assert.deepEqual(await roundTrip.json(), webTrial);
    const readsBeforeWebWarm = libraryOffsets.length;
    const webWarm = await browserPost('start', {}, sessionCookie);
    assert.equal(webWarm.status, 200);
    assert.equal((await webWarm.json()).librarySource, 'cache');
    assert.equal(libraryOffsets.length, readsBeforeWebWarm);
    const loggedOut = await browserPost('logout', {}, sessionCookie);
    assert.equal(loggedOut.status, 200);
    assert.match(loggedOut.headers.get('Set-Cookie'), /Max-Age=0/);
    assert.equal((await browserPost('start', {}, sessionCookie)).status, 401);
    const throttled = [];
    for(let i=0;i<17;i++)throttled.push((await browserPost('login', { ...loginArgs, password: 'incorrect' })).status);
    assert(throttled.includes(429), 'Repeated password guesses are rate limited');
    assert.equal(writes.length, spotifyWritesBeforeCanary);
    assert.equal(controls.length, controlsBeforeCanary);

    // ---- Hosted V3 Adaptive Listening Engine integration & fail-closed checks ----
    const v3Tools = ['recommend_music', 'recommend_podcasts', 'inspect_taste_profile'];
    const v3BaseBindings = {
      RECOMMENDATION_PROJECT_REF: recommendationBindings.RECOMMENDATION_PROJECT_REF,
      RECOMMENDATION_PUBLISHABLE_KEY: recommendationBindings.RECOMMENDATION_PUBLISHABLE_KEY,
      RECOMMENDATION_OWNER_ID: recommendationBindings.RECOMMENDATION_OWNER_ID,
      RECOMMENDATION_EMAIL: recommendationBindings.RECOMMENDATION_EMAIL,
      RECOMMENDATION_PASSWORD: recommendationBindings.RECOMMENDATION_PASSWORD,
      RECOMMENDATION_V3_PROFILE_SHA256: v3ProfileHash,
    };

    // 1. Default OFF: hidden from tools/list and fail-closed with 412 and zero outbound calls
    await runtime.setOptions(options('off'));
    const beforeV3Off = outbound.length;
    for (const name of v3Tools) {
      assert(!(await listed(manager)).includes(name), 'V3 tools must be hidden when disabled');
      assert.equal((await recommendationCall(manager, name, {})).status, 412);
    }
    assert.equal(outbound.length, beforeV3Off, 'Disabled V3 calls must not reach Spotify or Supabase');

    // 2. Canary mode + client missing library-read scope -> hidden & 403 with zero outbound calls
    const v3CanaryOptions = (clientId, hash = v3ProfileHash) => options('off', '', {
      ...v3BaseBindings,
      RECOMMENDATION_V3_PROFILE_SHA256: hash,
      RECOMMENDATION_V3_ENABLED: 'canary',
      RECOMMENDATION_V3_CANARY_CLIENT_ID: clientId,
    });
    await runtime.setOptions(v3CanaryOptions(read.client_id));
    for (const name of v3Tools) {
      assert(!(await listed(read.access_token)).includes(name), 'V3 tools require library-read OAuth scope');
      const beforeScopeDeny = outbound.length;
      assert.equal((await recommendationCall(read.access_token, name, { canary: true })).status, 403);
      assert.equal(outbound.length, beforeScopeDeny);
    }

    // 3. Canary mode + authorized canary client: schema, wrong-client/marker 412, unauth 401
    await runtime.setOptions(v3CanaryOptions(canary.client_id));
    const v3CanaryList = (await (await rpc(canary.access_token, 'tools/list')).json()).result.tools;
    for (const name of v3Tools) {
      const schema = v3CanaryList.find(t => t.name === name)?.inputSchema;
      assert(schema, `Canary client should discover ${name}`);
      assert(schema.required.includes('canary'));
      assert(!(await listed(manager)).includes(name), 'Non-canary clients must not discover V3 canary tools');
      const beforeCanaryDeny = outbound.length;
      assert.equal((await recommendationCall(manager, name, { canary: true })).status, 412);
      assert.equal((await recommendationCall(canary.access_token, name, {})).status, 412);
      assert.equal((await recommendationCall(canary.access_token, name, { canary: false })).status, 412);
      assert.equal((await recommendationCall(null, name, { canary: true })).status, 401);
      assert.equal(outbound.length, beforeCanaryDeny, 'Denied V3 calls must make zero outbound requests');
    }

    // 4. Fail-closed on SHA-256 digest mismatch (must error before touching Spotify)
    await runtime.setOptions(v3CanaryOptions(canary.client_id, v3TamperedHash));
    const beforeTampered = outbound.length;
    const tamperedRes = await tool(await recommendationCall(canary.access_token, 'inspect_taste_profile', { canary: true }));
    assert.equal(tamperedRes.isError, true, 'Tampered V3 profile digest must fail closed');
    assert.match(tamperedRes.text, /digest mismatch/i);
    assert(!outbound.slice(beforeTampered).some(call => / \/v1\//.test(call)), 'Digest mismatch must never call Spotify');

    // 5. Fail-closed on oversized (> 2 MiB) V3 profile object
    await runtime.setOptions(v3CanaryOptions(canary.client_id, v3OversizedHash));
    const beforeOversized = outbound.length;
    const oversizedRes = await tool(await recommendationCall(canary.access_token, 'recommend_music', { canary: true }));
    assert.equal(oversizedRes.isError, true, 'Oversized >2 MiB V3 profile must fail closed');
    assert.match(oversizedRes.text, /size limit/i);
    assert(!outbound.slice(beforeOversized).some(call => / \/v1\//.test(call)), 'Oversized profile must never call Spotify');

    // 6. Live V3 execution in canary mode with verified compact profile & mocked Spotify
    await runtime.setOptions(v3CanaryOptions(canary.client_id, v3ProfileHash));
    const inspectV3 = await tool(await recommendationCall(canary.access_token, 'inspect_taste_profile', { canary: true, topN: 5 }));
    assert.equal(inspectV3.isError, false, inspectV3.text);
    const inspectBody = JSON.parse(inspectV3.text);
    assert.equal(inspectBody.loaded, true);
    assert.equal(inspectBody.music.uniqueTracks, 2);
    assert.equal(inspectBody.podcast.uniqueShows, 1);

    const musicV3 = await tool(await recommendationCall(canary.access_token, 'recommend_music', { canary: true, mode: 'adaptive', limit: 5 }));
    assert.equal(musicV3.isError, false, musicV3.text);
    const musicBody = JSON.parse(musicV3.text);
    assert.equal(musicBody.profileLoaded, true);
    assert(musicBody.recommendations.length > 0);
    assert(musicBody.recommendations[0].primaryReason);

    const podcastV3 = await tool(await recommendationCall(canary.access_token, 'recommend_podcasts', {
      canary: true, mode: 'resume', releaseRange: 'month', limit: 5,
    }));
    assert.equal(podcastV3.isError, false, podcastV3.text);
    const podcastBody = JSON.parse(podcastV3.text);
    assert.equal(podcastBody.profileLoaded, true);
    assert.equal(podcastBody.rankingStrategy, 'decayed_show_hours_90d');
    // Live Spotify verification: v3EpFinishedId (fully_played: true) and v3EpSavedUnverifiedId (no resume_point)
    // MUST BOTH be omitted; v3EpActiveId (already in saved_episodes without resume_point!) MUST be verified via getEpisode and surfaced
    assert.deepEqual(podcastBody.recommendations.map(r => r.uri), [`spotify:episode:${v3EpActiveId}`]);
    assert.equal(podcastBody.recommendations[0].episodeStatus, 'in_progress');
    assert.equal(podcastBody.recommendations[0].progressSource, 'spotify_live');
    assert.equal(podcastBody.recommendations[0].verifiedWithSpotify, true);
    assert.equal(podcastBody.recommendations[0].remainingMinutes, 15);
    assert.equal(podcastBody.filteredUnverifiedResumeCount, 1);

    // Auto mode: unverified saved episode stays explicitly unknown (NEVER bucket='resume' or fabricated 40%/27 min)
    const podcastAutoV3 = await tool(await recommendationCall(canary.access_token, 'recommend_podcasts', {
      canary: true, mode: 'auto', releaseRange: 'month', limit: 5,
    }));
    assert.equal(podcastAutoV3.isError, false, podcastAutoV3.text);
    const podcastAutoBody = JSON.parse(podcastAutoV3.text);
    const hostedUnverified = podcastAutoBody.recommendations.find(r => r.uri === `spotify:episode:${v3EpSavedUnverifiedId}`);
    assert(hostedUnverified, 'Expected unverified saved episode in auto mode');
    assert.notEqual(hostedUnverified.bucket, 'resume');
    assert.equal(hostedUnverified.episodeStatus, 'unknown');
    assert.equal(hostedUnverified.progressSource, 'unknown');
    assert.equal(hostedUnverified.verifiedWithSpotify, false);
    assert.equal(hostedUnverified.completionPercent, null);
    assert.equal(hostedUnverified.remainingMinutes, null);
    assert.doesNotMatch(hostedUnverified.primaryReason, /resume|40%|27 min/i);

    // 7. Live mode: both manager & canary discover V3 tools without canary arg; passing canary fails with 412
    await runtime.setOptions(options('off', '', {
      ...v3BaseBindings,
      RECOMMENDATION_V3_ENABLED: 'true',
      RECOMMENDATION_V3_CANARY_CLIENT_ID: canary.client_id,
    }));
    const v3LiveList = (await (await rpc(manager, 'tools/list')).json()).result.tools;
    for (const name of v3Tools) {
      const schema = v3LiveList.find(t => t.name === name)?.inputSchema;
      assert(schema, `Live mode exposes ${name} to scoped clients`);
      assert(!Object.hasOwn(schema.properties, 'canary'));
      assert.equal((await recommendationCall(manager, name, { canary: true })).status, 412);
    }
    const liveInspect = await tool(await recommendationCall(manager, 'inspect_taste_profile', { topN: 3 }));
    assert.equal(liveInspect.isError, false, liveInspect.text);
    assert.equal(JSON.parse(liveInspect.text).loaded, true);

    // Android uses the same authorized /observer/drive route and the live V3
    // profile, keeping the old APK and daily catalog rotation contract intact.
    const beforeAndroidV3 = outbound.length;
    const v3AndroidResp = await android({ topic: '', releaseRange: 'month' });
    assert.equal(v3AndroidResp.status, 200, await v3AndroidResp.clone().text());
    const v3AndroidPick = (await v3AndroidResp.json()).pick;
    assert(v3AndroidPick, 'Android receives a V3 recommendation');
    assert.equal(v3AndroidPick.show, 'Systems Craft');
    assert.equal(v3AndroidPick.rankingStrategy, 'decayed_show_hours_90d');
    assert.notEqual(v3AndroidPick.spotifyEpisodeId, v3EpSavedUnverifiedId);
    assert.notEqual(v3AndroidPick.spotifyEpisodeId, v3EpFinishedId);
    const androidV3Calls = outbound.slice(beforeAndroidV3);
    assert(androidV3Calls.includes('GET /v1/me/episodes'));
    assert(androidV3Calls.some(path => path.endsWith('engine-profile-v3-' + v3ProfileHash + '.json')));
    assert(androidV3Calls.includes('POST /rest/v1/rpc/observer_drive_profile'));
    assert.equal(androidV3Calls.filter(call => call === 'POST /auth/v1/token').length, 1, 'driveV3Profile and driveCatalog share one auth token exchange');
    assert.equal(androidV3Calls.filter(call => call === 'GET /auth/v1/user').length, 1, 'driveV3Profile and driveCatalog share one auth user check');
    const beforeV3Rotation = outbound.length;
    const v3AndroidNext = await android({ action: 'another', expectedPick: v3AndroidPick.pickId, requestId: 'v3-android-next' });
    assert.equal(v3AndroidNext.status, 200);
    const nextV3Pick = (await v3AndroidNext.json()).pick;
    assert(nextV3Pick === null || nextV3Pick.spotifyEpisodeId !== v3AndroidPick.spotifyEpisodeId);
    assert(!outbound.slice(beforeV3Rotation).some(path => path.endsWith('engine-profile-v3-' + v3ProfileHash + '.json') || path.includes('/observer_drive_profile') || path === 'GET /v1/me/episodes'));
    assert.equal((await android({}, 'not-owner')).status, 401);

    // Confirm ZERO Spotify write or playback-control requests across all V3 calls
    assert.equal(writes.length, spotifyWritesBeforeCanary);
    assert.equal(controls.length, controlsBeforeCanary);

    // Music picker: same V3 ranker, separate scoped queue permission, confirmed
    // device, bounded recommended URIs, receipt replay and unknown outcome safety.
    musicFixture = true;
    const musicKey = createHmac('sha256', ownerKey).update('observer-music-queue-v1').digest('hex');
    const musicPost = (route, data, key) => {
      const body = JSON.stringify(data);
      return request(route, { method: 'POST', body, headers: {
        Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)),
      } });
    };
    const musicRead = data => musicPost('/observer/music', data, scopedKey);
    const musicWrite = (data, key = musicKey) => musicPost('/observer/music/queue', data, key);
    const initialControls = controls.length;
    assert.equal((await musicPost('/observer/music', {}, musicKey)).status, 401);
    assert.equal((await musicRead({ limit: 13 })).status, 400);
    noActiveMusicDevice = true;
    const inactiveBatch = await (await musicRead({ limit: 3 })).json();
    assert.equal(inactiveBatch.queueState, 'no_device');
    assert.equal(inactiveBatch.device, null);
    assert.equal(inactiveBatch.tracks.length, 3);
    assert(!inactiveBatch.tracks.some(t => t.uri === musicTracks[3].uri || t.uri === musicTracks[6].uri));
    noActiveMusicDevice = false;
    queueReadFailure = true;
    const noQueue = await (await musicRead({ limit: 3, checkBatchId: inactiveBatch.id })).json();
    assert.equal(noQueue.queueState, 'unavailable');
    assert.equal(noQueue.device, null);
    queueReadFailure = false;
    const musicResponse = await musicRead({ limit: 3, checkBatchId: inactiveBatch.id });
    assert.equal(musicResponse.status, 200, await musicResponse.clone().text());
    const music = await musicResponse.json();
    assert.equal(music.device.id, 'dev1');
    assert.equal(music.queueState, 'ready');
    assert.equal(music.tracks.length, 3);
    assert.equal(music.id, inactiveBatch.id);
    assert.deepEqual(music.tracks, inactiveBatch.tracks);
    assert.equal(controls.length, initialControls, 'Fetching music never modifies playback');
    const data = { batchId: music.id, deviceId: 'dev1', uri: music.tracks[0].uri, requestId: 'a'.repeat(8)+'-aaaa-4aaa-8aaa-'+ 'a'.repeat(12) };
    assert.equal((await musicWrite(data, scopedKey)).status, 401);
    assert.equal((await (await musicWrite({ ...data, uri: 'spotify:track:' + '9'.repeat(22) })).json()).outcome, 'expired');
    activeMusicDevice = 'other';
    assert.equal((await (await musicWrite(data)).json()).outcome, 'device_changed');
    assert.equal(controls.length, initialControls);
    activeMusicDevice = 'dev1';
    assert.equal((await (await musicWrite(data)).json()).outcome, 'queued');
    assert.equal((await (await musicWrite(data)).json()).outcome, 'queued');
    assert.equal(controls.length, initialControls + 1);
    assert.equal(new URLSearchParams(controls.at(-1).query).get('device_id'), 'dev1');
    assert.equal((await (await musicWrite({ ...data, requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })).json()).outcome, 'already_queued');
    assert.equal(controls.length, initialControls + 1);
    queueFailure = 500;
    const unknown = { ...data, uri: music.tracks[1].uri, requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
    assert.equal((await (await musicWrite(unknown)).json()).outcome, 'unknown');
    assert.equal((await (await musicWrite(unknown)).json()).outcome, 'unknown');
    assert.equal(controls.length, initialControls + 2, 'Unknown queue mutation cannot replay');
    queueFailure = 429;
    const musicRateLimited = { ...data, uri: music.tracks[2].uri, requestId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
    assert.equal((await (await musicWrite(musicRateLimited)).json()).outcome, 'rate_limited');
    assert.equal((await (await musicWrite(musicRateLimited)).json()).outcome, 'rate_limited');
    assert.equal(controls.length, initialControls + 3);
    queueFailure = 403;
    const musicRejected = { ...musicRateLimited, requestId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' };
    assert.equal((await (await musicWrite(musicRejected)).json()).outcome, 'rejected');
    queueFailure = 0;
    const rotated = await (await musicRead({ limit: 3 })).json();
    assert.equal(rotated.tracks.length, 2);
    assert(!rotated.tracks.some(t => music.tracks.some(p => p.uri === t.uri)));
    assert(!rotated.tracks.some(t => t.uri === musicTracks[3].uri || t.uri === musicTracks[6].uri));
    const beforeExhaustedMusic = outbound.length;
    musicSpotifyDelayMs = 40;
    maxMusicSpotifyInFlight = 0;
    const musicExhausted = await (await musicRead({ limit: 3 })).json();
    musicSpotifyDelayMs = 0;
    const pickerCalls = outbound.slice(beforeExhaustedMusic);
    assert(!pickerCalls.includes('GET /v1/me/player/currently-playing'), 'musicPicker must reuse getPlaybackState and never call getCurrentlyPlaying');
    assert(pickerCalls.includes('GET /v1/me/player'), 'musicPicker should read playback state');
    assert(pickerCalls.includes('GET /v1/me/player/queue'), 'musicPicker should read playback queue');
    assert(pickerCalls.includes('GET /v1/me/player/recently-played'), 'musicPicker should read recently played');
    assert(pickerCalls.includes('GET /v1/me/tracks'), 'musicPicker should read saved tracks');
    assert(maxMusicSpotifyInFlight >= 2, `Expected concurrent Spotify fetches in musicPicker, got max in-flight ${maxMusicSpotifyInFlight}`);
    assert.equal(musicExhausted.tracks.length, 0);
    const repeats = await (await musicRead({ limit: 8, includeRecent: true })).json();
    assert(repeats.tracks.some(t => t.uri === musicTracks[3].uri));
    assert(!repeats.tracks.some(t => queuedMusic.includes(t.uri)));
    // Active Observer context is read-scoped, optional, and never rotates an
    // existing queue batch on a recheck. Capture contains only synthetic fields.
    const liveNow = Date.now();
    const localEvent = (seq, at, track, position_ms) => ({
      seq, type: 'playback_state_changed', received_at_ms: at, posted_at_ms: at,
      track: { uri: track.uri, name: track.name, artist: track.artists[0].name, duration_ms: track.duration_ms },
      playback: { is_playing: true, position_ms },
    });
    const localSession = {version: 1, capturedAtMs: liveNow, events: [
      localEvent(1, liveNow-190_000, musicTracks[0], 0),
      localEvent(2, liveNow-10_000, musicTracks[0], 180_000),
      localEvent(3, liveNow-1_000, musicTracks[1], 0),
    ]};
    const localResponse = await musicRead({mode:'session_flow',includeRecent:true,localSession,limit:3});
    assert.equal(localResponse.status,200,await localResponse.clone().text());
    const local = await localResponse.json();
    assert.equal(local.contextSource,'local');
    const rechecked = await (await musicRead({mode:'session_flow',checkBatchId:local.id})).json();
    assert.equal(rechecked.id,local.id);
    assert.equal(rechecked.contextSource,'local');
    const old = await (await musicRead({mode:'session_flow',includeRecent:true,limit:3})).json();
    assert.equal(old.contextSource,'spotify');
    const beforeInvalid = outbound.length;
    assert.equal((await musicRead({mode:'session_flow',localSession:{...localSession, events:[{...localSession.events[0],raw:{secret:'fixture'}}]}})).status,400);
    assert.equal((await musicRead({mode:'session_flow',localSession:{...localSession,events:Array.from({length:65},(_,i)=>({...localSession.events[0],seq:i+1}))}})).status,400);
    assert.equal(outbound.length,beforeInvalid,'Invalid local snapshot must not reach Spotify');
    assert.equal(writes.length, spotifyWritesBeforeCanary);

  } finally {
    await runtime?.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});
