import { describe, expect, it, vi } from 'vitest';
import { driveInput, driveSpotifyUri, initialDrive, publisherContext, selectDrive, type DriveCatalog } from '../../src/picker/drive.js';
import { discoverDrive, driveArtwork, spotifyEpisodeProgress } from '../../worker/drive-discovery.js';
import type { SpotifyClient } from '../../src/spotify.js';
import { buildEngineProfileV3 } from '../../src/recommendation/v3/index.js';
import { v3DriveDiscovery, v3DriveRanker } from '../../worker/drive-v3.js';
import type { ISpotifyEpisode } from '../../src/models/podcast.js';

const id = (n: number) => String(n).padStart(22, '0');
const episodes = [
  { id: id(1), spotifyEpisodeId: id(1), show: 'Syntax', title: 'The cost of rendering', minutes: 79,
    description: 'An engineering story.', url: 'https://open.spotify.com/episode/' + id(1), topics: ['engineering'], affinity: 7 },
  { id: id(2), spotifyEpisodeId: id(2), show: 'طبقه ۱۶', title: 'A founder’s startup story', minutes: 101,
    description: 'A Persian interview.', url: 'https://open.spotify.com/episode/' + id(2), topics: ['persian', 'business'], affinity: 3 },
  { id: id(3), spotifyEpisodeId: id(3), show: 'Changelog', title: 'Test better', minutes: 11,
    description: 'A testing story.', url: 'https://open.spotify.com/episode/' + id(3), topics: ['engineering', 'testing'] },
];
const firstCatalog: DriveCatalog = { revision: 'day-one', episodes, finished: [] };

describe('drive picks', () => {
  it('sanitizes and bounds descriptions', () => {
    for (const summary of [undefined, '  ', '<script>bad</script>', '&lt;b&gt;', '&#60;b&#62;']) {
      expect(publisherContext(summary)).toBe('Publisher summary unavailable.');
    }
    expect(publisherContext(' A & B  meet. ')).toBe('A & B meet.');
    expect(publisherContext('a'.repeat(400))).toHaveLength(320);
  });
  it('keeps the pick for the same intent, retunes for a new intent and does not penalize duration', () => {
    const state = initialDrive();
    const get = (args: unknown) => selectDrive(state, driveInput.parse(args), firstCatalog);
    const pick = get({ topic: '  ENGINEERING ', budgetMinutes: 30 })!;
    expect(pick).toMatchObject({ minutes: 79, durationLabel: 'Good across several drives', startSeconds: 0 });
    expect(get({ topic: 'engineering', budgetMinutes: 90 })).toMatchObject({ pickId: pick.pickId, durationLabel: 'Fits this drive' });
    expect(get({ topic: 'Persian business' })?.show).toBe('طبقه ۱۶');
    expect(get({ topic: 'testing' })?.show).toBe('Changelog');
    expect(driveInput.safeParse({ feed: 'https://example.com' }).success).toBe(false);
  });
  it('rotates through unseen picks without looping and enforces revision and retry safety', () => {
    const state = initialDrive();
    const get = (args: unknown) => selectDrive(state, driveInput.parse(args), firstCatalog);
    const first = get({})!;
    expect(driveSpotifyUri(state, first.pickId)).toBe('spotify:episode:' + id(1));
    const retry = { action: 'another', expectedPick: first.pickId, requestId: 'again' };
    const second = get(retry)!;
    expect(get(retry)).toEqual(second);
    expect(() => get({ ...retry, requestId: 'stale' })).toThrow(/changed/);
    expect(driveSpotifyUri(state, first.pickId)).toBeUndefined();
    const third = get({ ...retry, expectedPick: second.pickId, requestId: 'third' })!;
    expect(new Set([first.title, second.title, third.title]).size).toBe(3);
    expect(get({ ...retry, expectedPick: third.pickId, requestId: 'none' })).toBeNull();
    expect(state.excluded).toEqual([]);
  });
  it('resumes only a confirmed position and never returns a Spotify-finished pick', () => {
    const state = initialDrive();
    const get = (args: unknown, catalog = firstCatalog) => selectDrive(state, driveInput.parse(args), catalog);
    const first = get({})!;
    const prior = { action: 'progress', expectedPick: first.pickId, requestId: 'resume', positionSeconds: 45 };
    get(prior);
    expect(get({ action: 'continue' })?.startSeconds).toBe(45);
    const updated = { ...firstCatalog, revision: 'day-two', finished: [id(1)] };
    expect(get(prior, updated)).toBeNull();
    expect(get({ action: 'continue' }, updated)).toBeNull();
    expect(get({}, updated)?.spotifyEpisodeId).not.toBe(id(1));
    expect(state.active).toBeUndefined();
  });
  it('returns Spotify progress for started episodes without marking any local completion', () => {
    const state = initialDrive();
    const spotifyProgress = { positionSeconds: 985, totalSeconds: 2550, checkedAt: 123 };
    const catalog = { ...firstCatalog, episodes: [{ ...episodes[0]!, spotifyProgress }, ...episodes.slice(1)] };
    const pick = selectDrive(state, driveInput.parse({}), catalog);
    expect(pick).toMatchObject({ startSeconds: 985, spotifyProgress, reason: 'You started this episode on Spotify.' });
    expect(selectDrive(state, driveInput.parse({ action: 'continue' }), catalog)).toMatchObject({ startSeconds: 985 });
    expect(selectDrive(state, driveInput.parse({ action: 'continue' }), { ...catalog, finished: [id(1)] })).toBeNull();
    expect(state.excluded).toHaveLength(0);
  });
  it('applies rolling month boundaries to new picks and rotation without silently widening', () => {
    const now = Date.parse('2026-03-31T12:00:00Z');
    const catalog = { revision: 'same-day', finished: [], episodes: [
      ...episodes.map((x, i) => ({ ...x, releaseDate: ['2026-01-31', '2026-02-28', '2026-03-20'][i] })),
      ...['2026-02-27', '2025-12-10', '2026-02-30', '2026-03', '2026-04-01', undefined].map((releaseDate, i) =>
        ({ ...episodes[0]!, id: id(10 + i), spotifyEpisodeId: id(10 + i), affinity: i === 1 ? 30 : 20, releaseDate })),
    ] };
    const state = initialDrive();
    const get = (args: unknown) => selectDrive(state, driveInput.parse(args), catalog, now);
    const first = get({ releaseRange: 'month' })!;
    expect(first.releaseDate).toBe('2026-02-28');
    expect(get({})?.pickId).toBe(first.pickId);
    const another = (pickId: string, requestId: string) => get({ action: 'another', expectedPick: pickId, requestId });
    const second = another(first.pickId, 'range-2')!;
    expect(second.releaseDate).toBe('2026-03-20');
    expect(another(second.pickId, 'range-empty')).toBeNull();
    expect(get({ releaseRange: 'two_months' })?.releaseDate).toBe('2026-02-27');
    // Highest affinity outside the window is still available when explicitly widened.
    expect(get({ releaseRange: 'any' })?.releaseDate).toBe('2025-12-10');
  });

  it('ignores a saved continuation outside the range and includes the two-month cutoff', () => {
    const now = Date.parse('2026-03-31T12:00:00Z');
    const state = initialDrive();
    state.active = { id: id(1), seconds: 25 };
    const catalog = { revision: 'same-day', finished: [], episodes: [
      { ...episodes[0]!, releaseDate: '2026-01-30' },
      { ...episodes[1]!, releaseDate: '2026-01-31' },
    ] };
    const get = (args: unknown) => selectDrive(state, driveInput.parse(args), catalog, now);
    expect(get({ releaseRange: 'two_months' })?.releaseDate).toBe('2026-01-31');
    expect(get({})?.releaseDate).toBe('2026-01-31');
    expect(get({ action: 'continue' })).toBeNull();
    expect(driveInput.safeParse({ releaseRange: 'year' }).success).toBe(false);
  });

  it('ranks eligible unseen episodes with the actual V3 90-day baseline and maintains picker rotation', () => {
    const now = Date.parse('2026-12-26T12:00:00Z');
    const profile = buildEngineProfileV3([], [
      { timestampMs: now - 3600_000, uri: 'spotify:episode:' + id(50), episodeTitle: 'Recent Changelog', showName: 'Changelog',
        msPlayed: 45 * 60_000, durationMs: 45 * 60_000, source: 'archive' },
      { timestampMs: now - 365 * 86400_000, uri: 'spotify:episode:' + id(51), episodeTitle: 'Old Syntax', showName: 'Syntax',
        msPlayed: 60_000, durationMs: 45 * 60_000, source: 'archive' },
    ], { asOfMs: now, timeZone: 'UTC' });
    const discovery = v3DriveDiscovery(profile, { asOf: new Date(now).toISOString(), shows: ['New show', 'Changelog'] });
    expect(discovery.shows[0]).toBe('Changelog');
    expect(discovery.shows).toContain('New show');
    expect(discovery.shows.filter(show => show === 'Changelog')).toHaveLength(1);
    const state = initialDrive();
    const ranker = v3DriveRanker(profile);
    const catalog = { ...firstCatalog, episodes: episodes.map(ep => ({ ...ep, releaseDate: '2026-12-10' })) };
    const pick = selectDrive(state, driveInput.parse({ releaseRange: 'month' }), catalog, now, ranker)!;
    expect(pick.spotifyEpisodeId).toBe(id(3)); // Legacy affinity would select Syntax.
    expect(pick.rankingStrategy).toBe('decayed_show_hours_90d');
    expect(pick.reason).toMatch(/90-day/);
    const rotated = selectDrive(state, driveInput.parse({ action: 'another', expectedPick: pick.pickId, requestId: 'v3-next' }),
      { ...catalog, finished: [id(1)] }, now, ranker)!;
    expect(rotated.spotifyEpisodeId).toBe(id(2));
    expect(selectDrive(state, driveInput.parse({ action: 'another', expectedPick: rotated.pickId, requestId: 'v3-exhausted' }),
      { ...catalog, finished: [id(1)] }, now, ranker)).toBeNull();
  });

  it('uses the newly ranked catalog after the daily window changes', () => {
    const state = initialDrive();
    expect(selectDrive(state, driveInput.parse({}), firstCatalog)?.spotifyEpisodeId).toBe(id(1));
    const secondCatalog = { ...firstCatalog, revision: 'day-two',
      episodes: [episodes[0]!, { ...episodes[2]!, affinity: 9 }, episodes[1]!] };
    expect(selectDrive(state, driveInput.parse({}), secondCatalog)?.spotifyEpisodeId).toBe(id(3));
  });
});

describe('Spotify discovery', () => {
  it('only accepts allowlisted public Spotify images and chooses a card-size asset', () => {
    expect(driveArtwork([
      { url: 'https://i.scdn.co/image/big', width: 640 },
      { url: 'https://i.scdn.co.evil.example/image/no', width: 256 },
      { url: 'https://i.scdn.co/image/card', width: 300 },
    ])).toBe('https://i.scdn.co/image/card');
    expect(driveArtwork([{ url: 'https://i.scdn.co/image/card?query=x', width: 300 }])).toBeUndefined();
  });

  it('keeps real Spotify position and exact duration without inferring completion', () => {
    const ep = { id: id(1), uri: 'spotify:episode:' + id(1), name: 'Episode', duration_ms: 2550186 };
    expect(spotifyEpisodeProgress({ ...ep, resume_point: { fully_played: false, resume_position_ms: 984972 } }, 1))
      .toEqual({ positionSeconds: 984, totalSeconds: 2551, checkedAt: 1 });
    expect(spotifyEpisodeProgress({ ...ep, resume_point: { fully_played: true, resume_position_ms: 0 } })).toBeUndefined();
    expect(spotifyEpisodeProgress(ep)).toBeUndefined();
  });

  it('uses recent Observer shows, omits missing and finished resume points, and checks topic search results', async () => {
    const ep = (n: number, done?: boolean): ISpotifyEpisode => ({
      id: id(n), uri: 'spotify:episode:' + id(n), name: 'Episode ' + n, duration_ms: 60 * 60_000,
      resume_point: done === undefined ? undefined : { fully_played: done },
    });
    const show = { id: id(90), uri: 'spotify:show:' + id(90), name: 'Syntax' };
    const spotify = {
      searchShows: vi.fn(async () => ({ items: [show] })),
      getSavedShows: vi.fn(async () => ({ items: [] })),
      getShowEpisodes: vi.fn(async () => ({ items: [ep(1, false), ep(2, true), ep(3)] })),
      searchEpisodes: vi.fn(async () => ({ items: [ep(4), ep(5)] })),
      getEpisode: vi.fn(async (key: string) => ({ ...(key === id(4) ? ep(4, false) : ep(5, true)), show })),
    } as unknown as SpotifyClient;
    const profile = { asOf: '2026-12-17T00:00:00Z', shows: ['Syntax'] };
    const base = await discoverDrive(spotify, profile, '', [], '1');
    expect(spotify.searchShows).toHaveBeenCalledWith('Syntax', { limit: 5 });
    expect(base.episodes.map(e => [e.id, e.affinity])).toEqual([[id(1), 8]]);
    expect(base.finished).toEqual([id(2)]);
    const topical = await discoverDrive(spotify, profile, 'mcp', [], '1');
    expect(spotify.searchEpisodes).toHaveBeenCalledWith('mcp', { limit: 10 });
    expect(topical.episodes.map(e => e.id)).toEqual([id(4)]);
    expect(topical.finished).toEqual([id(5)]);
  });
});
