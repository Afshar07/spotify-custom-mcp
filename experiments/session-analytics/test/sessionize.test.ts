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

  it('never credits more listening than wall time', () => {
    const sessions = run([
      play(1, T0 + 100, 'u1', 'One', 0),
      play(2, T0 + 10_100, 'u1', 'One', 90_000),
    ]);

    expect(sessions[0].segments[0].listenedMs).toBe(10_000);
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
