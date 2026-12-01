import { describe, expect, it } from 'vitest';

import { analyse } from '../src/features.ts';
import type { ListeningSession, PlaySegment } from '../src/sessionize.ts';

let clock = 0;

function segment(
  name: string,
  artist: string,
  listenedMs: number,
  outcome: PlaySegment['outcome'] = 'unknown',
  extra: Partial<PlaySegment> = {},
): PlaySegment {
  const startMs = clock;
  clock += listenedMs + 1_000;
  return {
    uri: `spotify:track:${name}`,
    name,
    artist,
    startMs,
    endMs: startMs + listenedMs,
    listenedMs,
    outcome,
    endedBy: 'next_track',
    ...extra,
  };
}

function session(segments: PlaySegment[]): ListeningSession {
  return {
    startMs: segments[0]?.startMs ?? 0,
    endMs: segments[segments.length - 1]?.endMs ?? 0,
    segments,
    sourceFiles: ['fixture.ndjson'],
  };
}

describe('analyse', () => {
  it('counts a repeat inside one session', () => {
    clock = 0;
    const a1 = segment('A', 'X', 10_000, 'skipped');
    const b = segment('B', 'Y', 20_000, 'skipped');
    const a2 = segment('A', 'X', 200_000, 'completed');

    const result = analyse([session([a1, b, a2])]);

    expect(result.sessions[0].repeats).toBe(1);
    expect(result.repeats).toHaveLength(1);
    expect(result.repeats[0].name).toBe('A');
    expect(result.repeats[0].plays).toBe(2);
    expect(result.repeats[0].withinSessionRepeats).toBe(1);
    expect(result.repeats[0].sessions).toBe(1);
    expect(result.repeats[0].skippedPlays).toBe(1);
    expect(result.repeats[0].minGapMs).toBe(a2.startMs - a1.endMs);
  });

  it('counts a repeat across sessions separately from within-session repeats', () => {
    clock = 0;
    const result = analyse([
      session([segment('A', 'X', 10_000)]),
      session([segment('A', 'X', 10_000)]),
    ]);

    expect(result.repeats[0].plays).toBe(2);
    expect(result.repeats[0].sessions).toBe(2);
    expect(result.repeats[0].withinSessionRepeats).toBe(0);
    expect(result.sessions.every((sessionFeatures) => sessionFeatures.repeats === 0)).toBe(true);
  });

  it('finds the longest run of one artist', () => {
    clock = 0;
    const result = analyse([
      session([
        segment('A', 'X', 10_000),
        segment('B', 'X', 10_000),
        segment('C', 'X', 10_000),
        segment('D', 'Y', 10_000),
      ]),
    ]);

    expect(result.sessions[0].longestArtistRun).toBe(3);
    expect(result.artistRuns[0]).toMatchObject({ artist: 'X', length: 3 });
  });

  it('reports skip, completion and unknown rates', () => {
    clock = 0;
    const result = analyse([
      session([
        segment('A', 'X', 10_000, 'skipped'),
        segment('B', 'X', 10_000, 'skipped'),
        segment('C', 'Y', 200_000, 'completed'),
        segment('D', 'Y', 60_000, 'unknown'),
      ]),
    ]);

    const features = result.sessions[0];
    expect(features.skipRate).toBe(0.5);
    expect(features.completionRate).toBe(0.25);
    expect(features.unknownRate).toBe(0.25);
    expect(features.distinctTracks).toBe(4);
    expect(features.distinctArtists).toBe(2);
  });

  it('handles a session with one play and no repeats', () => {
    clock = 0;
    const result = analyse([session([segment('A', 'X', 10_000, 'completed')])]);

    expect(result.repeats).toEqual([]);
    expect(result.sessions[0].repeats).toBe(0);
    expect(result.sessions[0].longestArtistRun).toBe(1);
  });

  it('treats the same URI with different names as different tracks', () => {
    clock = 0;
    const first = segment('Ba Ham Bashim', 'X', 10_000);
    const second = { ...segment('Baham Bashim', 'X', 10_000), uri: first.uri };

    const result = analyse([session([first, second])]);

    expect(result.repeats).toEqual([]);
    expect(result.sessions[0].distinctTracks).toBe(2);
  });
});
