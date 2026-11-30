import { describe, expect, it } from 'vitest';
import { parsePlaybackCommand } from '../../src/services/playback-control.js';
import type { IPlaybackControlInput } from '../../src/models/player.js';

const deviceId = 'device123';
const contextUri = 'spotify:playlist:abc123';
const trackUri = 'spotify:track:t1';
const episodeUri = 'spotify:episode:e1';

function parse(input: IPlaybackControlInput) {
  return parsePlaybackCommand(input);
}

describe('playback command validation', () => {
  it('accepts a bare play as resume', () => {
    expect(parse({ action: 'play' })).toEqual({ action: 'play' });
  });

  it('accepts a context play with offset and device', () => {
    expect(parse({
      action: 'play', deviceId, contextUri, offsetPosition: 2, positionMs: 1_000,
    })).toEqual({
      action: 'play', deviceId, contextUri, offsetPosition: 2, positionMs: 1_000,
    });
  });

  it('accepts track URIs', () => {
    expect(parse({ action: 'play', uris: [trackUri] })).toEqual({
      action: 'play', uris: [trackUri],
    });
  });

  it('rejects a context and URIs together', () => {
    expect(() => parse({ action: 'play', contextUri, uris: [trackUri] }))
      .toThrow(/either contextUri or uris/);
  });

  it('rejects episode URIs in play', () => {
    expect(() => parse({ action: 'play', uris: [episodeUri] }))
      .toThrow(/non-track URI/);
  });

  it('rejects an offset without a context', () => {
    expect(() => parse({ action: 'play', offsetPosition: 1 }))
      .toThrow(/requires "contextUri"/);
  });

  it('rejects an offset for an artist context', () => {
    expect(() => parse({ action: 'play', contextUri: 'spotify:artist:ar1', offsetPosition: 1 }))
      .toThrow(/playlist or album/);
  });

  it('rejects fields that do not belong to the action', () => {
    expect(() => parse({ action: 'pause', volumePercent: 20 }))
      .toThrow(/does not accept: volumePercent/);
  });

  it('requires the action-specific value', () => {
    expect(() => parse({ action: 'seek' })).toThrow(/positionMs/);
    expect(() => parse({ action: 'set_volume' })).toThrow(/volumePercent/);
    expect(() => parse({ action: 'set_repeat' })).toThrow(/repeatState/);
    expect(() => parse({ action: 'set_shuffle' })).toThrow(/shuffleState/);
    expect(() => parse({ action: 'transfer' })).toThrow(/deviceId/);
    expect(() => parse({ action: 'queue_add' })).toThrow(/queueUri/);
  });

  it('enforces volume and seek ranges', () => {
    expect(() => parse({ action: 'set_volume', volumePercent: 101 })).toThrow(/0 to 100/);
    expect(() => parse({ action: 'set_volume', volumePercent: -1 })).toThrow(/greater than or equal to 0/);
    expect(() => parse({ action: 'seek', positionMs: -5 })).toThrow(/greater than or equal to 0/);
  });

  it('accepts transfer and queue controls', () => {
    expect(parse({ action: 'transfer', deviceId, play: true })).toEqual({
      action: 'transfer', deviceId, play: true,
    });
    expect(parse({ action: 'queue_add', queueUri: episodeUri })).toEqual({
      action: 'queue_add', queueUri: episodeUri,
    });
  });

  it('rejects a queue URI that is not a track or episode', () => {
    expect(() => parse({ action: 'queue_add', queueUri: 'spotify:album:al1' }))
      .toThrow(/track or episode URI/);
  });
});
