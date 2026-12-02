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

  it('credits continuous playback up to a pause', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 21),
      play(2, T0 + 164_613, 'u1', 'One', 164_905, false),
    ]);

    expect(sessions[0].segments[0]).toMatchObject({
      listenedMs: 164_613,
      outcome: 'unknown',
      endedBy: 'session_end',
    });
  });

  it('uses a trackless pause when its position corroborates the active play', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      ev(2, T0 + 40_000, { positionMs: 40_000, playing: false }),
    ]);

    expect(sessions[0].segments[0]).toMatchObject({
      name: 'One',
      listenedMs: 40_000,
      outcome: 'unknown',
    });
  });

  it('ends the playing interval when a trackless pause cannot be attributed', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      ev(2, T0 + 10_000, { positionMs: 0, playing: false }),
      play(3, T0 + 40_000, 'u1', 'One', 40_000),
    ]);

    expect(sessions[0].segments[0].listenedMs).toBe(0);
  });

  it('does not let trackless playback establish a new attributable play', () => {
    const sessions = run([
      ev(1, T0, { positionMs: 0, playing: true }),
      play(2, T0 + 40_000, 'u1', 'One', 40_000, false),
    ]);

    expect(sessions).toEqual([]);
  });

  it('does not credit position changes while paused', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      play(2, T0 + 10_000, 'u1', 'One', 10_000, false),
      play(3, T0 + 15_000, 'u1', 'One', 15_000),
      play(4, T0 + 25_000, 'u1', 'One', 25_000),
    ]);

    expect(sessions[0].segments[0].listenedMs).toBe(20_000);
  });

  it('does not count a seek to the end as listening or completion', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      play(2, T0 + 1_000, 'u1', 'One', 195_000, false),
    ]);

    expect(sessions[0].segments[0]).toMatchObject({ listenedMs: 0, outcome: 'skipped' });
  });

  it('does not lose position accounting when a metadata event has no position', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      meta(2, T0 + 20_000, 'u1', 'One'),
      play(3, T0 + 40_000, 'u1', 'One', 40_000, false),
    ]);

    expect(sessions[0].segments[0].listenedMs).toBe(40_000);
  });

  it('uses the same position anchor for gap detection and playback credit', () => {
    const sessions = run(
      [
        play(1, T0, 'u1', 'One', 0),
        meta(2, T0 + 500, 'u1', 'One'),
        play(3, T0 + 95_000, 'u1', 'One', 95_000, false),
      ],
      { maxSilenceMs: 60_000 },
    );

    expect(sessions).toHaveLength(1);
    expect(sessions[0].segments[0].listenedMs).toBe(95_000);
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

  it('splits a continuous end-to-start repeat into two completed plays', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      play(2, T0 + 199_000, 'u1', 'One', 199_000),
      play(3, T0 + 200_000, 'u1', 'One', 0),
      play(4, T0 + 399_000, 'u1', 'One', 199_000),
    ]);

    expect(sessions[0].segments.map(({ name, outcome }) => [name, outcome])).toEqual([
      ['One', 'completed'],
      ['One', 'completed'],
    ]);
  });

  it('counts replayed position ranges as listening time but not new completion coverage', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      play(2, T0 + 100_000, 'u1', 'One', 100_000),
      play(3, T0 + 100_100, 'u1', 'One', 0),
      play(4, T0 + 200_100, 'u1', 'One', 100_000),
      play(5, T0 + 200_200, 'u1', 'One', 199_000, false),
    ]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0]).toMatchObject({ listenedMs: 200_000, outcome: 'unknown' });
  });

  it('lets a state event confirm a repeat after a position-only metadata update', () => {
    const reset = meta(3, T0 + 200_000, 'u1', 'One');
    reset.raw = { playbackPosition: '0' };

    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      play(2, T0 + 199_000, 'u1', 'One', 199_000),
      reset,
      play(4, T0 + 200_020, 'u1', 'One', 20),
      play(5, T0 + 399_000, 'u1', 'One', 199_000),
    ]);

    expect(sessions[0].segments.map(({ outcome }) => outcome)).toEqual(['completed', 'completed']);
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
    expect(sessions[0].segments.map((segment) => segment.identityAmbiguous)).toEqual([true, true]);
  });

  it('does not erase a corroborated completion because an adjacent snapshot conflicts', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      play(2, T0 + 199_000, 'u1', 'One', 199_000, false),
      play(3, T0 + 200_000, 'u1', 'Different', 0),
    ]);

    expect(sessions[0].segments[0]).toMatchObject({ name: 'One', outcome: 'completed' });
    expect(sessions[0].segments[0].identityAmbiguous).toBeUndefined();
    expect(sessions[0].segments[1].identityAmbiguous).toBe(true);
  });

  it('does not split a play for an uncorroborated same-URI metadata update', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      meta(2, T0 + 100_000, 'u1', 'Different'),
      play(3, T0 + 199_000, 'u1', 'One', 199_000, false),
    ]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0]).toMatchObject({
      name: 'One',
      listenedMs: 199_000,
      outcome: 'completed',
    });
  });

  it('lets sustained consistent playback resolve the new segment after a conflict', () => {
    const sessions = run([
      play(1, T0, 'u1', 'One', 0),
      play(2, T0 + 100, 'u1', 'Different', 0),
      play(3, T0 + 199_100, 'u1', 'Different', 199_000),
    ]);

    expect(sessions[0].segments[0].identityAmbiguous).toBe(true);
    expect(sessions[0].segments[1]).toMatchObject({ name: 'Different', outcome: 'completed' });
    expect(sessions[0].segments[1].identityAmbiguous).toBeUndefined();
  });

  it('keeps label variants together when album identity and position corroborate continuity', () => {
    const first = play(1, T0, 'u1', 'One and Two', 0);
    const second = play(2, T0 + 500, 'u1', 'One & Two', 500);
    const pause = play(3, T0 + 1_000, 'u1', 'One & Two', 1_000, false);
    first.raw = second.raw = pause.raw = { albumId: 'album1' };

    const sessions = run([first, second, pause]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0]).toMatchObject({ name: 'One and Two', listenedMs: 1_000 });
    expect(sessions[0].segments[0].identityAmbiguous).toBeUndefined();
  });

  it('keeps different album IDs ambiguous even when labels and position agree', () => {
    const first = play(1, T0, 'u1', 'One', 0);
    first.raw = { albumId: 'album1' };
    const second = play(2, T0 + 500, 'u1', 'One', 500);
    second.raw = { albumId: 'album2' };

    const sessions = run([first, second]);

    expect(sessions[0].segments.map((segment) => segment.identityAmbiguous)).toEqual([true, true]);
  });

  it('keeps playback together when only the album ID settles after track start', () => {
    const opening = play(1, T0, 'u1', 'One', 0);
    opening.raw = { albumId: 'opening', album: 'Album' };
    const settled = play(2, T0 + 190, 'u1', 'One', 48);
    settled.raw = { albumId: 'settled', album: 'Album' };
    const pause = play(3, T0 + 195_142, 'u1', 'One', 195_000, false);
    pause.raw = settled.raw;

    const sessions = run([opening, settled, pause]);

    expect(sessions[0].segments).toHaveLength(1);
    expect(sessions[0].segments[0]).toMatchObject({ listenedMs: 195_000, outcome: 'completed' });
    expect(sessions[0].segments[0].identityAmbiguous).toBeUndefined();
  });

  it('does not merge label variants when the position resets', () => {
    const first = play(1, T0, 'u1', 'One and Two', 30_000);
    const second = play(2, T0 + 500, 'u1', 'One & Two', 0);
    first.raw = second.raw = { albumId: 'album1' };

    const sessions = run([first, second]);

    expect(sessions[0].segments.map((segment) => segment.identityAmbiguous)).toEqual([true, true]);
  });

  it('does not fold a label variant into a recording with a conflicting duration', () => {
    const first = play(1, T0, 'u1', 'One and Two', 0);
    const second = play(2, T0 + 500, 'u1', 'One & Two', 500);
    first.raw = second.raw = { albumId: 'album1' };
    second.track!.duration_ms = DURATION + 60_000;

    const sessions = run([first, second]);

    expect(sessions[0].segments.map((segment) => segment.identityAmbiguous)).toEqual([true, true]);
  });

  it('does not credit an active seek as listening', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 10_100, 'u1', 'One', 90_000),
    ]);

    expect(sessions[0].segments[0].listenedMs).toBe(0);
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
});
