import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpServer } from '../../src/mcp-server.js';
import type { ISpotifyClientOptions } from '../../src/models/spotify.js';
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

async function startV3Session(
  fake: FakeSpotify,
  profilePath: string,
  clientOptions?: ISpotifyClientOptions,
): Promise<McpTestSession> {
  const server = createMcpServer(makeClient(fake, clientOptions), {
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

  it('verifies historical in-progress podcast episodes against live Spotify resume_point and omits finished or unverifiable ones', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-live-verify-'));
    const historyDir = path.join(tempDir, 'history');
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');

    const epFinishedId = '1111111111111111111111';
    const epActiveId = '2222222222222222222222';
    const epFailedId = '3333333333333333333333';

    const syntheticHistory = [
      {
        ts: '2026-08-25T19:00:00Z',
        ms_played: 900_000,
        episode_name: 'Finished On Phone Later',
        episode_show_name: 'Systems Craft',
        spotify_episode_uri: `spotify:episode:${epFinishedId}`,
        reason_end: 'logout',
      },
      {
        ts: '2026-08-26T19:00:00Z',
        ms_played: 900_000,
        episode_name: 'Still Active Episode',
        episode_show_name: 'Systems Craft',
        spotify_episode_uri: `spotify:episode:${epActiveId}`,
        reason_end: 'logout',
      },
      {
        ts: '2026-08-27T19:00:00Z',
        ms_played: 900_000,
        episode_name: 'Unverifiable Episode',
        episode_show_name: 'Systems Craft',
        spotify_episode_uri: `spotify:episode:${epFailedId}`,
        reason_end: 'logout',
      },
    ];
    const { mkdirSync } = await import('node:fs');
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, 'Streaming_History_Audio_0.json'), JSON.stringify(syntheticHistory), 'utf8');

    const fake = new FakeSpotify()
      .on('GET', '/me/episodes', { href: '', limit: 30, offset: 0, total: 0, next: null, previous: null, items: [] })
      .on('GET', '/me/shows', { href: '', limit: 24, offset: 0, total: 0, next: null, previous: null, items: [] })
      .on('GET', `/episodes/${epFinishedId}`, {
        id: epFinishedId,
        uri: `spotify:episode:${epFinishedId}`,
        name: 'Finished On Phone Later',
        duration_ms: 2_400_000,
        release_date: '2026-08-24',
        show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
        resume_point: { fully_played: true, resume_position_ms: 2_400_000 },
      })
      .on('GET', `/episodes/${epActiveId}`, {
        id: epActiveId,
        uri: `spotify:episode:${epActiveId}`,
        name: 'Still Active Episode',
        duration_ms: 2_400_000,
        release_date: '2026-08-25',
        show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
        resume_point: { fully_played: false, resume_position_ms: 1_500_000 },
      })
      .on('GET', `/episodes/${epFailedId}`, { status: 404, body: { error: { status: 404, message: 'Not found' } } });

    session = await startV3Session(fake, profilePath);
    const built = await session.call('build_recommendation_profile', {
      inputPaths: [historyDir],
      timeZone: 'UTC',
    });
    expect(built.isError).toBe(false);

    const podRes = await session.call('recommend_podcasts', { mode: 'resume', limit: 5 });
    expect(podRes.isError).toBe(false);
    const recs = podRes.json.recommendations as Array<{
      uri: string;
      episodeStatus: string;
      progressSource: string;
      verifiedWithSpotify: boolean;
      remainingMinutes: number;
    }>;

    // Only the live-verified unfinished episode is returned!
    expect(recs.map((r) => r.uri)).toEqual([`spotify:episode:${epActiveId}`]);
    expect(recs[0]!.episodeStatus).toBe('in_progress');
    expect(recs[0]!.progressSource).toBe('spotify_live');
    expect(recs[0]!.verifiedWithSpotify).toBe(true);
    expect(recs[0]!.remainingMinutes).toBe(15); // 40 min - 25 min live Spotify resume_position_ms
    expect(podRes.json.rankingStrategy).toBe('decayed_show_hours_90d');
    expect(podRes.json.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/Omitted 1 historical in-progress episode/)]),
    );
    expect(fake.mutations).toHaveLength(0);
  });

  it('closes the reproduced saved_episodes resume verification gap: verifies existing unverified candidates, handles missing scope, and merges duplicate-source conflicts', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-gap-closure-'));
    const historyDir = path.join(tempDir, 'history');
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');

    const epSavedActiveId = '4444444444444444444444'; // 18/45 min historical, in saved_episodes WITHOUT resume_point, live getEpisode says 25/45 min active
    const epSavedMissingScopeId = '5555555555555555555555'; // 18/45 min historical, in saved_episodes WITHOUT resume_point, live getEpisode ALSO lacks resume_point (missing scope!)
    const epDupConflictId = '6666666666666666666666'; // 18/45 min historical, in saved_episodes WITHOUT resume_point AND in saved_show WITH fully_played: true

    const syntheticHistory = [
      {
        ts: '2026-08-26T19:00:00Z',
        ms_played: 18 * 60_000,
        episode_name: 'Saved Active Later Verified',
        episode_show_name: 'Systems Craft',
        spotify_episode_uri: `spotify:episode:${epSavedActiveId}`,
        reason_end: 'logout',
      },
      {
        ts: '2026-08-27T19:00:00Z',
        ms_played: 18 * 60_000,
        episode_name: 'Saved Missing Playback Scope',
        episode_show_name: 'Systems Craft',
        spotify_episode_uri: `spotify:episode:${epSavedMissingScopeId}`,
        reason_end: 'logout',
      },
      {
        ts: '2026-08-28T19:00:00Z',
        ms_played: 18 * 60_000,
        episode_name: 'Duplicate Source Finished In Show',
        episode_show_name: 'Systems Craft',
        spotify_episode_uri: `spotify:episode:${epDupConflictId}`,
        reason_end: 'logout',
      },
    ];
    const { mkdirSync } = await import('node:fs');
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, 'Streaming_History_Audio_0.json'), JSON.stringify(syntheticHistory), 'utf8');

    const fake = new FakeSpotify()
      // All 3 appear first in /me/episodes WITHOUT resume_point!
      .on('GET', '/me/episodes', {
        href: '',
        limit: 30,
        offset: 0,
        total: 3,
        next: null,
        previous: null,
        items: [
          {
            episode: {
              id: epSavedActiveId,
              uri: `spotify:episode:${epSavedActiveId}`,
              name: 'Saved Active Later Verified',
              duration_ms: 45 * 60_000,
              release_date: '2026-08-25',
              show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
            },
          },
          {
            episode: {
              id: epSavedMissingScopeId,
              uri: `spotify:episode:${epSavedMissingScopeId}`,
              name: 'Saved Missing Playback Scope',
              duration_ms: 45 * 60_000,
              release_date: '2026-08-26',
              show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
            },
          },
          {
            episode: {
              id: epDupConflictId,
              uri: `spotify:episode:${epDupConflictId}`,
              name: 'Duplicate Source Finished In Show',
              duration_ms: 45 * 60_000,
              release_date: '2026-08-27',
              show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
            },
          },
        ],
      })
      // saved_show provides authoritative fully_played: true for epDupConflictId!
      .on('GET', '/me/shows', {
        href: '',
        limit: 24,
        offset: 0,
        total: 1,
        next: null,
        previous: null,
        items: [{ show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' } }],
      })
      .on('GET', '/shows/show1/episodes', {
        href: '',
        limit: 5,
        offset: 0,
        total: 1,
        next: null,
        previous: null,
        items: [
          {
            id: epDupConflictId,
            uri: `spotify:episode:${epDupConflictId}`,
            name: 'Duplicate Source Finished In Show',
            duration_ms: 45 * 60_000,
            release_date: '2026-08-27',
            resume_point: { fully_played: true, resume_position_ms: 45 * 60_000 },
          },
        ],
      })
      // getEpisode returns live resume_point for epSavedActiveId (25/45 min -> 20 min left, NOT 27!)
      .on('GET', `/episodes/${epSavedActiveId}`, {
        id: epSavedActiveId,
        uri: `spotify:episode:${epSavedActiveId}`,
        name: 'Saved Active Later Verified',
        duration_ms: 45 * 60_000,
        release_date: '2026-08-25',
        show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
        resume_point: { fully_played: false, resume_position_ms: 25 * 60_000 },
      })
      // getEpisode lacks resume_point for epSavedMissingScopeId (missing user-read-playback-position scope)
      .on('GET', `/episodes/${epSavedMissingScopeId}`, {
        id: epSavedMissingScopeId,
        uri: `spotify:episode:${epSavedMissingScopeId}`,
        name: 'Saved Missing Playback Scope',
        duration_ms: 45 * 60_000,
        release_date: '2026-08-26',
        show: { id: 'show1', uri: 'spotify:show:show1', name: 'Systems Craft' },
      });

    session = await startV3Session(fake, profilePath);
    const built = await session.call('build_recommendation_profile', {
      inputPaths: [historyDir],
      timeZone: 'UTC',
    });
    expect(built.isError).toBe(false);
    expect(built.json.profileSize.withinWorkerLimit).toBe(true);

    // 1. In `resume` mode: ONLY epSavedActiveId is returned (live verified via getEpisode despite being in saved_episodes!)
    const resumeRes = await session.call('recommend_podcasts', { mode: 'resume', limit: 5 });
    expect(resumeRes.isError).toBe(false);
    const resumeRecs = resumeRes.json.recommendations as Array<{
      uri: string;
      bucket: string;
      episodeStatus: string;
      progressSource: string;
      verifiedWithSpotify: boolean;
      remainingMinutes: number | null;
      completionPercent: number | null;
    }>;
    expect(resumeRecs.map((r) => r.uri)).toEqual([`spotify:episode:${epSavedActiveId}`]);
    expect(resumeRecs[0]!.bucket).toBe('resume');
    expect(resumeRecs[0]!.verifiedWithSpotify).toBe(true);
    expect(resumeRecs[0]!.progressSource).toBe('spotify_live');
    expect(resumeRecs[0]!.remainingMinutes).toBe(20);
    // epDupConflictId was merged with saved_show fully_played: true -> filteredCompletedCount === 1
    expect(resumeRes.json.filteredCompletedCount).toBe(1);
    // epSavedMissingScopeId lacked live resume_point -> filteredUnverifiedResumeCount === 1
    expect(resumeRes.json.filteredUnverifiedResumeCount).toBe(1);

    // 2. In `auto` mode: epSavedMissingScopeId MUST stay explicitly unknown, NEVER bucket='resume' or "40% (~27 min left)"
    const autoRes = await session.call('recommend_podcasts', { mode: 'auto', limit: 5 });
    expect(autoRes.isError).toBe(false);
    const autoRecs = autoRes.json.recommendations as Array<{
      uri: string;
      bucket: string;
      episodeStatus: string;
      progressSource: string;
      verifiedWithSpotify: boolean;
      remainingMinutes: number | null;
      completionPercent: number | null;
      primaryReason: string;
      reasons: string[];
    }>;
    expect(autoRecs.map((r) => r.uri)).not.toContain(`spotify:episode:${epDupConflictId}`);
    const unverifiedRec = autoRecs.find((r) => r.uri === `spotify:episode:${epSavedMissingScopeId}`);
    expect(unverifiedRec).toBeDefined();
    expect(unverifiedRec!.bucket).not.toBe('resume');
    expect(unverifiedRec!.episodeStatus).toBe('unknown');
    expect(unverifiedRec!.progressSource).toBe('unknown');
    expect(unverifiedRec!.verifiedWithSpotify).toBe(false);
    expect(unverifiedRec!.completionPercent).toBeNull();
    expect(unverifiedRec!.remainingMinutes).toBeNull();
    expect(unverifiedRec!.primaryReason).not.toMatch(/resume|40%|27 min/i);
    expect(autoRes.json.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/unknown live playback progress/i)]),
    );
    expect(fake.mutations).toHaveLength(0);
  });

  it('benchmark & regression: recommend_podcasts runs bounded-parallel Spotify fetch waves (concurrency <= 4, RTT waves <= 7, single token fetch)', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-bench-'));
    const historyDir = path.join(tempDir, 'history');
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(historyDir, { recursive: true });

    const makeId = (prefix: string, idx: number) =>
      `${prefix}${String(idx).padStart(22 - prefix.length, '0')}`;

    // 8 historical in-progress episodes that need live verification in Wave 3
    const syntheticHistory = Array.from({ length: 8 }, (_, i) => ({
      ts: `2026-08-${String(18 + i).padStart(2, '0')}T19:00:00Z`,
      ms_played: 1_200_000,
      episode_name: `Historical In-Progress ${i}`,
      episode_show_name: `Show ${i}`,
      spotify_episode_uri: `spotify:episode:${makeId('hist', i)}`,
      reason_start: 'clickrow',
      reason_end: 'logout',
    }));
    writeFileSync(
      path.join(historyDir, 'Streaming_History_Audio_0.json'),
      JSON.stringify(syntheticHistory),
      'utf8',
    );

    const showCount = 10;
    const shows = Array.from({ length: showCount }, (_, i) => ({
      id: `show${i}`,
      uri: `spotify:show:show${i}`,
      name: `Show ${i}`,
    }));

    const searchEpisodes = Array.from({ length: 4 }, (_, i) => ({
      id: makeId('srch', i),
      uri: `spotify:episode:${makeId('srch', i)}`,
      name: `Systems Topic Episode ${i}`,
      duration_ms: 40 * 60_000,
      release_date: '2026-08-28',
      show: { id: 'searchShow', uri: 'spotify:show:searchShow', name: 'Search Show' },
    }));

    const fake = new FakeSpotify()
      .on('GET', '/me/episodes', {
        href: '',
        limit: 30,
        offset: 0,
        total: 0,
        next: null,
        previous: null,
        items: [],
      })
      .on('GET', '/me/shows', {
        href: '',
        limit: 20,
        offset: 0,
        total: shows.length,
        next: null,
        previous: null,
        items: shows.map((show) => ({ show })),
      })
      .on('GET', /^\/shows\/show(\d+)\/episodes$/, (req) => {
        const match = /^\/shows\/show(\d+)\/episodes$/.exec(req.path);
        const idx = Number(match?.[1] ?? '0');
        const epId = makeId('shw', idx);
        return {
          href: '',
          limit: 5,
          offset: 0,
          total: 1,
          next: null,
          previous: null,
          items: [
            {
              id: epId,
              uri: `spotify:episode:${epId}`,
              name: `Fresh Show ${idx} Episode`,
              duration_ms: 42 * 60_000,
              release_date: '2026-08-29',
              resume_point: { fully_played: false, resume_position_ms: 0 },
            },
          ],
        };
      })
      .on('GET', '/search', {
        episodes: {
          href: '',
          limit: 10,
          offset: 0,
          total: searchEpisodes.length,
          next: null,
          previous: null,
          items: searchEpisodes,
        },
      })
      .on('GET', /^\/episodes\/([A-Za-z0-9]{22})$/, (req) => {
        const epId = req.path.replace('/episodes/', '');
        return {
          id: epId,
          uri: `spotify:episode:${epId}`,
          name: `Verified ${epId}`,
          duration_ms: 45 * 60_000,
          release_date: '2026-08-27',
          show: { id: 'show0', uri: 'spotify:show:show0', name: 'Show 0' },
          resume_point: { fully_played: false, resume_position_ms: 15 * 60_000 },
        };
      });

    const delayMs = 20;
    const apiSpans: Array<{ path: string; start: number; end: number }> = [];
    let inFlight = 0;
    let peakInFlight = 0;
    let wave1InFlight = 0;
    let wave1Peak = 0;
    let showEpisodesInFlight = 0;
    let showEpisodesPeak = 0;
    let verifyInFlight = 0;
    let verifyPeak = 0;

    const instrumentedFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'accounts.spotify.com') {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return fake.fetch(input, init);
      }

      const apiPath = url.pathname.replace('/v1', '');
      const isWave1 =
        apiPath === '/me/episodes' || apiPath === '/me/shows' || apiPath === '/search';
      const isShowEp = /^\/shows\/show\d+\/episodes$/.test(apiPath);
      const isVerifyEp = /^\/episodes\/hist/.test(apiPath);

      const start = performance.now();
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      if (isWave1) {
        wave1InFlight += 1;
        wave1Peak = Math.max(wave1Peak, wave1InFlight);
      }
      if (isShowEp) {
        showEpisodesInFlight += 1;
        showEpisodesPeak = Math.max(showEpisodesPeak, showEpisodesInFlight);
      }
      if (isVerifyEp) {
        verifyInFlight += 1;
        verifyPeak = Math.max(verifyPeak, verifyInFlight);
      }

      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await fake.fetch(input, init);
      } finally {
        const end = performance.now();
        inFlight -= 1;
        if (isWave1) wave1InFlight -= 1;
        if (isShowEp) showEpisodesInFlight -= 1;
        if (isVerifyEp) verifyInFlight -= 1;
        apiSpans.push({ path: apiPath, start, end });
      }
    };

    session = await startV3Session(fake, profilePath, { fetch: instrumentedFetch });
    const built = await session.call('build_recommendation_profile', {
      inputPaths: [historyDir],
      timeZone: 'UTC',
    });
    expect(built.isError).toBe(false);

    const startedAt = performance.now();
    const recRes = await session.call('recommend_podcasts', {
      mode: 'auto',
      topicQuery: 'systems',
      maxShowsToScan: 10,
      episodesPerShow: 5,
      limit: 10,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(recRes.isError).toBe(false);
    expect(recRes.json.recommendations.length).toBeGreaterThan(0);

    // Cold client with 3 concurrent Wave 1 calls must issue only 1 OAuth token request
    expect(fake.tokenRequests).toBe(1);

    // Total Spotify API calls: 3 (Wave 1) + 10 shows + 4 search verify (Wave 2) + 8 historical verify (Wave 3) = 25
    expect(apiSpans).toHaveLength(25);

    const ordered = [...apiSpans].sort((a, b) => a.start - b.start);
    let rttWaves = 0;
    let currentWaveEnd = -Infinity;
    for (const span of ordered) {
      if (span.start >= currentWaveEnd) {
        rttWaves += 1;
        currentWaveEnd = span.end;
      }
    }

    // 25 sequential calls would take 25 waves and >= 500ms (+ 20ms token); bounded-parallel must be <= 7 waves and >= 60% faster
    expect(rttWaves).toBeLessThanOrEqual(7);
    expect(peakInFlight).toBe(4);
    const serialBaselineMs = (25 + 1) * delayMs;
    console.info(`Podcast fixture: ${elapsedMs.toFixed(1)} ms vs simulated serial ${serialBaselineMs.toFixed(1)} ms`);

    // Regression checks: fail if any stage reverts to sequential execution
    expect(wave1Peak).toBe(3);
    expect(showEpisodesPeak).toBeGreaterThan(1);
    expect(showEpisodesPeak).toBeLessThanOrEqual(4);
    expect(verifyPeak).toBeGreaterThan(1);
    expect(verifyPeak).toBeLessThanOrEqual(4);
    expect(fake.mutations).toHaveLength(0);
  });

  it('parallelizes recommend_music Spotify fetches under simulated latency while returning identical ranked output', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-parallel-'));
    const historyDir = path.join(tempDir, 'history');
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');

    const { mkdirSync } = await import('node:fs');
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(
      path.join(historyDir, 'Streaming_History_Audio_0.json'),
      JSON.stringify([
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
          shuffle: false,
          skipped: false,
        },
      ]),
      'utf8',
    );

    const makeSavedPage = (offset: number) => ({
      href: '',
      limit: 50,
      offset,
      total: 150,
      next: offset < 100 ? `https://api.spotify.com/v1/me/tracks?offset=${offset + 50}` : null,
      previous: null,
      items: Array.from({ length: 50 }, (_, i) => ({
        track: trackFixture(
          offset === 0 && i === 0 ? 'dup1' : `lib_${offset}_${i}`,
          offset === 0 && i === 0 ? 'Shared Track' : `Library Track ${offset + i}`,
          { artists: [`Library Artist ${(offset + i) % 8}`], album: 'Night Drive' },
        ),
      })),
    });

    const buildFake = () =>
      new FakeSpotify()
        .on('GET', '/me/player/recently-played', {
          items: [
            {
              played_at: '2026-08-30T18:00:00Z',
              track: trackFixture('synth1', 'Neon Highway', { artists: ['Synth Alpha'], album: 'Night Drive' }),
            },
          ],
        })
        .on('GET', '/me/player/currently-playing', {
          timestamp: Date.parse('2026-08-30T18:05:00Z'),
          item: trackFixture('synth2', 'Retro Drift', { artists: ['Neon Drive'], album: 'Night Drive' }),
        })
        .on('GET', '/playlists/pl-vibe/items', {
          href: '',
          limit: 100,
          offset: 0,
          total: 2,
          next: null,
          previous: null,
          items: [
            { track: trackFixture('dup1', 'Shared Track', { artists: ['Synth Alpha'], album: 'Night Drive' }) },
            { track: trackFixture('pl_only', 'Playlist Gem', { artists: ['Synth Alpha'], album: 'Night Drive' }) },
          ],
        })
        .on('GET', '/me/tracks', (req) => makeSavedPage(Number(req.query.get('offset') ?? '0')))
        .on('GET', '/search', {
          tracks: {
            items: [
              trackFixture('dup1', 'Shared Track', { artists: ['Synth Alpha'], album: 'Night Drive' }),
              trackFixture('search1', 'Synth Horizon', { artists: ['Synth Alpha'], album: 'Night Drive' }),
            ],
          },
        });

    // 1. Build profile and capture zero-delay baseline output
    const baselineFake = buildFake();
    session = await startV3Session(baselineFake, profilePath);
    const built = await session.call('build_recommendation_profile', {
      inputPaths: [historyDir],
      timeZone: 'UTC',
    });
    expect(built.isError).toBe(false);

    const baselineRes = await session.call('recommend_music', {
      mode: 'adaptive',
      limit: 10,
      playlistId: 'pl-vibe',
      vibeQuery: 'synth',
    });
    expect(baselineRes.isError).toBe(false);
    await session.close();
    session = null;

    // 2. Run with 40ms simulated latency per Spotify API call
    const DELAY_MS = 40;
    const delayedFake = buildFake();
    let inFlight = 0;
    let maxInFlight = 0;
    const delayedFetch: typeof fetch = async (input, init) => {
      const isApi = String(input).includes('api.spotify.com');
      if (isApi) {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
      }
      await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
      try {
        return await delayedFake.fetch(input, init);
      } finally {
        if (isApi) inFlight -= 1;
      }
    };

    const delayedServer = createMcpServer(makeClient(delayedFake, { fetch: delayedFetch }), {
      engineProfile: new EngineProfileStore(profilePath),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'v3-parallel-client', version: '0.0.0' });
    await Promise.all([delayedServer.connect(serverTransport), client.connect(clientTransport)]);
    session = new McpTestSession(client, delayedServer);

    const startMs = performance.now();
    const delayedRes = await session.call('recommend_music', {
      mode: 'adaptive',
      limit: 10,
      playlistId: 'pl-vibe',
      vibeQuery: 'synth',
    });
    const elapsedMs = performance.now() - startMs;

    expect(delayedRes.isError).toBe(false);
    // 7 API calls (recent, currently-playing, playlist, 3x saved-tracks, search) + 1 coalesced token request
    expect(delayedFake.requests).toHaveLength(7);
    expect(delayedFake.tokenRequests).toBe(1);
    // Wave 1 launches 5 concurrent API calls (recent, currently-playing, playlist, saved page 0, search)
    expect(maxInFlight).toBeGreaterThanOrEqual(5);
    // Wall-clock latency is diagnostic; deterministic overlap and call counts above are the regression gates.
    console.info(`Parallel music fixture: ${elapsedMs.toFixed(1)} ms`);
    // Exact ranked output equivalence (including deduplication precedence: playlist > library > search)
    expect(delayedRes.json.recommendations).toEqual(baselineRes.json.recommendations);
    const sharedRec = (delayedRes.json.recommendations as Array<{ uri: string; source: string }>).find(
      (r) => r.uri === 'spotify:track:dup1',
    );
    if (sharedRec) {
      expect(sharedRec.source).toBe('playlist');
    }
  });

  it('preserves remaining candidates and warning order when parallel Spotify calls partially fail', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-partial-fail-'));
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');

    const fake = new FakeSpotify()
      .on('GET', '/me/player/recently-played', {
        items: [
          {
            played_at: '2026-08-30T18:00:00Z',
            track: trackFixture('rec1', 'Recent Song', { artists: ['Alpha'], album: 'A' }),
          },
        ],
      })
      .on('GET', '/me/player/currently-playing', {
        status: 500,
        body: { error: { status: 500, message: 'Currently playing unavailable' } },
      })
      .on('GET', '/playlists/pl-fail/items', {
        status: 403,
        body: { error: { status: 403, message: 'Playlist forbidden' } },
      })
      .on('GET', '/me/tracks', {
        href: '',
        limit: 50,
        offset: 0,
        total: 1,
        next: null,
        previous: null,
        items: [{ track: trackFixture('lib1', 'Saved Song', { artists: ['Alpha'], album: 'A' }) }],
      })
      .on('GET', '/search', {
        status: 500,
        body: { error: { status: 500, message: 'Search backend error' } },
      });

    // Delay endpoints in reverse source order so later failures settle before earlier ones
    const delayedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/currently-playing')) {
        await new Promise((resolve) => setTimeout(resolve, 45));
      } else if (url.includes('/playlists/')) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      } else if (url.includes('/search')) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return fake.fetch(input, init);
    };

    const server = createMcpServer(
      makeClient(fake, { fetch: delayedFetch, maxServerErrorRetries: 0 }),
      { engineProfile: new EngineProfileStore(profilePath) },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'v3-partial-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    session = new McpTestSession(client, server);

    const res = await session.call('recommend_music', {
      mode: 'adaptive',
      limit: 5,
      playlistId: 'pl-fail',
      vibeQuery: 'ambient',
    });

    expect(res.isError).toBe(false);
    expect(res.json.recommendations.map((r: { uri: string }) => r.uri)).toContain('spotify:track:lib1');
    const warnings = res.json.warnings as string[];
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toMatch(/^Could not read currently playing: Spotify API 500:/);
    expect(warnings[1]).toMatch(/^No compiled V3 profile found on disk;/);
    expect(warnings[2]).toMatch(/^Could not read playlist pl-fail: Spotify API 403:/);
    expect(warnings[3]).toMatch(/^Search failed for "ambient": Spotify API 500:/);
  });

  it('skips speculative saved-track pages when page 0 has no next page or total <= 100', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-pagination-'));
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');

    // Case 1: small library (total: 2, next: null) -> only offset 0
    const smallFake = new FakeSpotify()
      .on('GET', '/me/player/recently-played', { items: [] })
      .on('GET', '/me/player/currently-playing', { status: 204 })
      .on('GET', '/me/tracks', {
        href: '',
        limit: 50,
        offset: 0,
        total: 2,
        next: null,
        previous: null,
        items: [{ track: trackFixture('s1', 'Small 1', { artists: ['A'] }) }],
      });

    session = await startV3Session(smallFake, profilePath);
    await session.call('recommend_music', { mode: 'adaptive', limit: 5 });
    expect(smallFake.requestsTo('GET', '/me/tracks').map((r) => r.query.get('offset'))).toEqual(['0']);
    await session.close();
    session = null;

    // Case 2: 80-track library (total: 80 <= 100, page 0 has 50 items and next) -> offsets 0 and 50 only (no 100)
    const mediumFake = new FakeSpotify()
      .on('GET', '/me/player/recently-played', { items: [] })
      .on('GET', '/me/player/currently-playing', { status: 204 })
      .on('GET', '/me/tracks', (req) => {
        const offset = Number(req.query.get('offset') ?? '0');
        const count = offset === 0 ? 50 : 30;
        return {
          href: '',
          limit: 50,
          offset,
          total: 80,
          next: offset === 0 ? 'https://api.spotify.com/v1/me/tracks?offset=50' : null,
          previous: null,
          items: Array.from({ length: count }, (_, i) => ({
            track: trackFixture(`m_${offset}_${i}`, `Medium ${offset + i}`, { artists: ['B'] }),
          })),
        };
      });

    session = await startV3Session(mediumFake, profilePath);
    await session.call('recommend_music', { mode: 'adaptive', limit: 5 });
    expect(mediumFake.requestsTo('GET', '/me/tracks').map((r) => r.query.get('offset'))).toEqual(['0', '50']);
  });

  it('keeps the event loop responsive to concurrent timers and MCP requests during multi-file build_recommendation_profile', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'spotify-v3-async-regression-'));
    const historyDir = path.join(tempDir, 'history');
    const profilePath = path.join(tempDir, 'engine-profile-v3.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(historyDir, { recursive: true });

    // Write 16 history JSON files so multi-file async reads span multiple event-loop turns
    for (let f = 0; f < 16; f += 1) {
      const records = [];
      for (let r = 0; r < 400; r += 1) {
        const idx = (f * 31 + r) % 80;
        records.push({
          ts: `2026-0${(f % 9) + 1}-${String((r % 28) + 1).padStart(2, '0')}T${String(r % 24).padStart(2, '0')}:00:00Z`,
          ms_played: 195_000,
          master_metadata_track_name: `Track ${idx}`,
          master_metadata_album_artist_name: `Artist ${idx % 20}`,
          master_metadata_album_album_name: `Album ${idx % 30}`,
          spotify_track_uri: `spotify:track:async${String(idx).padStart(4, '0')}`,
          reason_start: 'trackdone',
          reason_end: 'trackdone',
          shuffle: false,
          skipped: false,
        });
      }
      writeFileSync(
        path.join(historyDir, `Streaming_History_Audio_${String(f).padStart(2, '0')}.json`),
        JSON.stringify(records),
        'utf8',
      );
    }

    const fake = new FakeSpotify();
    session = await startV3Session(fake, profilePath);

    let timerTicksDuringBuild = 0;
    const completionOrder: string[] = [];
    const ticker = setInterval(() => {
      timerTicksDuringBuild += 1;
    }, 1);

    try {
      const buildPromise = session
        .call('build_recommendation_profile', { inputPaths: [historyDir], timeZone: 'UTC' })
        .then((res) => {
          completionOrder.push('build');
          return res;
        });

      const inspectPromise = session.call('inspect_taste_profile', {}).then((res) => {
        completionOrder.push('inspect');
        return res;
      });

      const [built, inspected] = await Promise.all([buildPromise, inspectPromise]);

      expect(built.isError).toBe(false);
      expect(built.json.status).toBe('built');
      expect(built.json.ingestion.sourcesReadCount).toBe(16);
      expect(built.json.ingestion.archiveMusicCount).toBe(6400);
      expect(inspected.isError).toBe(false);
      expect(timerTicksDuringBuild).toBeGreaterThan(0);
      expect(completionOrder[0]).toBe('inspect');
    } finally {
      clearInterval(ticker);
    }
  });
});
