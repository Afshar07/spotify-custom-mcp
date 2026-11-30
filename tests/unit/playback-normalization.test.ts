import { describe, expect, it } from 'vitest';
import {
  isNoActiveDeviceError,
  normalizeDevices,
  normalizePlayback,
  normalizeQueue,
  summarizePlaybackItem,
} from '../../src/services/playback.js';
import { SpotifyApiError } from '../../src/spotify.js';
import type { ISpotifyEpisode, ISpotifyShow } from '../../src/models/podcast.js';
import type { ISpotifyPlaybackState } from '../../src/models/player.js';
import type { ISpotifyAlbum, ISpotifyArtist, ISpotifyTrack } from '../../src/models/spotify.js';

const artist: ISpotifyArtist = { id: 'ar1', name: 'Artist One', uri: 'spotify:artist:ar1' };
const album: ISpotifyAlbum = { id: 'al1', name: 'Album One', uri: 'spotify:album:al1' };

function track(id = 't1'): ISpotifyTrack {
  return {
    id,
    name: `Track ${id}`,
    uri: `spotify:track:${id}`,
    duration_ms: 210_000,
    explicit: false,
    artists: [artist],
    album,
    external_urls: { spotify: `https://open.spotify.com/track/${id}` },
  };
}

function episode(id = 'e1'): ISpotifyEpisode {
  const show: ISpotifyShow = { id: 'sh1', name: 'Show One', uri: 'spotify:show:sh1' };
  return {
    id,
    name: `Episode ${id}`,
    uri: `spotify:episode:${id}`,
    duration_ms: 1_800_000,
    explicit: false,
    show,
    type: 'episode',
    external_urls: { spotify: `https://open.spotify.com/episode/${id}` },
  };
}

function state(overrides: Partial<ISpotifyPlaybackState> = {}): ISpotifyPlaybackState {
  return {
    device: {
      id: 'dev1',
      is_active: true,
      is_private_session: false,
      is_restricted: false,
      name: 'Kitchen speaker',
      type: 'speaker',
      volume_percent: 59,
      supports_volume: true,
    },
    shuffle_state: true,
    repeat_state: 'context',
    context: {
      type: 'playlist',
      uri: 'spotify:playlist:p1',
      external_urls: { spotify: 'https://open.spotify.com/playlist/p1' },
    },
    timestamp: 1_735_729_200_000,
    progress_ms: 60_000,
    is_playing: true,
    item: track(),
    currently_playing_type: 'track',
    ...overrides,
  };
}

describe('playback normalization', () => {
  it('reports no active playback for a 204 response', () => {
    const result = normalizePlayback(undefined);
    expect(result.available).toBe(false);
    expect(result.reason).toBe('no_active_playback');
    expect(result.detail).toContain('no active playback');
    expect(result.item).toBeUndefined();
  });

  it('normalizes a track state with progress, duration, device, context, shuffle and repeat', () => {
    const result = normalizePlayback(state());

    expect(result).toEqual({
      available: true,
      isPlaying: true,
      shuffle: true,
      repeat: 'context',
      progress: { progressMs: 60_000, durationMs: 210_000, remainingMs: 150_000, percent: 28.6 },
      device: {
        id: 'dev1',
        name: 'Kitchen speaker',
        type: 'speaker',
        isActive: true,
        isPrivateSession: false,
        isRestricted: false,
        volumePercent: 59,
        supportsVolume: true,
      },
      context: {
        type: 'playlist',
        uri: 'spotify:playlist:p1',
        url: 'https://open.spotify.com/playlist/p1',
      },
      item: {
        mediaType: 'track',
        id: 't1',
        uri: 'spotify:track:t1',
        name: 'Track t1',
        artists: ['Artist One'],
        album: 'Album One',
        durationMs: 210_000,
        explicit: false,
        url: 'https://open.spotify.com/track/t1',
      },
      currentlyPlayingType: 'track',
      stateChangedAt: new Date(1_735_729_200_000).toISOString(),
    });
  });

  it('normalizes an episode state and keeps the show reference', () => {
    const result = normalizePlayback(state({ item: episode(), progress_ms: 900_000 }));

    expect(result.item).toEqual({
      mediaType: 'episode',
      id: 'e1',
      uri: 'spotify:episode:e1',
      name: 'Episode e1',
      show: { id: 'sh1', name: 'Show One' },
      durationMs: 1_800_000,
      explicit: false,
      url: 'https://open.spotify.com/episode/e1',
    });
    expect(result.progress).toEqual({
      progressMs: 900_000,
      durationMs: 1_800_000,
      remainingMs: 900_000,
      percent: 50,
    });
  });

  it('keeps the state available when Spotify returns no item (for example an ad)', () => {
    const result = normalizePlayback(state({ item: null, progress_ms: null, currently_playing_type: 'ad' }));
    expect(result.available).toBe(true);
    expect(result.item).toBeUndefined();
    expect(result.progress).toBeUndefined();
    expect(result.currentlyPlayingType).toBe('ad');
  });

  it('clamps progress to the duration and never reports negative progress', () => {
    expect(normalizePlayback(state({ progress_ms: 500_000 })).progress).toEqual({
      progressMs: 500_000,
      durationMs: 210_000,
      remainingMs: 0,
      percent: 100,
    });
    expect(normalizePlayback(state({ progress_ms: -1_000 })).progress).toEqual({
      progressMs: 0,
      durationMs: 210_000,
      remainingMs: 210_000,
      percent: 0,
    });
  });

  it('omits optional fields Spotify did not send', () => {
    const result = normalizePlayback({ item: track(), is_playing: false });
    expect(result.shuffle).toBeUndefined();
    expect(result.repeat).toBeUndefined();
    expect(result.device).toBeUndefined();
    expect(result.context).toBeUndefined();
    expect(result.progress).toBeUndefined();
    expect(result.stateChangedAt).toBeUndefined();
  });

  it('only treats playback items whose URI or type is an episode as episodes', () => {
    expect(summarizePlaybackItem({ ...track(), type: 'track' })?.mediaType).toBe('track');
    expect(summarizePlaybackItem({ ...episode(), type: undefined })?.mediaType).toBe('episode');
    expect(summarizePlaybackItem(null)).toBeUndefined();
  });
});

describe('queue normalization', () => {
  it('separates the current item from the queue and tolerates mixed media', () => {
    const result = normalizeQueue({
      currently_playing: track('now'),
      queue: [track('next'), episode('later')],
    });

    expect(result.available).toBe(true);
    expect(result.queueCount).toBe(2);
    expect(result.currentlyPlaying?.id).toBe('now');
    expect(result.queue.map((item) => item.mediaType)).toEqual(['track', 'episode']);
  });

  it('reports unavailable when Spotify returns no queue body', () => {
    const result = normalizeQueue(undefined);
    expect(result.available).toBe(false);
    expect(result.reason).toBe('no_active_playback');
    expect(result.queue).toEqual([]);
  });

  it('keeps an active-device queue with no upcoming items as available', () => {
    const result = normalizeQueue({ currently_playing: null, queue: [] });
    expect(result).toEqual({ available: true, queueCount: 0, queue: [] });
  });
});

describe('device normalization', () => {
  it('selects the active device and preserves volume metadata', () => {
    const result = normalizeDevices({
      devices: [
        {
          id: 'dev1',
          is_active: false,
          is_private_session: false,
          is_restricted: false,
          name: 'Phone',
          type: 'smartphone',
          volume_percent: null,
          supports_volume: false,
        },
        {
          id: 'dev2',
          is_active: true,
          is_private_session: true,
          is_restricted: false,
          name: 'Desktop',
          type: 'computer',
          supports_volume: true,
        },
      ],
    });

    expect(result.deviceCount).toBe(2);
    expect(result.activeDevice?.id).toBe('dev2');
    expect(result.devices[0]).toEqual({
      id: 'dev1',
      name: 'Phone',
      type: 'smartphone',
      isActive: false,
      isPrivateSession: false,
      isRestricted: false,
      volumePercent: null,
      supportsVolume: false,
    });
  });

  it('returns an empty, explained list when no devices are reported', () => {
    const result = normalizeDevices(undefined);
    expect(result).toEqual({
      deviceCount: 0,
      devices: [],
      note: expect.stringContaining('Some device models are not supported'),
    });
  });
});

describe('no-active-device detection', () => {
  it('recognizes only Spotify 404 responses', () => {
    expect(isNoActiveDeviceError(new SpotifyApiError(404, 'Player command failed'))).toBe(true);
    expect(isNoActiveDeviceError(new SpotifyApiError(403, 'Forbidden'))).toBe(false);
    expect(isNoActiveDeviceError(new Error('network'))).toBe(false);
  });
});
