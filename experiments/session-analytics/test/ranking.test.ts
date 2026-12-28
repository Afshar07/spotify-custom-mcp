import { describe, expect, it } from 'vitest';

import type { CandidatePool } from '../src/candidates.ts';
import { buildBaselineIndex, rankCandidates } from '../src/ranking.ts';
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

  it('returns identical results, components, explanations, and tie-breaking for ScoreSet and prebuilt BaselineIndex', () => {
    const scoreSet: ScoreSet = {
      artists: [
        artistAffinity('TieArtist', 0.2),
        artistAffinity('TieArtist', 0.8), // duplicate artist: last-entry-wins
        { key: 'FallbackKeyArtist', score: 0.5, confidence: 0.6, plays: 2, evidence: [] },
        artistAffinity('Other', 0.4),
      ],
      tracks: [
        // Entry without uri that carries the newest evidence timestamp
        {
          key: 'no-uri-newest',
          name: 'Local Only',
          artist: 'Other',
          score: 0.9,
          confidence: 1,
          plays: 1,
          evidence: [
            {
              atMs: NOW,
              outcome: 'completed',
              replay: false,
              signal: 1,
              weight: 1,
              decay: 1,
              contribution: 1,
            },
          ],
        },
        // Duplicate track URI: first has evidence, second updates score without evidence
        trackAffinity('spotify:track:dup', 'Dup', 'TieArtist', 0.1, NOW - 2 * DAY),
        trackAffinity('spotify:track:dup', 'Dup', 'TieArtist', 0.9),
        // Duplicate track URI: both have evidence -> last-entry-wins for both affinity and lastPlayed
        trackAffinity('spotify:track:recent', 'Recent', 'Other', 0.3, NOW - 10 * DAY),
        trackAffinity('spotify:track:recent', 'Recent', 'Other', 0.6, NOW - 1 * DAY),
        trackAffinity('spotify:track:tie-b', 'Beta', 'TieArtist', 0.5, NOW - 5 * DAY),
        trackAffinity('spotify:track:tie-a', 'Alpha', 'TieArtist', 0.5, NOW - 5 * DAY),
      ],
    };

    const candidatePool = pool(
      { uri: 'spotify:track:tie-b', name: 'Beta', artists: ['TieArtist'] },
      { uri: 'spotify:track:tie-a', name: 'Alpha', artists: ['TieArtist'] },
      { uri: 'spotify:track:dup', name: 'Dup', artists: ['TieArtist'] },
      { uri: 'spotify:track:recent', name: 'Recent', artists: ['Other'] },
      { uri: 'spotify:track:fallback', name: 'Fallback', artists: ['FallbackKeyArtist'] },
      { uri: 'spotify:track:played', name: 'Played', artists: ['TieArtist'] },
      { uri: 'spotify:track:unknown', name: 'Unknown', artists: ['Nobody'] },
    );

    const archive = {
      artists: new Map([['Other', { sum: 0.8, count: 2 }]]),
      tracks: new Map([['spotify:track:fallback', { sum: 0.4, count: 1 }]]),
    };
    const session = sessionWith({ uri: 'spotify:track:played', artist: 'Other' });
    const index = buildBaselineIndex(scoreSet);

    expect(index.latestEvidenceMs).toBe(NOW);
    expect(index.trackAffinity.get('spotify:track:dup')?.score).toBe(0.9);
    expect(index.lastPlayed.get('spotify:track:dup')).toBe(NOW - 2 * DAY);
    expect(index.lastPlayed.get('spotify:track:recent')).toBe(NOW - 1 * DAY);
    expect(index.artistAffinity.get('TieArtist')?.score).toBe(0.8);
    expect(index.artistAffinity.get('FallbackKeyArtist')?.score).toBe(0.5);

    // Omitting nowMs exercises latestEvidenceMs computed before uri filtering
    const fromRawNoNow = rankCandidates(candidatePool, scoreSet, { session, archive, limit: 10 });
    const fromIndexNoNow = rankCandidates(candidatePool, index, { session, archive, limit: 10 });
    expect(JSON.stringify(fromIndexNoNow)).toBe(JSON.stringify(fromRawNoNow));

    // Explicit nowMs exercises recency decay and session filtering
    const fromRawWithNow = rankCandidates(candidatePool, scoreSet, {
      nowMs: NOW + DAY,
      session,
      archive,
      limit: 5,
    });
    const fromIndexWithNow = rankCandidates(candidatePool, index, {
      nowMs: NOW + DAY,
      session,
      archive,
      limit: 5,
    });
    expect(JSON.stringify(fromIndexWithNow)).toBe(JSON.stringify(fromRawWithNow));

    // Tie-breaking order: Alpha before Beta when scores are equal
    const tieNames = fromIndexNoNow
      .filter((c) => c.name === 'Alpha' || c.name === 'Beta')
      .map((c) => c.name);
    expect(tieNames).toEqual(['Alpha', 'Beta']);
  });
});
