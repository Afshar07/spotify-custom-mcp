import { describe, expect, it } from 'vitest';

import { toTimeline } from '../src/capture.ts';
import { sessionize } from '../src/sessionize.ts';
import type { RawEvent } from '../src/model.ts';
import { T0, captureOf, ev } from './fixtures.ts';

const DURATION = 200_000;

function meta(seq: number, at: number, uri: string, name: string, artist = 'A'): RawEvent {
  return ev(seq, at, { type: 'metadata_changed', uri, name, artist, durationMs: DURATION });
}

function play(
  seq: number,
  at: number,
  uri: string,
  name: string,
  positionMs: number,
  playing = true,
  artist = 'A',
): RawEvent {
  return ev(seq, at, { uri, name, artist, positionMs, playing, durationMs: DURATION });
}

function run(events: RawEvent[], options = {}) {
  return sessionize(toTimeline([captureOf(T0, events)]), options);
}

describe('sessionize', () => {
  it('turns two tracks into one session with two segments', () => {
    const sessions = run([
      meta(1, T0, 'u1', 'One'),
      play(2, T0 + 100, 'u1', 'One', 0),
      play(3, T0 + 30_100, 'u1', 'One', 30_000),
      meta(4, T0 + 60_000, 'u2', 'Two'),
      play(5, T0 + 60_100, 'u2', 'Two', 0),
      play(6, T0 + 90_100, 'u2', 'Two', 30_000),
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0].segments.map((segment) => segment.name)).toEqual(['One', 'Two']);
    expect(sessions[0].segments.map((segment) => segment.listenedMs)).toEqual([30_000, 30_000]);
  });

  it('does not split a session on a normal track change', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 180_100, 'u1', 'One', 180_000),
      play(3, T0 + 180_200, 'u2', 'Two', 0),
    ]);

    expect(sessions).toHaveLength(1);
  });

  it('splits on more than 15 minutes of real silence by default', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 100 + 20 * 60_000, 'u1', 'One', 0, false),
      play(3, T0 + 100 + 20 * 60_000 + 1_000, 'u1', 'One', 0),
    ]);

    expect(sessions).toHaveLength(2);
  });

  it('does not count a paused snapshot as a play', () => {
    const sessions = run([
      meta(1, T0, 'u1', 'One'),
      play(2, T0 + 100, 'u1', 'One', 137_000, false),
    ]);

    expect(sessions).toHaveLength(0);
  });

  it('does not split a long gap that playback progress explains', () => {
    const gap = 40 * 60_000;
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 100 + gap, 'u1', 'One', gap),
    ]);

    expect(sessions).toHaveLength(1);
  });

  it('classifies a segment that reaches 90 percent as completed', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + DURATION + 100, 'u1', 'One', DURATION),
    ]);

    expect(sessions[0].segments[0].outcome).toBe('completed');
  });

  it('classifies a segment with under 30 seconds of listening as skipped', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 5_100, 'u1', 'One', 5_000),
      play(3, T0 + 5_200, 'u2', 'Two', 0),
    ]);

    expect(sessions[0].segments[0].outcome).toBe('skipped');
  });

  it('leaves a partial listen as unknown', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 100 + 60_000, 'u1', 'One', 60_000),
      play(3, T0 + 100 + 60_100, 'u2', 'Two', 0),
    ]);

    expect(sessions[0].segments[0].outcome).toBe('unknown');
  });

  it('treats the same URI with a different name as a different track', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'Ba Ham Bashim', 0),
      play(2, T0 + 1_100, 'u1', 'Baham Bashim', 0),
    ]);

    expect(sessions[0].segments.map((segment) => segment.name)).toEqual([
      'Ba Ham Bashim',
      'Baham Bashim',
    ]);
  });

  it('does not credit a position advance that outruns wall time', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 10_100, 'u1', 'One', 90_000),
    ]);

    // 90 s of position in 10 s of wall time is unsupported (a seek or 2×
    // playback), not listening.
    expect(sessions[0].segments[0].listenedMs).toBe(0);
  });

  it('caps credited listening at wall time when position slightly leads the clock', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 10_100, 'u1', 'One', 10_500),
    ]);

    expect(sessions[0].segments[0].listenedMs).toBe(10_000);
  });

  it('credits listening up to a pause but not after it', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 10_100, 'u1', 'One', 10_000, false),
      play(3, T0 + 20_100, 'u1', 'One', 10_000),
    ]);

    expect(sessions[0].segments[0].listenedMs).toBe(10_000);
  });

  it('splits a long gap across different tracks instead of using cross-track progress', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 30_000),
      play(2, T0 + 100 + 20 * 60_000, 'u2', 'Two', 1_500_000),
    ]);

    expect(sessions).toHaveLength(2);
  });

  it('does not mark a seek to near the end as completed', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 1_100, 'u1', 'One', 195_000),
    ]);

    expect(sessions[0].segments[0].endPositionMs).toBe(195_000);
    expect(sessions[0].segments[0].outcome).toBe('unknown');
  });

  it('does not call zero listening a skip', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 200, 'u2', 'Two', 0),
    ]);

    expect(sessions[0].segments[0].outcome).toBe('unknown');
  });

  it('reads identity from raw for captures written before v0.2.1', () => {
    const legacy = (seq: number, at: number, position: number): RawEvent =>
      ev(seq, at, {
        raw: {
          id: 'u1',
          track: 'Legacy',
          artist: 'Old',
          length: String(DURATION),
          playing: 'true',
          playbackPosition: String(position),
        },
      });

    const sessions = run([legacy(1, T0 + 100, 0), legacy(2, T0 + 20_100, 20_000)]);

    expect(sessions[0].segments[0].name).toBe('Legacy');
    expect(sessions[0].segments[0].artist).toBe('Old');
    expect(sessions[0].segments[0].listenedMs).toBe(20_000);
  });

  it('ignores queue events, which carry no identity or position', () => {
    const sessions = run([
      ev(1, T0 + 100, { type: 'queue_changed' }),
      play(2, T0 + 200, 'u1', 'One', 0),
      ev(3, T0 + 300, { type: 'queue_changed' }),
    ]);

    expect(sessions[0].segments).toHaveLength(1);
  });

  it('collapses a mixed rapid-skip identity into one segment for the new track', () => {
    const sessions = run([
      meta(1, T0, 'u1', 'Outgoing'),
      play(2, T0 + 100, 'u1', 'Outgoing', 0),
      play(3, T0 + 10_100, 'u1', 'Outgoing', 10_000),
      // Spotify paired the incoming name with the outgoing URI. The next
      // identity-bearing broadcast supplies both parts of the new track.
      play(4, T0 + 10_200, 'u1', 'Incoming', 0),
      play(5, T0 + 10_300, 'u2', 'Incoming', 0),
      play(6, T0 + 20_300, 'u2', 'Incoming', 10_000),
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0].segments.map((segment) => segment.name)).toEqual([
      'Outgoing',
      'Incoming',
    ]);
    expect(sessions[0].segments.map((segment) => segment.listenedMs)).toEqual([
      10_000, 10_000,
    ]);
  });

  it('repairs a same-name different-release mixed transition', () => {
    const releaseA = {
      uri: 'u1',
      name: 'Song',
      artist: 'A',
      album: 'Release A',
      durationMs: 200_000,
    };
    const releaseB = {
      uri: 'u2',
      name: 'Song',
      artist: 'A',
      album: 'Release B',
      durationMs: 210_000,
    };
    const sessions = run([
      ev(1, T0, { type: 'metadata_changed', ...releaseA }),
      ev(2, T0 + 100, { ...releaseA, positionMs: 0, playing: true }),
      ev(3, T0 + 10_100, { ...releaseA, positionMs: 10_000, playing: true }),
      // Same song name, but the conflicting broadcast carries release B's
      // album and duration under the outgoing URI.
      ev(4, T0 + 10_200, {
        uri: 'u1',
        name: 'Song',
        artist: 'A',
        album: 'Release B',
        durationMs: 210_000,
        positionMs: 0,
        playing: true,
      }),
      ev(5, T0 + 10_300, { ...releaseB, positionMs: 0, playing: true }),
      ev(6, T0 + 20_300, { ...releaseB, positionMs: 10_000, playing: true }),
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0].segments.map((segment) => segment.album)).toEqual([
      'Release A',
      'Release B',
    ]);
    expect(sessions[0].segments.map((segment) => segment.listenedMs)).toEqual([
      10_000, 10_000,
    ]);
    // The mixed broadcast is dropped rather than absorbed into the outgoing
    // segment, so release A ends at its own last playing state.
    expect(sessions[0].segments[0].endMs).toBe(T0 + 10_100);
    expect(sessions[0].segments[0].endPositionMs).toBe(10_000);
  });

  it.each([
    { mismatch: 'title', nextName: 'Unrelated', nextArtist: 'A' },
    { mismatch: 'artist', nextName: 'Track B', nextArtist: 'Other artist' },
  ])('keeps listening when duration matches but the next $mismatch disagrees', ({
    nextName, nextArtist,
  }) => {
    const event = (seq: number, at: number, uri: string, name: string, artist: string,
      durationMs: number, positionMs: number) =>
      ev(seq, T0 + at, { uri, name, artist, durationMs, positionMs, playing: true });

    const sessions = run([
      event(1, 100, 'u1', 'Outgoing', 'A', 200_000, 0),
      event(2, 20_100, 'u1', 'Outgoing', 'A', 200_000, 20_000),
      event(3, 20_200, 'u1', 'Track B', 'A', 210_000, 0),
      event(4, 60_200, 'u1', 'Track B', 'A', 210_000, 40_000),
      event(5, 60_300, 'u2', nextName, nextArtist, 210_000, 0),
      event(6, 70_300, 'u2', nextName, nextArtist, 210_000, 10_000),
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0].segments.map(({ name, artist, listenedMs }) => ({
      name, artist, listenedMs,
    }))).toEqual([
      { name: 'Outgoing', artist: 'A', listenedMs: 20_000 },
      { name: 'Track B', artist: 'A', listenedMs: 40_000 },
      { name: nextName, artist: nextArtist, listenedMs: 10_000 },
    ]);
  });

  it('drops a mixed metadata_changed run before the next full identity', () => {
    const sessions = run([
      meta(1, T0, 'u1', 'Outgoing'),
      play(2, T0 + 100, 'u1', 'Outgoing', 0),
      play(3, T0 + 10_100, 'u1', 'Outgoing', 10_000),
      meta(4, T0 + 10_200, 'u1', 'Incoming'),
      play(5, T0 + 10_300, 'u1', 'Incoming', 0),
      play(6, T0 + 10_400, 'u2', 'Incoming', 0),
      play(7, T0 + 20_400, 'u2', 'Incoming', 10_000),
    ]);

    expect(sessions[0].segments.map((segment) => segment.name)).toEqual([
      'Outgoing',
      'Incoming',
    ]);
    expect(sessions[0].segments.map((segment) => segment.listenedMs)).toEqual([
      10_000, 10_000,
    ]);
  });

  it('attributes a session that starts mid-track from playback state alone', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 137_000),
      play(2, T0 + 10_100, 'u1', 'One', 147_000),
    ]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0].name).toBe('One');
    expect(sessions[0].segments[0].startPositionMs).toBe(137_000);
    expect(sessions[0].segments[0].listenedMs).toBe(10_000);
  });

  it('ends on silence instead of turning the gap into a track skip', () => {
    const beforeBreak = 20 * 60_000;
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 60_100, 'u1', 'One', 60_000),
      play(3, T0 + 60_100 + beforeBreak, 'u2', 'Two', 0),
      play(4, T0 + 60_100 + beforeBreak + 40_100, 'u2', 'Two', 40_000),
    ]);

    expect(sessions).toHaveLength(2);
    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0].endedBy).toBe('session_end');
    expect(sessions[0].segments[0].outcome).toBe('unknown');
    expect(sessions[0].segments[0].listenedMs).toBe(60_000);
    expect(sessions[1].segments[0].endedBy).toBe('session_end');
    expect(sessions[1].segments[0].outcome).toBe('unknown');
  });

  it('keeps a backward seek in one segment without negative or doubled listening', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 60_100, 'u1', 'One', 60_000),
      // Replay/seek back to 10 s: the jump itself is not listening, and the
      // new forward progress is genuinely heard time in the same segment.
      play(3, T0 + 65_100, 'u1', 'One', 10_000),
      play(4, T0 + 75_100, 'u1', 'One', 20_000),
    ]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0].listenedMs).toBe(70_000);
    expect(sessions[0].segments[0].endPositionMs).toBe(20_000);
  });

  it('does not invent a track from identity-less events', () => {
    const sessions = run([
      ev(1, T0 + 100, { positionMs: 12_000, playing: true }),
      ev(2, T0 + 10_100, { positionMs: 22_000, playing: true }),
      play(3, T0 + 10_200, 'u1', 'One', 0),
      play(4, T0 + 20_200, 'u1', 'One', 10_000),
    ]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0].name).toBe('One');
    expect(sessions[0].segments[0].startMs).toBe(T0 + 10_200);
    expect(sessions[0].segments[0].listenedMs).toBe(10_000);
  });

  it('keeps repeated metadata and playback state for one identity in one segment', () => {
    const sessions = run([
      meta(1, T0, 'u1', 'One'),
      meta(2, T0 + 100, 'u1', 'One'),
      play(3, T0 + 200, 'u1', 'One', 0),
      play(4, T0 + 10_200, 'u1', 'One', 10_000),
      play(5, T0 + 10_300, 'u1', 'One', 10_000),
      play(6, T0 + 20_300, 'u1', 'One', 20_000),
    ]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0].listenedMs).toBe(20_000);
  });

  it('sessionizes a broadcast duplicated across captures once', () => {
    const repeated = play(2, T0 + 10_100, 'u1', 'One', 10_000);
    const sessions = sessionize(
      toTimeline([
        captureOf(T0, [play(1, T0 + 100, 'u1', 'One', 0), repeated]),
        captureOf(T0, [play(9, T0 + 10_100, 'u1', 'One', 10_000)]),
      ]),
    );

    expect(sessions).toHaveLength(1);
    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0].listenedMs).toBe(10_000);
  });
});
