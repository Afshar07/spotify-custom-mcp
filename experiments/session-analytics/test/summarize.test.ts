import { describe, expect, it } from 'vitest';

import type { ListeningSession } from '../src/sessionize.ts';
import { summarize } from '../src/summarize.ts';

function session(segments: ListeningSession['segments']): ListeningSession {
  return { startMs: 0, endMs: 1_000, segments, sourceFiles: ['a.ndjson'] };
}

describe('summarize', () => {
  it('aggregates totals, tracks and artists', () => {
    const sessions = [
      session([
        { startMs: 0, endMs: 1, listenedMs: 30_000, outcome: 'skipped', name: 'One', artist: 'A', uri: 'u1' },
        { startMs: 2, endMs: 3, listenedMs: 200_000, outcome: 'completed', name: 'One', artist: 'A', uri: 'u1' },
      ]),
      session([
        { startMs: 4, endMs: 5, listenedMs: 60_000, outcome: 'unknown', name: 'Two', artist: 'B', uri: 'u2' },
      ]),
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
      session([
        { startMs: 0, endMs: 1, listenedMs: 10_000, outcome: 'skipped', name: 'One', artist: 'A' },
      ]),
      session([
        { startMs: 2, endMs: 3, listenedMs: 20_000, outcome: 'skipped', name: 'One', artist: 'A' },
      ]),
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
