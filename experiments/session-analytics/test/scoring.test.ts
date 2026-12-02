import { describe, expect, it } from 'vitest';

import type { ListeningSession, PlaySegment } from '../src/sessionize.ts';
import { baseSignal, score } from '../src/scoring.ts';

const DURATION = 200_000;
const DAY = 86_400_000;

let clock = 0;

function segment(
  name: string,
  artist: string,
  options: Partial<PlaySegment> & { listenedMs: number; outcome: PlaySegment['outcome'] },
): PlaySegment {
  const startMs = clock;
  clock += options.listenedMs + 1_000;
  return {
    uri: `spotify:track:${name}`,
    name,
    artist,
    durationMs: DURATION,
    startMs,
    endMs: startMs + options.listenedMs,
    endedBy: 'next_track',
    ...options,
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

describe('score', () => {
  it('reports the actual scaled artist evidence without changing score or confidence', () => {
    clock = 0;
    const play = segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' });
    const result = score([session([play])], {
      nowMs: play.endMs + 30 * DAY,
      artistWeightFactor: 0.25,
    });
    expect(result.tracks[0].evidence[0]).toMatchObject({ weight: 1, decay: 0.5, contribution: 0.5 });
    expect(result.artists[0].evidence[0]).toMatchObject({
      signal: 1, weight: 0.25, decay: 0.5, contribution: 0.125,
    });
    expect(result.artists[0].score).toBe(1);
    expect(result.artists[0].confidence).toBe(0.111);
  });

  it('gives a completed play +1 with confidence from its weight', () => {
    clock = 0;
    const result = score([session([segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' })])]);

    const track = result.tracks[0];
    expect(track.score).toBe(1);
    expect(track.confidence).toBe(0.5);
    expect(track.plays).toBe(1);
  });

  it('records no verdict for an immediate next-track transition', () => {
    clock = 0;
    const result = score([session([segment('A', 'X', { listenedMs: 5_000, outcome: 'skipped' })])]);

    expect(result).toEqual({ tracks: [], artists: [] });
  });

  it('records no verdict for a longer noncompleted next-track transition', () => {
    clock = 0;
    const result = score([
      session([segment('A', 'X', { listenedMs: 40_000, outcome: 'unknown' })]),
    ]);

    expect(result).toEqual({ tracks: [], artists: [] });
  });

  it('gives ambiguous identity no weight even for a completed play', () => {
    clock = 0;
    const ambiguous = segment('A', 'X', {
      listenedMs: DURATION,
      outcome: 'completed',
      identityAmbiguous: true,
    });

    expect(baseSignal(ambiguous, 30_000)).toEqual({ signal: 0, weight: 0 });
    expect(score([session([ambiguous])])).toEqual({ tracks: [], artists: [] });
  });

  it('gives ambiguous identity no weight for a longer session tail', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', {
          listenedMs: 40_000,
          outcome: 'unknown',
          endedBy: 'session_end',
          identityAmbiguous: true,
        }),
      ]),
    ]);

    expect(result).toEqual({ tracks: [], artists: [] });
  });

  it('treats a session ending mid-track as weak positive evidence', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', { listenedMs: 40_000, outcome: 'unknown', endedBy: 'session_end' }),
      ]),
    ]);

    expect(result.tracks[0].score).toBe(0.3);
    expect(result.tracks[0].confidence).toBe(0.333);
  });

  it('records no verdict for a tail shorter than the skip threshold', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', { listenedMs: 5_000, outcome: 'skipped', endedBy: 'session_end' }),
      ]),
    ]);

    expect(result.tracks).toEqual([]);
  });

  it('uses the configured threshold for weak positive session-tail evidence', () => {
    clock = 0;
    const tail = segment('A', 'X', {
      listenedMs: 40_000,
      outcome: 'unknown',
      endedBy: 'session_end',
    });

    expect(score([session([tail])], { skipThresholdMs: 40_001 }).tracks).toEqual([]);
    expect(score([session([tail])], { skipThresholdMs: 40_000 }).tracks[0].score).toBe(0.3);
  });

  it('weights a within-session replay above a first play', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' }),
        segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' }),
      ]),
    ]);

    const track = result.tracks[0];
    expect(track.plays).toBe(2);
    expect(track.score).toBe(1);
    expect(track.confidence).toBe(0.714);
    expect(track.evidence[0].replay).toBe(true);
    expect(track.evidence[0].weight).toBe(1.5);
  });

  it('does not boost a completion after an unscored next-track transition', () => {
    clock = 0;
    const result = score([
      session([
        segment('BTBT', 'B.I', { listenedMs: 5_000, outcome: 'skipped' }),
        segment('BTBT', 'B.I', { listenedMs: DURATION, outcome: 'completed' }),
      ]),
    ]);

    expect(result.tracks[0].score).toBe(1);
    expect(result.tracks[0].confidence).toBe(0.5);
    expect(result.tracks[0].evidence).toHaveLength(1);
    expect(result.tracks[0].evidence[0].replay).toBe(false);
    expect(result.tracks[0].evidence[0].weight).toBe(1);
  });

  it('does not boost a completion after a short session tail', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', { listenedMs: 5_000, outcome: 'skipped', endedBy: 'session_end' }),
        segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' }),
      ]),
    ]);

    expect(result.tracks[0].evidence[0].replay).toBe(false);
    expect(result.tracks[0].evidence[0].weight).toBe(1);
  });

  it('does not boost a completion after an ambiguous completed play', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', {
          listenedMs: DURATION,
          outcome: 'completed',
          identityAmbiguous: true,
        }),
        segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' }),
      ]),
    ]);

    expect(result.tracks[0].plays).toBe(1);
    expect(result.tracks[0].evidence[0].replay).toBe(false);
    expect(result.tracks[0].evidence[0].weight).toBe(1);
  });

  it('boosts a completion after previously scored weak positive evidence', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', { listenedMs: 40_000, outcome: 'unknown', endedBy: 'session_end' }),
        segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' }),
      ]),
    ]);

    expect(result.tracks[0].evidence[0].replay).toBe(true);
    expect(result.tracks[0].evidence[0].weight).toBe(1.5);
  });

  it('does not carry replay weight across sessions', () => {
    clock = 0;
    const result = score([
      session([segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' })]),
      session([segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' })]),
    ]);

    expect(result.tracks[0].evidence.map((item) => item.replay)).toEqual([false, false]);
    expect(result.tracks[0].evidence.map((item) => item.weight)).toEqual([1, 1]);
  });

  it('aggregates a track signal into the artist at half weight', () => {
    clock = 0;
    const result = score([
      session([
        segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' }),
        segment('B', 'X', { listenedMs: DURATION, outcome: 'completed' }),
      ]),
    ]);

    const artist = result.artists[0];
    expect(artist.artist).toBe('X');
    expect(artist.score).toBe(1);
    expect(artist.plays).toBe(2);
    expect(artist.confidence).toBe(0.5);
  });

  it('decays old evidence without changing the direction', () => {
    clock = 0;
    const at = clock;
    const result = score(
      [session([segment('A', 'X', { listenedMs: DURATION, outcome: 'completed' })])],
      { nowMs: at + 30 * DAY },
    );

    expect(result.tracks[0].score).toBe(1);
    expect(result.tracks[0].confidence).toBe(0.333);
    expect(result.tracks[0].evidence[0].decay).toBe(0.5);
  });

  it('sorts by score and records evidence newest first', () => {
    clock = 0;
    const result = score([
      session([
        segment('Partial', 'X', {
          listenedMs: 40_000,
          outcome: 'unknown',
          endedBy: 'session_end',
        }),
        segment('Good', 'X', { listenedMs: DURATION, outcome: 'completed' }),
        segment('Good', 'X', { listenedMs: DURATION, outcome: 'completed' }),
      ]),
    ]);

    expect(result.tracks.map((track) => track.name)).toEqual(['Good', 'Partial']);

    const evidence = result.tracks[0].evidence;
    expect(evidence).toHaveLength(2);
    expect(evidence[0].atMs).toBeGreaterThan(evidence[1].atMs);
    expect(evidence[0].replay).toBe(true);
  });
});
