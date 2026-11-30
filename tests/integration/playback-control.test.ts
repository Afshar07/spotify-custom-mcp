import { afterEach, describe, expect, it } from 'vitest';
import {
  FakeSpotify,
  startSession,
  type McpTestSession,
} from '../helpers/fake-spotify.js';

const deviceId = 'device123';
const playlistUri = 'spotify:playlist:p1';
const trackUri = 'spotify:track:t1';
const episodeUri = 'spotify:episode:e1';

let session: McpTestSession | undefined;

afterEach(async () => {
  await session?.close();
  session = undefined;
});

function controlFake(): FakeSpotify {
  return new FakeSpotify()
    .on('PUT', /^\/me\/player/, { status: 204 })
    .on('POST', /^\/me\/player/, { status: 204 });
}

describe('control_playback', () => {
  it.each([
    [
      'play context',
      { action: 'play', deviceId, contextUri: playlistUri, offsetPosition: 2, positionMs: 1_000 },
      'PUT', '/me/player/play',
      { device_id: deviceId },
      { context_uri: playlistUri, offset: { position: 2 }, position_ms: 1_000 },
    ],
    [
      'play tracks',
      { action: 'play', uris: [trackUri] },
      'PUT', '/me/player/play', {}, { uris: [trackUri] },
    ],
    [
      'pause', { action: 'pause', deviceId }, 'PUT', '/me/player/pause', { device_id: deviceId }, undefined,
    ],
    [
      'next', { action: 'next', deviceId }, 'POST', '/me/player/next', { device_id: deviceId }, undefined,
    ],
    [
      'previous', { action: 'previous' }, 'POST', '/me/player/previous', {}, undefined,
    ],
    [
      'seek', { action: 'seek', positionMs: 42_000, deviceId }, 'PUT', '/me/player/seek',
      { position_ms: '42000', device_id: deviceId }, undefined,
    ],
    [
      'set volume', { action: 'set_volume', volumePercent: 35 }, 'PUT', '/me/player/volume',
      { volume_percent: '35' }, undefined,
    ],
    [
      'set repeat', { action: 'set_repeat', repeatState: 'track' }, 'PUT', '/me/player/repeat',
      { state: 'track' }, undefined,
    ],
    [
      'set shuffle', { action: 'set_shuffle', shuffleState: true }, 'PUT', '/me/player/shuffle',
      { state: 'true' }, undefined,
    ],
    [
      'transfer', { action: 'transfer', deviceId, play: true }, 'PUT', '/me/player',
      {}, { device_ids: [deviceId], play: true },
    ],
    [
      'queue add', { action: 'queue_add', queueUri: episodeUri, deviceId }, 'POST', '/me/player/queue',
      { uri: episodeUri, device_id: deviceId }, undefined,
    ],
  ])('maps %s to one Spotify request', async (_label, args, method, path, query, body) => {
    const fake = controlFake();
    session = await startSession(fake);

    const result = await session.call('control_playback', args as Record<string, unknown>);

    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ status: 'ok', action: (args as { action: string }).action });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0];
    expect(request.method).toBe(method);
    expect(request.path).toBe(path);
    for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
      if (value !== undefined) {
        expect(request.query.get(key), key).toBe(String(value));
      }
    }
    expect(request.body).toEqual(body);
  });

  it('reports transfer and queue targets in the result', async () => {
    const fake = controlFake();
    session = await startSession(fake);

    const transfer = await session.call('control_playback', { action: 'transfer', deviceId });
    expect(transfer.json).toEqual({ action: 'transfer', status: 'ok', deviceId });

    const queue = await session.call('control_playback', { action: 'queue_add', queueUri: trackUri });
    expect(queue.json).toEqual({ action: 'queue_add', status: 'ok', uri: trackUri });
  });

  it('rejects invalid combinations without calling Spotify', async () => {
    const fake = controlFake();
    session = await startSession(fake);

    const result = await session.call('control_playback', {
      action: 'play', contextUri: playlistUri, uris: [trackUri],
    });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/either contextUri or uris/);
    expect(fake.requests).toHaveLength(0);
  });

  it('fails before the request when the modify-playback scope is missing', async () => {
    const fake = controlFake();
    fake.tokenOptions = { scope: 'playlist-read-private' };
    session = await startSession(fake);

    const result = await session.call('control_playback', { action: 'pause' });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('user-modify-playback-state');
    expect(result.text).toMatch(/npm run auth/);
    expect(fake.requests).toHaveLength(0);
  });

  it('surfaces a Spotify no-active-device error as a tool error', async () => {
    const fake = new FakeSpotify().on('PUT', '/me/player/pause', {
      status: 404,
      body: { error: { status: 404, message: 'Player command failed: No active device found' } },
    });
    session = await startSession(fake);

    const result = await session.call('control_playback', { action: 'pause' });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/no active device/i);
  });
});
