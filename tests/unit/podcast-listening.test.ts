import { describe, expect, it } from 'vitest';
import { EListeningStatus } from '../../src/models/podcast.js';
import { getListenedEpisodes } from '../../src/services/podcast-listening.js';
import { FakeSpotify, makeClient } from '../helpers/fake-spotify.js';

const defaults = { maxShows: 10, maxEpisodesPerShow: 50, maxResults: 50, status: EListeningStatus.All };

describe('podcast listening scan budgets', () => {
  it('bounds short Spotify pages even if both listings keep advertising more', async () => {
    const fake = new FakeSpotify()
      .on('GET', '/me/shows', ({ query }) => ({
        items: [{ show: { id: `show${query.get('offset')}`, name: 'Test' } }],
        next: 'next',
      }))
      .on('GET', '/shows/show0/episodes', ({ query }) => ({
        items: [{ id: `episode${query.get('offset')}`, resume_point: { fully_played: false, resume_position_ms: 0 } }],
        next: 'next',
      }));
    const result = await getListenedEpisodes(makeClient(fake), defaults);

    expect(fake.requestsTo('GET', '/me/shows').map(({ query }) => query.get('offset'))).toEqual(['0', '1']);
    expect(fake.requestsTo('GET', '/shows/show0/episodes')).toHaveLength(20);
    expect(fake.requests).toHaveLength(22);
    expect(result.scan).toMatchObject({ showsScanned: 1, episodesInspected: 20, scanTruncated: true });
  });

  it('stops on an empty page even when Spotify supplies a next link', async () => {
    const fake = new FakeSpotify().on('GET', '/me/shows', { items: [], next: 'next' });
    const result = await getListenedEpisodes(makeClient(fake), defaults);

    expect(fake.requests).toHaveLength(1);
    expect(result.scan).toMatchObject({ showsScanned: 0, episodesInspected: 0, scanTruncated: true });
  });
});
