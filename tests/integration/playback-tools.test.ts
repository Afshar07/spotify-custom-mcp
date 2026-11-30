import { afterEach, describe, expect, it } from 'vitest';
import {
  FakeSpotify,
  startSession,
  type McpTestSession,
} from '../helpers/fake-spotify.js';
import type { ISpotifyPlaybackState } from '../../src/models/player.js';

const PLAYBACK_TOOLS = [
  'get_playback_state',
  'get_currently_playing',
  'get_playback_queue',
  'get_available_devices',
];

let session: McpTestSession | undefined;

afterEach(async () => {
  await session?.close();
  session = undefined;
});

function playbackState(overrides: Partial<ISpotifyPlaybackState> = {}): ISpotifyPlaybackState {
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
    context: { type: 'playlist', uri: 'spotify:playlist:p1' },
    timestamp: 1_735_729_200_000,
    progress_ms: 60_000,
    is_playing: true,
    item: {
      id: 't1',
      name: 'Track One',
      uri: 'spotify:track:t1',
      duration_ms: 210_000,
      explicit: false,
      artists: [{ id: 'ar1', name: 'Artist One', uri: 'spotify:artist:ar1' }],
      album: { id: 'al1', name: 'Album One', uri: 'spotify:album:al1' },
    },
    currently_playing_type: 'track',
    ...overrides,
  };
}

describe('playback tool registration', () => {
  it('registers the four playback inspection tools', async () => {
    session = await startSession(new FakeSpotify());
    const names = await session.toolNames();
    for (const tool of PLAYBACK_TOOLS) {
      expect(names, tool).toContain(tool);
    }
  });

  it('gives each playback tool a description and an object input schema', async () => {
    session = await startSession(new FakeSpotify());
    const { tools } = await session.client.listTools();
    for (const name of PLAYBACK_TOOLS) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.description?.length, name).toBeGreaterThan(20);
      expect(tool?.inputSchema.type, name).toBe('object');
    }
  });
});

describe('get_playback_state', () => {
  it('reads one playback snapshot with normalized progress, device, context and modes', async () => {
    const fake = new FakeSpotify().on('GET', '/me/player', playbackState());
    session = await startSession(fake);

    const result = await session.call('get_playback_state');

    expect(result.isError).toBe(false);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].path).toBe('/me/player');
    expect(fake.requests[0].query.get('additional_types')).toBe('track,episode');
    expect(result.json).toMatchObject({
      available: true,
      isPlaying: true,
      shuffle: true,
      repeat: 'context',
      progress: { progressMs: 60_000, durationMs: 210_000, remainingMs: 150_000, percent: 28.6 },
      device: { id: 'dev1', name: 'Kitchen speaker', isActive: true },
      context: { type: 'playlist', uri: 'spotify:playlist:p1' },
      item: { mediaType: 'track', id: 't1', name: 'Track One', durationMs: 210_000 },
    });
  });

  it('returns a graceful unavailable result for Spotify 204 without another API call', async () => {
    const fake = new FakeSpotify().on('GET', '/me/player', { status: 204 });
    session = await startSession(fake);

    const result = await session.call('get_playback_state');

    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ available: false, reason: 'no_active_playback' });
    expect(fake.requests).toHaveLength(1);
  });

  it('reports a missing playback scope before sending the request', async () => {
    const fake = new FakeSpotify().on('GET', /.*/, {});
    fake.tokenOptions = { scope: 'user-read-currently-playing' };
    session = await startSession(fake);

    const result = await session.call('get_playback_state');

    expect(result.isError).toBe(true);
    expect(result.text).toContain('user-read-playback-state');
    expect(fake.requests).toHaveLength(0);
  });
});

describe('get_currently_playing', () => {
  it('uses the currently-playing endpoint and normalizes an episode with progress', async () => {
    const fake = new FakeSpotify().on(
      'GET',
      '/me/player/currently-playing',
      playbackState({
        item: {
          id: 'e1',
          name: 'Episode One',
          uri: 'spotify:episode:e1',
          duration_ms: 1_800_000,
          explicit: false,
          show: { id: 'sh1', name: 'Show One', uri: 'spotify:show:sh1' },
        },
        progress_ms: 900_000,
        currently_playing_type: 'episode',
      }),
    );
    session = await startSession(fake);

    const result = await session.call('get_currently_playing');

    expect(result.isError).toBe(false);
    expect(fake.requests.map((request) => request.path)).toEqual(['/me/player/currently-playing']);
    expect(result.json.item).toMatchObject({
      mediaType: 'episode',
      id: 'e1',
      show: { id: 'sh1', name: 'Show One' },
    });
    expect(result.json.progress).toEqual({
      progressMs: 900_000,
      durationMs: 1_800_000,
      remainingMs: 900_000,
      percent: 50,
    });
  });

  it('accepts the narrower currently-playing scope', async () => {
    const fake = new FakeSpotify().on('GET', '/me/player/currently-playing', playbackState());
    fake.tokenOptions = { scope: 'user-read-currently-playing' };
    session = await startSession(fake);

    const result = await session.call('get_currently_playing');

    expect(result.isError).toBe(false);
    expect(result.json.available).toBe(true);
  });
});

describe('get_playback_queue', () => {
  it('returns the current item and upcoming items from a single request', async () => {
    const state = playbackState();
    const fake = new FakeSpotify().on('GET', '/me/player/queue', {
      currently_playing: state.item,
      queue: [
        state.item,
        {
          id: 'e1',
          name: 'Episode One',
          uri: 'spotify:episode:e1',
          duration_ms: 1_800_000,
          explicit: false,
          show: { id: 'sh1', name: 'Show One', uri: 'spotify:show:sh1' },
        },
      ],
    });
    session = await startSession(fake);

    const result = await session.call('get_playback_queue');

    expect(result.isError).toBe(false);
    expect(fake.requests.map((request) => request.path)).toEqual(['/me/player/queue']);
    expect(result.json.queueCount).toBe(2);
    expect(result.json.currentlyPlaying.id).toBe('t1');
    expect(result.json.queue.map((item: { mediaType: string }) => item.mediaType)).toEqual([
      'track',
      'episode',
    ]);
  });

  it('treats Spotify 404 without an active device as a normal unavailable result', async () => {
    const fake = new FakeSpotify().on('GET', '/me/player/queue', {
      status: 404,
      body: { error: { status: 404, message: 'Player command failed: No active device found' } },
    });
    session = await startSession(fake);

    const result = await session.call('get_playback_queue');

    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({
      available: false,
      reason: 'no_active_device',
      queueCount: 0,
      queue: [],
    });
  });

  it('requires both playback scopes', async () => {
    const fake = new FakeSpotify().on('GET', /.*/, {});
    fake.tokenOptions = { scope: 'user-read-playback-state' };
    session = await startSession(fake);

    const result = await session.call('get_playback_queue');

    expect(result.isError).toBe(true);
    expect(result.text).toContain('user-read-currently-playing');
    expect(fake.requests).toHaveLength(0);
  });
});

describe('get_available_devices', () => {
  it('lists devices and identifies the active one', async () => {
    const fake = new FakeSpotify().on('GET', '/me/player/devices', {
      devices: [
        {
          id: 'dev1',
          is_active: false,
          is_private_session: false,
          is_restricted: false,
          name: 'Phone',
          type: 'smartphone',
          volume_percent: 40,
          supports_volume: true,
        },
        {
          id: 'dev2',
          is_active: true,
          is_private_session: false,
          is_restricted: false,
          name: 'Desktop',
          type: 'computer',
          supports_volume: true,
        },
      ],
    });
    session = await startSession(fake);

    const result = await session.call('get_available_devices');

    expect(result.isError).toBe(false);
    expect(fake.requests.map((request) => request.path)).toEqual(['/me/player/devices']);
    expect(result.json.deviceCount).toBe(2);
    expect(result.json.activeDevice.id).toBe('dev2');
    expect(result.json.devices[0]).toMatchObject({ name: 'Phone', volumePercent: 40 });
  });

  it('returns an explained empty list instead of failing', async () => {
    const fake = new FakeSpotify().on('GET', '/me/player/devices', { devices: [] });
    session = await startSession(fake);

    const result = await session.call('get_available_devices');

    expect(result.isError).toBe(false);
    expect(result.json.deviceCount).toBe(0);
    expect(result.json.note).toContain('Some device models are not supported');
  });

  it('reports a missing playback scope before sending the request', async () => {
    const fake = new FakeSpotify().on('GET', /.*/, {});
    fake.tokenOptions = { scope: 'user-read-currently-playing' };
    session = await startSession(fake);

    const result = await session.call('get_available_devices');

    expect(result.isError).toBe(true);
    expect(result.text).toContain('user-read-playback-state');
    expect(fake.requests).toHaveLength(0);
  });
});
