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
        { uri: 'spotify:track:1', name: 'Played', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Fresh', artists: ['X'] },
      ),
      scores([artistAffinity('X', 1)]),
      { nowMs: NOW, session: sessionWith({ uri: 'spotify:track:1', artist: 'X' }) },
    );

    expect(ranked.map((candidate) => candidate.name)).toEqual(['Fresh']);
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

  it('gives no session bonus to an artist who was only skipped', () => {
    const session: ListeningSession = {
      startMs: NOW - 120_000,
      endMs: NOW - 30_000,
      segments: [
        {
          uri: 'spotify:track:9',
          name: 'Skipped',
          artist: 'X',
          startMs: NOW - 120_000,
          endMs: NOW - 30_000,
          listenedMs: 5_000,
          outcome: 'skipped',
          endedBy: 'next_track',
        },
      ],
      sourceFiles: ['fixture'],
    };

    const ranked = rankCandidates(
      pool(
        { uri: 'spotify:track:1', name: 'InSession', artists: ['X'] },
        { uri: 'spotify:track:2', name: 'Other', artists: ['Y'] },
      ),
      scores([]),
      { nowMs: NOW, session },
    );

    expect(ranked.every((candidate) => candidate.components.sessionFit === 0)).toBe(true);
  });

  it('ignores segments that end after the reference time', () => {
    const session: ListeningSession = {
      startMs: NOW + 60_000,
      endMs: NOW + 120_000,
      segments: [
        {
          uri: 'spotify:track:1',
          name: 'Played',
          artist: 'X',
          startMs: NOW + 60_000,
          endMs: NOW + 120_000,
          listenedMs: 30_000,
          outcome: 'completed',
          endedBy: 'next_track',
        },
      ],
      sourceFiles: ['fixture'],
    };

    const ranked = rankCandidates(
      pool({ uri: 'spotify:track:1', name: 'Played', artists: ['X'] }),
      scores([artistAffinity('X', 1)]),
      { nowMs: NOW, session },
    );

    // The future segment is not yet played, so the track is not excluded, and
    // the future artist earns no session bonus.
    expect(ranked.map((candidate) => candidate.name)).toEqual(['Played']);
    expect(ranked[0].components.sessionFit).toBe(0);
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
