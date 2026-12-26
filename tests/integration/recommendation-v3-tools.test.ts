import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpServer } from '../../src/mcp-server.js';
import { EngineProfileStore } from '../../src/recommendation/v3/profile-store.js';
import { FakeSpotify, makeClient, McpTestSession, trackFixture } from '../helpers/fake-spotify.js';

let tempDir: string | null = null;
let session: McpTestSession | null = null;

afterEach(async () => {
  await session?.close();
  session = null;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

async function startV3Session(fake: FakeSpotify, profilePath: string): Promise<McpTestSession> {
  const server = createMcpServer(makeClient(fake), {
    engineProfile: new EngineProfileStore(profilePath),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v3-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return new McpTestSession(client, server);
}

describe('V3 recommendation MCP tools integration', () => {
  it('registers all 4 V3 recommendation tools and stays strictly read-only on Spotify', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-test-'));
    const historyDir = path.join(tempDir, 'history');
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');

    // Create a synthetic Spotify Extended Streaming History JSON with both music & podcasts
    const syntheticHistory = [
      {
        ts: '2026-08-01T18:00:00Z',
        ms_played: 210_000,
        master_metadata_track_name: 'Neon Highway',
        master_metadata_album_artist_name: 'Synth Alpha',
        master_metadata_album_album_name: 'Night Drive',
        spotify_track_uri: 'spotify:track:synth1',
        reason_start: 'clickrow',
        reason_end: 'trackdone',
        shuffle: false,
        skipped: false,
      },
      {
        ts: '2026-08-01T18:04:00Z',
        ms_played: 205_000,
        master_metadata_track_name: 'Retro Drift',
        master_metadata_album_artist_name: 'Neon Drive',
        master_metadata_album_album_name: 'Night Drive',
        spotify_track_uri: 'spotify:track:synth2',
        reason_start: 'trackdone',
        reason_end: 'trackdone',
        shuffle: true,
        skipped: false,
      },
      {
        ts: '2026-08-25T19:00:00Z',
        ms_played: 1_200_000,
        episode_name: 'Distributed Systems Design',
        episode_show_name: 'Systems Craft',
        spotify_episode_uri: 'spotify:episode:syswip',
        reason_start: 'clickrow',
        reason_end: 'logout',
      },
    ];
    const { mkdirSync } = await import('node:fs');
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, 'Streaming_History_Audio_0.json'), JSON.stringify(syntheticHistory), 'utf8');

    const fake = new FakeSpotify()
      .on('GET', '/me/player/recently-played', {
        items: [
          {
            played_at: '2026-08-30T18:00:00Z',
            track: trackFixture('synth1', 'Neon Highway', { artists: ['Synth Alpha'], album: 'Night Drive' }),
          },
        ],
      })
      .on('GET', '/me/player/currently-playing', { status: 204 })
      .on('GET', '/me/tracks', {
        href: '',
        limit: 50,
        offset: 0,
        total: 2,
        next: null,
        previous: null,
        items: [
          { track: trackFixture('synth2', 'Retro Drift', { artists: ['Neon Drive'], album: 'Night Drive' }) },
          { track: trackFixture('other1', 'Random Pop', { artists: ['Other Artist'], album: 'Pop' }) },
        ],
      })
      .on('GET', '/me/episodes', { href: '', limit: 30, offset: 0, total: 0, next: null, previous: null, items: [] })
      .on('GET', '/me/shows', {
        href: '',
        limit: 24,
        offset: 0,
        total: 1,
        next: null,
        previous: null,
        items: [
          {
            show: {
              id: 'show1',
              uri: 'spotify:show:show1',
              name: 'Systems Craft',
              description: 'Software architecture and distributed systems',
            },
          },
        ],
      })
      .on('GET', '/shows/show1/episodes', {
        href: '',
        limit: 5,
        offset: 0,
        total: 2,
        next: null,
        previous: null,
        items: [
          {
            id: 'syswip',
            uri: 'spotify:episode:syswip',
            name: 'Distributed Systems Design',
            duration_ms: 2_400_000,
            release_date: '2026-08-24',
            resume_point: { fully_played: false, resume_position_ms: 1_200_000 },
          },
          {
            id: 'sysdone',
            uri: 'spotify:episode:sysdone',
            name: 'Already Finished Episode',
            duration_ms: 2_400_000,
            release_date: '2026-08-15',
            resume_point: { fully_played: true, resume_position_ms: 2_400_000 },
          },
        ],
      });

    session = await startV3Session(fake, profilePath);
    const names = await session.toolNames();
    expect(names).toEqual(
      expect.arrayContaining([
        'recommend_music',
        'recommend_podcasts',
        'inspect_taste_profile',
        'build_recommendation_profile',
      ]),
    );

    // 1. Inspect before building returns loaded: false gracefully
    const before = await session.call('inspect_taste_profile', {});
    expect(before.isError).toBe(false);
    expect(before.json.loaded).toBe(false);

    // 2. Build V3 profile from synthetic history directory
    const built = await session.call('build_recommendation_profile', {
      inputPaths: [historyDir],
      timeZone: 'UTC',
    });
    expect(built.isError).toBe(false);
    expect(built.json.status).toBe('built');
    expect(built.json.ingestion.archiveMusicCount).toBe(2);
    expect(built.json.ingestion.archivePodcastCount).toBe(1);

    // 3. Inspect after building
    const after = await session.call('inspect_taste_profile', { topN: 5 });
    expect(after.isError).toBe(false);
    expect(after.json.loaded).toBe(true);
    expect(after.json.music.uniqueTracks).toBe(2);
    expect(after.json.podcast.uniqueShows).toBe(1);

    // 4. Recommend music
    const musicRes = await session.call('recommend_music', { mode: 'adaptive', limit: 5 });
    expect(musicRes.isError).toBe(false);
    expect(musicRes.json.profileLoaded).toBe(true);
    expect(musicRes.json.recommendations.length).toBeGreaterThan(0);
    expect(musicRes.json.recommendations[0].primaryReason).toBeTruthy();

    // 5. Recommend podcasts (filters completed episode & surfaces in-progress episode)
    const podRes = await session.call('recommend_podcasts', { mode: 'resume', budgetMinutes: 20, limit: 5 });
    expect(podRes.isError).toBe(false);
    expect(podRes.json.profileLoaded).toBe(true);
    expect(podRes.json.filteredCompletedCount).toBe(1);
    expect(podRes.json.recommendations[0].uri).toBe('spotify:episode:syswip');
    expect(podRes.json.recommendations[0].episodeStatus).toBe('in_progress');

    // Verify strictly ZERO mutations were ever sent to Spotify
    expect(fake.mutations).toHaveLength(0);
  });
});
