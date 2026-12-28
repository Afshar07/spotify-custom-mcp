import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpServer } from '../../src/mcp-server.js';
import type { ISpotifyPaging, ISpotifyPlaylistItem, ISpotifyTrack } from '../../src/models/spotify.js';
import { EngineProfileStore } from '../../src/recommendation/v3/profile-store.js';
import { normalizePlaylistItems, normalizeTrack } from '../../src/services/playlist-items.js';
import { DEFAULT_PLAYLIST_ITEMS_FIELDS } from '../../src/spotify.js';
import { summarizeTrack } from '../../src/tools/shared.js';
import {
  FakeSpotify,
  McpTestSession,
  applySpotifyFields,
  artistId,
  makeClient,
  pagedRoute,
  playlistFixture,
} from '../helpers/fake-spotify.js';

const REALISTIC_MARKETS = [
  'AD', 'AE', 'AG', 'AL', 'AM', 'AO', 'AR', 'AT', 'AU', 'AZ', 'BA', 'BB', 'BD', 'BE', 'BF', 'BG',
  'BH', 'BI', 'BJ', 'BN', 'BO', 'BR', 'BS', 'BT', 'BW', 'BY', 'BZ', 'CA', 'CD', 'CG', 'CH', 'CI',
  'CL', 'CM', 'CO', 'CR', 'CV', 'CW', 'CY', 'CZ', 'DE', 'DJ', 'DK', 'DM', 'DO', 'DZ', 'EC', 'EE',
  'EG', 'ES', 'ET', 'FI', 'FJ', 'FM', 'FR', 'GA', 'GB', 'GD', 'GE', 'GH', 'GM', 'GN', 'GQ', 'GR',
  'GT', 'GW', 'GY', 'HK', 'HN', 'HR', 'HT', 'HU', 'ID', 'IE', 'IL', 'IN', 'IQ', 'IS', 'IT', 'JM',
  'JO', 'JP', 'KE', 'KG', 'KH', 'KI', 'KM', 'KN', 'KR', 'KW', 'KZ', 'LA', 'LB', 'LC', 'LI', 'LK',
  'LR', 'LS', 'LT', 'LU', 'LV', 'LY', 'MA', 'MC', 'MD', 'ME', 'MG', 'MH', 'MK', 'ML', 'MN', 'MO',
  'MR', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ', 'NA', 'NE', 'NG', 'NI', 'NL', 'NO', 'NP', 'NR',
  'NZ', 'OM', 'PA', 'PE', 'PG', 'PH', 'PK', 'PL', 'PR', 'PS', 'PT', 'PW', 'PY', 'QA', 'RO', 'RS',
  'RW', 'SA', 'SB', 'SC', 'SE', 'SG', 'SI', 'SK', 'SL', 'SM', 'SN', 'SR', 'ST', 'SV', 'SZ', 'TD',
  'TG', 'TH', 'TJ', 'TL', 'TN', 'TO', 'TR', 'TT', 'TV', 'TW', 'TZ', 'UA', 'UG', 'US', 'UY', 'UZ',
  'VC', 'VE', 'VN', 'VU', 'WS', 'XK', 'ZA', 'ZM', 'ZW',
];

interface IRealisticTrackOptions {
  artists?: string[];
  album?: string;
  albumId?: string;
  releaseDate?: string;
  durationMs?: number;
  explicit?: boolean;
  isLocal?: boolean;
  type?: string;
}

/** Builds a realistic full Spotify playlist track object with all heavy unused metadata. */
function realisticTrackFixture(id: string, name = `Track ${id}`, options: IRealisticTrackOptions = {}) {
  const artists = options.artists ?? ['Artist One'];
  const albumId = options.albumId ?? `al${id}`;
  const albumName = options.album ?? `Album ${id}`;
  const artistObjects = artists.map((artist) => ({
    id: artistId(artist),
    name: artist,
    uri: `spotify:artist:${artistId(artist)}`,
    href: `https://api.spotify.com/v1/artists/${artistId(artist)}`,
    type: 'artist',
    external_urls: { spotify: `https://open.spotify.com/artist/${artistId(artist)}` },
  }));

  return {
    id,
    uri: options.isLocal ? `spotify:local:${id}` : `spotify:track:${id}`,
    name,
    type: options.type ?? 'track',
    is_local: options.isLocal ?? false,
    duration_ms: options.durationMs ?? 215_000,
    explicit: options.explicit ?? false,
    disc_number: 1,
    track_number: 3,
    popularity: 74,
    preview_url: `https://p.scdn.co/mp3-preview/${id}`,
    available_markets: REALISTIC_MARKETS,
    external_ids: { isrc: `USRC1760${id.slice(0, 4).padEnd(4, '0')}` },
    external_urls: {
      spotify: `https://open.spotify.com/track/${id}`,
      extra_unused: 'https://example.com/unused',
    },
    href: `https://api.spotify.com/v1/tracks/${id}`,
    artists: artistObjects,
    album: {
      id: albumId,
      name: albumName,
      uri: `spotify:album:${albumId}`,
      album_type: 'album',
      release_date: options.releaseDate ?? '2021-06-15',
      release_date_precision: 'day',
      total_tracks: 12,
      href: `https://api.spotify.com/v1/albums/${albumId}`,
      available_markets: REALISTIC_MARKETS,
      artists: artistObjects,
      external_urls: { spotify: `https://open.spotify.com/album/${albumId}` },
      images: [
        { url: `https://i.scdn.co/image/${albumId}-640`, height: 640, width: 640 },
        { url: `https://i.scdn.co/image/${albumId}-300`, height: 300, width: 300 },
        { url: `https://i.scdn.co/image/${albumId}-64`, height: 64, width: 64 },
      ],
    },
  };
}

function realisticPlaylistItem(
  track: ReturnType<typeof realisticTrackFixture> | null,
  options: { legacyKey?: boolean; isLocal?: boolean } = {},
) {
  return {
    added_at: '2024-03-10T12:34:56Z',
    added_by: {
      id: 'user-123',
      type: 'user',
      uri: 'spotify:user:user-123',
      href: 'https://api.spotify.com/v1/users/user-123',
      external_urls: { spotify: 'https://open.spotify.com/user/user-123' },
    },
    is_local: options.isLocal ?? false,
    primary_color: null,
    video_thumbnail: { url: null },
    ...(options.legacyKey ? { track } : { item: track }),
  };
}

let session: McpTestSession | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  await session?.close();
  session = undefined;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe('SpotifyClient.getPlaylistItems fields projection', () => {
  it('sends the default fields query parameter on single-page (all: false) and multi-page (all: true) requests', async () => {
    const items = [
      realisticPlaylistItem(realisticTrackFixture('t1')),
      realisticPlaylistItem(realisticTrackFixture('t2')),
      realisticPlaylistItem(realisticTrackFixture('t3')),
    ];
    const fake = new FakeSpotify().on(
      'GET',
      '/playlists/pl1/items',
      pagedRoute(items, { enforceFields: true, requireFields: true }),
    );
    const client = makeClient(fake);

    const singlePage = await client.getPlaylistItems('pl1', { limit: 2, offset: 0, all: false });
    expect(singlePage.items).toHaveLength(2);
    expect(singlePage.total).toBe(3);
    expect(singlePage.next).toEqual(expect.any(String));

    const allPages = await client.getPlaylistItems('pl1', { limit: 2, all: true });
    expect(allPages.items).toHaveLength(3);
    expect(allPages.total).toBe(3);

    const requests = fake.requestsTo('GET', '/playlists/pl1/items');
    expect(requests).toHaveLength(3); // 1 single-page + 2 multi-page
    for (const request of requests) {
      expect(request.query.get('fields')).toBe(DEFAULT_PLAYLIST_ITEMS_FIELDS);
    }
  });

  it('allows overriding fields via IGetPlaylistItemsOptions.fields and rejects omitted fields under requireFields', async () => {
    const items = [realisticPlaylistItem(realisticTrackFixture('t1'))];
    const fake = new FakeSpotify().on(
      'GET',
      '/playlists/pl1/items',
      pagedRoute(items, { enforceFields: true, requireFields: true }),
    );
    const client = makeClient(fake);

    const customFields = 'total,items(item(uri,name))';
    const page = await client.getPlaylistItems('pl1', { fields: customFields });
    expect(fake.requestsTo('GET', '/playlists/pl1/items')[0]!.query.get('fields')).toBe(customFields);
    expect(page.items[0]).toEqual({ item: { uri: 'spotify:track:t1', name: 'Track t1' } });

    await expect(client.getPlaylistItems('pl1', { fields: '' })).rejects.toThrow(
      /Missing required fields query parameter/,
    );
  });

  it('preserves all required fields for downstream normalizers and summarizers while stripping unused heavy fields', async () => {
    const firstRawTrack = realisticTrackFixture('t1', 'First Song', {
      artists: ['Alpha', 'Beta'],
      album: 'LP One',
      albumId: 'al1',
      releaseDate: '2022-09-01',
      durationMs: 201_000,
      explicit: true,
    });
    const rawItems = [
      realisticPlaylistItem(firstRawTrack),
      realisticPlaylistItem(
        realisticTrackFixture('t2', 'Legacy Track', {
          artists: ['Gamma'],
          album: 'LP Two',
          albumId: 'al2',
          releaseDate: '2019-01-15',
          durationMs: 185_000,
          explicit: false,
        }),
        { legacyKey: true },
      ),
      realisticPlaylistItem(
        realisticTrackFixture('loc1', 'Local Demo', {
          artists: ['Local Artist'],
          album: 'Local Album',
          isLocal: true,
        }),
        { isLocal: true },
      ),
      realisticPlaylistItem(null),
    ];

    const fake = new FakeSpotify().on(
      'GET',
      '/playlists/pl1/items',
      pagedRoute(rawItems, { enforceFields: true, requireFields: true }),
    );
    const page = await makeClient(fake).getPlaylistItems('pl1', { all: true });

    // Confirm unused heavy fields were stripped from the projected response
    const firstItem = page.items[0] as unknown as Record<string, unknown>;
    expect(firstItem).not.toHaveProperty('added_at');
    expect(firstItem).not.toHaveProperty('added_by');
    const firstTrack = firstItem.item as Record<string, unknown>;
    expect(firstTrack).not.toHaveProperty('available_markets');
    expect(firstTrack).not.toHaveProperty('external_ids');
    expect(firstTrack).not.toHaveProperty('preview_url');
    expect(firstTrack).not.toHaveProperty('popularity');
    expect(firstTrack).not.toHaveProperty('disc_number');
    expect(firstTrack).not.toHaveProperty('track_number');
    expect((firstTrack.album as Record<string, unknown>)).not.toHaveProperty('images');
    expect((firstTrack.album as Record<string, unknown>)).not.toHaveProperty('artists');
    expect((firstTrack.album as Record<string, unknown>)).not.toHaveProperty('available_markets');
    expect((firstTrack.album as Record<string, unknown>)).not.toHaveProperty('uri');
    expect(((firstTrack.artists as Array<Record<string, unknown>>)[0]!)).not.toHaveProperty('uri');
    expect((firstTrack.external_urls as Record<string, unknown>)).toEqual({
      spotify: 'https://open.spotify.com/track/t1',
    });

    // Confirm normalizePlaylistItems, normalizeTrack, and summarizeTrack produce identical output
    const rawNormalized = normalizePlaylistItems(rawItems as unknown as ISpotifyPlaylistItem[]);
    const projectedNormalized = normalizePlaylistItems(page.items);
    expect(projectedNormalized).toEqual(rawNormalized);

    const rawTrack1 = firstRawTrack as unknown as ISpotifyTrack;
    const projectedTrack1 = page.items[0]!.item!;
    expect(normalizeTrack(projectedTrack1, 0, false)).toEqual(normalizeTrack(rawTrack1, 0, false));
    expect(summarizeTrack(projectedTrack1)).toEqual(summarizeTrack(rawTrack1));

    // Legacy `track` field shape is also preserved
    expect(page.items[1]!.track?.uri).toBe('spotify:track:t2');
    expect(page.items[1]!.track?.name).toBe('Legacy Track');
  });

  it('keeps all eight playlist tools working identically when FakeSpotify enforces fields projection', async () => {
    const playlistAItems = [
      realisticPlaylistItem(
        realisticTrackFixture('a1', 'Song A1', {
          artists: ['Artist Alpha'],
          album: 'Album Alpha',
          albumId: 'ala1',
          releaseDate: '2020-04-10',
          durationMs: 200_000,
          explicit: false,
        }),
      ),
      realisticPlaylistItem(
        realisticTrackFixture('a2', 'Song A2', {
          artists: ['Artist Alpha'],
          album: 'Album Alpha',
          albumId: 'ala1',
          releaseDate: '2020-04-10',
          durationMs: 210_000,
          explicit: true,
        }),
      ),
      realisticPlaylistItem(
        realisticTrackFixture('shared1', 'Shared Song', {
          artists: ['Artist Beta'],
          album: 'Album Beta',
          albumId: 'alb1',
          releaseDate: '2022-08-20',
          durationMs: 190_000,
          explicit: false,
        }),
      ),
    ];
    const playlistBItems = [
      realisticPlaylistItem(
        realisticTrackFixture('shared1', 'Shared Song', {
          artists: ['Artist Beta'],
          album: 'Album Beta',
          albumId: 'alb1',
          releaseDate: '2022-08-20',
          durationMs: 190_000,
          explicit: false,
        }),
      ),
      realisticPlaylistItem(
        realisticTrackFixture('b1', 'Song B1', {
          artists: ['Artist Gamma'],
          album: 'Album Gamma',
          albumId: 'alg1',
          releaseDate: '2023-02-14',
          durationMs: 230_000,
          explicit: false,
        }),
        { legacyKey: true },
      ),
    ];

    function buildFake(enforceFields: boolean) {
      const routeOptions = enforceFields ? { enforceFields: true, requireFields: true } : {};
      return new FakeSpotify()
        .on('GET', '/me', { id: 'me-user', display_name: 'Me' })
        .on('GET', '/me/playlists', pagedRoute([playlistFixture('plA', 'Playlist A'), playlistFixture('plB', 'Playlist B')]))
        .on('GET', '/playlists/plA', playlistFixture('plA', 'Playlist A', 'me-user', { snapshot_id: 'snap-A' }))
        .on('GET', '/playlists/plB', playlistFixture('plB', 'Playlist B', 'me-user', { snapshot_id: 'snap-B' }))
        .on('GET', '/playlists/plA/items', pagedRoute(playlistAItems, routeOptions))
        .on('GET', '/playlists/plB/items', pagedRoute(playlistBItems, routeOptions))
        .on('POST', '/playlists/plA/items', { snapshot_id: 'snap-A-2' })
        .on('GET', '/me/player/recently-played', {
          items: [
            {
              played_at: '2026-08-30T18:00:00Z',
              track: realisticTrackFixture('a1', 'Song A1', { artists: ['Artist Alpha'], album: 'Album Alpha' }),
            },
          ],
        })
        .on('GET', '/me/player/currently-playing', { status: 204 });
    }

    async function runAllEightTools(enforceFields: boolean) {
      tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-fields-test-'));
      const fake = buildFake(enforceFields);
      const server = createMcpServer(makeClient(fake), {
        engineProfile: new EngineProfileStore(path.join(tempDir, 'profile.json')),
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'fields-test-client', version: '0.0.0' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const testSession = new McpTestSession(client, server);

      try {
        const analyze = await testSession.call('analyze_playlist', { playlistId: 'plA' });
        const compare = await testSession.call('compare_playlists', { playlistIdA: 'plA', playlistIdB: 'plB' });
        const flow = await testSession.call('suggest_playlist_flow', {
          playlistId: 'plA',
          strategy: 'balanced_artists',
          dryRun: true,
        });
        const generate = await testSession.call('generate_playlist', {
          name: 'Seeded Mix',
          seedPlaylistId: 'plA',
          targetTrackCount: 3,
          dryRun: true,
        });
        const summary = await testSession.call('get_playlist_summary', { playlistId: 'plA' });
        const addUnique = await testSession.call('add_unique_playlist_items', {
          playlistId: 'plA',
          uris: ['spotify:track:a1', 'spotify:track:new99'],
          dryRun: true,
        });
        const items = await testSession.call('get_playlist_items', { playlistId: 'plA', limit: 2, all: false });
        const recommend = await testSession.call('recommend_music', {
          playlistId: 'plA',
          sourcePool: 'playlist',
          includeLiveContext: false,
          limit: 5,
        });

        return {
          fake,
          results: { analyze, compare, flow, generate, summary, addUnique, items, recommend },
        };
      } finally {
        await testSession.close();
      }
    }

    const projected = await runAllEightTools(true);
    const unprojected = await runAllEightTools(false);

    for (const [toolName, res] of Object.entries(projected.results)) {
      expect(res.isError, `${toolName} should not error under fields projection`).toBe(false);
    }

    // Verify every single playlist item request carried the default fields projection
    const itemRequests = projected.fake.requestsTo('GET', /^\/playlists\/[^/]+\/items$/);
    expect(itemRequests.length).toBeGreaterThanOrEqual(8);
    for (const req of itemRequests) {
      expect(req.query.get('fields')).toBe(DEFAULT_PLAYLIST_ITEMS_FIELDS);
    }

    // Verify all eight tools return identical JSON outputs with vs. without unprojected fields
    expect(projected.results.analyze.json).toEqual(unprojected.results.analyze.json);
    expect(projected.results.compare.json).toEqual(unprojected.results.compare.json);
    expect(projected.results.flow.json).toEqual(unprojected.results.flow.json);
    expect(projected.results.generate.json).toEqual(unprojected.results.generate.json);
    expect(projected.results.summary.json).toEqual(unprojected.results.summary.json);
    expect(projected.results.addUnique.json).toEqual(unprojected.results.addUnique.json);
    expect(projected.results.items.json).toEqual(unprojected.results.items.json);
    const { asOfMs: _projectedAsOf, ...projectedRecommend } = projected.results.recommend.json;
    const { asOfMs: _unprojectedAsOf, ...unprojectedRecommend } = unprojected.results.recommend.json;
    expect(projectedRecommend).toEqual(unprojectedRecommend);
    expect(projected.results.recommend.json.recommendations.length).toBe(3);
  });

  it('substantially reduces serialized JSON bytes on a 100-item realistic fixture', () => {
    const rawPage: ISpotifyPaging<unknown> = {
      href: 'https://api.spotify.com/v1/playlists/pl100/items?offset=0&limit=100',
      limit: 100,
      next: null,
      offset: 0,
      previous: null,
      total: 100,
      items: Array.from({ length: 100 }, (_, i) =>
        realisticPlaylistItem(
          realisticTrackFixture(`track${String(i).padStart(3, '0')}`, `Realistic Track ${i}`, {
            artists: [`Artist ${i % 15}`, `Featured ${i % 7}`],
            album: `Album ${i % 20}`,
            albumId: `album${String(i % 20).padStart(3, '0')}`,
            releaseDate: `202${i % 5}-0${(i % 9) + 1}-15`,
            durationMs: 180_000 + i * 1_000,
            explicit: i % 3 === 0,
          }),
        ),
      ),
    };

    const projectedPage = applySpotifyFields(rawPage, DEFAULT_PLAYLIST_ITEMS_FIELDS);
    const rawJson = JSON.stringify(rawPage);
    const projectedJson = JSON.stringify(projectedPage);

    const rawBytes = Buffer.byteLength(rawJson, 'utf8');
    const projectedBytes = Buffer.byteLength(projectedJson, 'utf8');
    const reductionPct = ((rawBytes - projectedBytes) / rawBytes) * 100;

    // Warm up and measure JSON.parse over 200 iterations for stable timing
    const iterations = 200;
    for (let i = 0; i < 10; i += 1) {
      JSON.parse(rawJson);
      JSON.parse(projectedJson);
    }

    const rawStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      JSON.parse(rawJson);
    }
    const rawParseMs = performance.now() - rawStart;

    const projectedStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      JSON.parse(projectedJson);
    }
    const projectedParseMs = performance.now() - projectedStart;

    console.info(
      `[playlist-items fields benchmark] 100 items: raw=${rawBytes}B, projected=${projectedBytes}B (-${reductionPct.toFixed(1)}%), JSON.parse x${iterations}: raw=${rawParseMs.toFixed(2)}ms, projected=${projectedParseMs.toFixed(2)}ms`,
    );

    expect(projectedBytes).toBeLessThan(rawBytes * 0.25);
    expect(reductionPct).toBeGreaterThan(75);
    // Parsing timings are diagnostic only: GC and CI scheduling make wall-clock assertions flaky.
  });
});
