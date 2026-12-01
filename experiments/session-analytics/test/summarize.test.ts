import { describe, expect, it } from 'vitest';

import type { ListeningSession, PlaySegment } from '../src/sessionize.ts';
import { summarize } from '../src/summarize.ts';

function play(
  startMs: number,
  listenedMs: number,
  outcome: PlaySegment['outcome'],
  name: string,
  artist: string,
  uri?: string,
): PlaySegment {
  return {
    startMs,
    endMs: startMs + listenedMs,
    listenedMs,
    outcome,
    endedBy: 'next_track',
    name,
    artist,
    ...(uri === undefined ? {} : { uri }),
  };
}

function session(segments: PlaySegment[]): ListeningSession {
  return { startMs: 0, endMs: 1_000, segments, sourceFiles: ['a.ndjson'] };
}

describe('summarize', () => {
  it('aggregates totals, tracks and artists', () => {
    const sessions = [
      session([
        play(0, 30_000, 'skipped', 'One', 'A', 'u1'),
        play(2, 200_000, 'completed', 'One', 'A', 'u1'),
      ]),
      session([play(4, 60_000, 'unknown', 'Two', 'B', 'u2')]),
    ];

    const summary = summarize(sessions);

    expect(summary.sessions).toBe(2);
    expect(summary.segments).toBe(3);
    expect(summary.listenedMs).toBe(290_000);
    expect(summary.outcomes).toEqual({ completed: 1, skipped: 1, unknown: 1 });
    expect(summary.tracks.map((track) => [track.name, track.plays])).toEqual([
      ['One', 2],
      ['Two', 1],
    ]);
    expect(summary.artists).toEqual([
      { artist: 'A', segments: 2, listenedMs: 230_000 },
      { artist: 'B', segments: 1, listenedMs: 60_000 },
    ]);
  });

  it('counts a repeated track once with multiple plays', () => {
    const summary = summarize([
      session([play(0, 10_000, 'skipped', 'One', 'A')]),
      session([play(2, 20_000, 'skipped', 'One', 'A')]),
    ]);

    expect(summary.tracks).toHaveLength(1);
    expect(summary.tracks[0].plays).toBe(2);
    expect(summary.tracks[0].listenedMs).toBe(30_000);
  });

  it('handles an empty session list', () => {
    const summary = summarize([]);

    expect(summary.sessions).toBe(0);
    expect(summary.segments).toBe(0);
    expect(summary.tracks).toEqual([]);
    expect(summary.artists).toEqual([]);
  });
});
