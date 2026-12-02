import { describe, expect, it } from 'vitest';

import type { CandidatePool } from '../src/candidates.ts';
import { rankCandidates } from '../src/ranking.ts';
import type { Affinity, ScoreSet } from '../src/scoring.ts';
import type { ListeningSession, PlaySegment } from '../src/sessionize.ts';

const DAY = 86_400_000;
const NOW = 1_792_000_000_000;

function trackAffinity(uri: string, name: string, artist: string, score: number, atMs?: number): Affinity {
  return {
    key: `${uri}|${name}|${artist}`,
    uri,
    name,
    artist,
    score,
    confidence: 0.5,
    plays: 1,
    evidence:
      atMs === undefined
        ? []
        : [
            {
              atMs,
              outcome: 'completed',
              replay: false,
              signal: 1,
              weight: 1,
              decay: 1,
              contribution: 1,
            },
          ],
  };
}

function artistAffinity(artist: string, score: number): Affinity {
  return { key: artist, artist, score, confidence: 0.5, plays: 1, evidence: [] };
}

function scores(artists: Affinity[], tracks: Affinity[] = []): ScoreSet {
  return { artists, tracks };
}

function pool(...tracks: CandidatePool['tracks']): CandidatePool {
  return { tracks, problems: [] };
}

function sessionWith(...segments: Array<{ uri: string; artist: string }>): ListeningSession {
  const plays: PlaySegment[] = segments.map((segment, index) => ({
    uri: segment.uri,
    name: `Played ${index}`,
    artist: segment.artist,
    startMs: NOW - 60_000 + index * 30_000,
    endMs: NOW - 30_000 + index * 30_000,
    listenedMs: 30_000,
    outcome: 'completed',
    endedBy: 'next_track',
  }));
  return { startMs: plays[0]?.startMs ?? NOW, endMs: NOW, segments: plays, sourceFiles: ['fixture'] };
}

describe('rankCandidates', () => {
  it.each([
    ['Other', 'X'],
    ['Song', 'Y'],
  ])('does not transfer affinity or recency from conflicting identity %s / %s', (name, artist) => {
    const [ranked] = rankCandidates(
      pool({ uri: 'spotify:track:1', name: 'Song', artists: ['X'] }),
      scores([], [trackAffinity('spotify:track:1', name, artist, 1, NOW)]),
      { nowMs: NOW },
    );
    expect(ranked.components.track).toBe(0);
    expect(ranked.components.recency).toBe(0);
    expect(ranked.explanation).not.toContain('heard');
  });

  it('selects only the exact identity even when a conflicting URI entry comes last', () => {
    const [ranked] = rankCandidates(
      pool({ uri: 'spotify:track:1', name: 'Song', artists: ['X'] }),
      scores([], [
        trackAffinity('spotify:track:1', 'Song', 'X', 1, NOW - 7 * DAY),
        trackAffinity('spotify:track:1', 'Other', 'Y', -1, NOW),
      ]),
      { nowMs: NOW },
    );
    expect(ranked.components.track).toBe(0.4);
    expect(ranked.components.recency).toBe(-0.15);
  });

  it('matches an exact secondary candidate artist', () => {
    const [ranked] = rankCandidates(
      pool({ uri: 'spotify:track:1', name: 'Song', artists: ['X', 'Y'] }),
      scores([], [trackAffinity('spotify:track:1', 'Song', 'Y', 1)]),
    );
    expect(ranked.components.track).toBe(0.4);
  });

  it('does not use name and artist alone when the recording URI differs', () => {
    const [ranked] = rankCandidates(
      pool({ uri: 'spotify:track:1', name: 'Song', artists: ['X'] }),
      scores([], [trackAffinity('spotify:track:2', 'Song', 'X', 1, NOW)]),
    );
    expect(ranked.components.track).toBe(0);
    expect(ranked.components.recency).toBe(0);
  });

  it('requires observed name and artist rather than falling back to URI alone', () => {
    for (const field of ['name', 'artist'] as const) {
      const affinity = trackAffinity('spotify:track:1', 'Song', 'X', 1, NOW);
      delete affinity[field];
      const [ranked] = rankCandidates(
        pool({ uri: 'spotify:track:1', name: 'Song', artists: ['X'] }),
        scores([], [affinity]),
      );
      expect(ranked.components.track).toBe(0);
      expect(ranked.components.recency).toBe(0);
    }
  });

  it('does not mutate the pool, affinities, or current session', () => {
    const candidates = pool({ uri: 'spotify:track:1', name: 'Song', artists: ['X'] });
    const affinities = scores([], [trackAffinity('spotify:track:1', 'Song', 'X', 1, NOW)]);
    const session = sessionWith({ uri: 'spotify:track:2', artist: 'X' });
    const before = structuredClone({ candidates, affinities, session });
    rankCandidates(candidates, affinities, { session, nowMs: NOW });
    expect({ candidates, affinities, session }).toEqual(before);
  });

  it('withholds track affinity and recency on multiple exact artist matches regardless of order', () => {
    const matches = [
      trackAffinity('spotify:track:1', 'Song', 'X', 1, NOW),
      trackAffinity('spotify:track:1', 'Song', 'Y', -1, NOW),
    ];
    for (const tracks of [matches, [...matches].reverse()]) {
      const [ranked] = rankCandidates(
        pool({ uri: 'spotify:track:1', name: 'Song', artists: ['X', 'Y'] }),
        scores([], tracks),
        { nowMs: NOW },
      );
      expect(ranked.components.track).toBe(0);
      expect(ranked.components.recency).toBe(0);
      expect(ranked.explanation).toContain('multiple matching identities');
    }
  });

  it('ignores ambiguous segments for both URI exclusions and session artist bonuses', () => {
    const session = sessionWith({ uri: 'spotify:track:1', artist: 'X' });
    session.segments[0].identityAmbiguous = true;
    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'Song', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Other', artists: ['X'] },
      ),
      scores([]),
      { session },
    );
    expect(ranked).toHaveLength(2);
    expect(ranked.every((candidate) => candidate.components.sessionFit === 0)).toBe(true);
  });

  it('ranks a known artist above an unknown one', () => {
    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'Known', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Unknown', artists: ['Y'] },
      ),
      scores([artistAffinity('X', 1)]),
      { nowMs: NOW },
    );

    expect(ranked.map((candidate) => candidate.name)).toEqual(['Known', 'Unknown']);
    expect(ranked[0].rank).toBe(0.6);
  });

  it('uses track affinity to break a tie between the same artist', () => {
    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'Loved', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'New', artists: ['X'] },
      ),
      scores([artistAffinity('X', 1)], [trackAffinity('spotify:track:1', 'Loved', 'X', 1)]),
      { nowMs: NOW },
    );

    expect(ranked.map((candidate) => candidate.name)).toEqual(['Loved', 'New']);
    expect(ranked[0].rank).toBe(1);
  });

  it('excludes tracks already played in the session', () => {
    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'Played 0', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Fresh', artists: ['X'] },
      ),
      scores([artistAffinity('X', 1)]),
      { nowMs: NOW, session: sessionWith({ uri: 'spotify:track:1', artist: 'X' }) },
    );

    expect(ranked.map((candidate) => candidate.name)).toEqual(['Fresh']);
  });

  it('does not exclude a candidate solely because a different identity used its URI', () => {
    const ranked = rankCandidates(
      pool({ uri: 'spotify:track:1', name: 'Different recording', artists: ['Y'] }),
      scores([]),
      { session: sessionWith({ uri: 'spotify:track:1', artist: 'X' }) },
    );

    expect(ranked.map((candidate) => candidate.name)).toEqual(['Different recording']);
  });

  it('penalises a track heard today', () => {
    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'Recent', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Dormant', artists: ['X'] },
      ),
      scores(
        [artistAffinity('X', 1)],
        [trackAffinity('spotify:track:1', 'Recent', 'X', 0, NOW - 1_000)],
      ),
      { nowMs: NOW },
    );

    expect(ranked.map((candidate) => candidate.name)).toEqual(['Dormant', 'Recent']);
    expect(ranked[1].components.recency).toBeCloseTo(-0.3, 2);
  });

  it('halves the recency penalty after one half-life', () => {
    const ranked = rankCandidates(
      pool({ uri: 'spotify:track:1', name: 'Old', artists: ['X'] }),
      scores(
        [artistAffinity('X', 0)],
        [trackAffinity('spotify:track:1', 'Old', 'X', 0, NOW - 7 * DAY)],
      ),
      { nowMs: NOW },
    );

    expect(ranked[0].components.recency).toBeCloseTo(-0.15, 2);
  });

  it('rewards an artist already in the current session', () => {
    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'InSession', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Other', artists: ['Y'] },
      ),
      scores([]),
      { nowMs: NOW, session: sessionWith({ uri: 'spotify:track:9', artist: 'X' }) },
    );

    expect(ranked[0].name).toBe('InSession');
    expect(ranked[0].components.sessionFit).toBe(0.2);
  });

  it('limits the result and explains each candidate', () => {
    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'One', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Two', artists: ['X'] },
        { uri: 'spotify:track:3', name: 'Three', artists: ['X'] },
      ),
      scores([artistAffinity('X', 0.5)]),
      { nowMs: NOW, limit: 2 },
    );

    expect(ranked).toHaveLength(2);
    expect(ranked[0].explanation).toContain('artist +0.30');
  });
});
