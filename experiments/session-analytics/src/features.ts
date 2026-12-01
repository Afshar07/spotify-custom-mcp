import type { ListeningSession, PlaySegment } from './sessionize.ts';

export interface SessionFeatures {
  startMs: number;
  endMs: number;
  wallMs: number;
  listenedMs: number;
  segments: number;
  distinctTracks: number;
  distinctArtists: number;
  /** Plays beyond the first for the same track inside this session. */
  repeats: number;
  skipRate: number;
  completionRate: number;
  unknownRate: number;
  longestArtistRun: number;
}

export interface TrackRepetition {
  key: string;
  uri?: string;
  name?: string;
  artist?: string;
  plays: number;
  sessions: number;
  /** Plays that repeat a track already heard in the same session. */
  withinSessionRepeats: number;
  /** Shortest gap between two plays of this track inside one session. */
  minGapMs?: number;
  listenedMs: number;
  skippedPlays: number;
}

export interface ArtistRun {
  artist: string;
  length: number;
  sessionStartMs: number;
}

export interface FeatureSet {
  sessions: SessionFeatures[];
  repeats: TrackRepetition[];
  artistRuns: ArtistRun[];
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

/**
 * Describes each listening session and finds repetition.
 *
 * A repeat is the same track fingerprint `(uri, name, artist)` played again —
 * the strongest positive signal the observer can capture, especially when the
 * earlier play was skipped. Repeats are counted inside a session (the signal
 * the engine cares about) and across sessions (habit, not immediate intent).
 */
export function analyse(sessions: ListeningSession[]): FeatureSet {
  const features: SessionFeatures[] = [];
  const runs: ArtistRun[] = [];
  const tracks = new Map<string, TrackRepetition>();
  const sessionsByTrack = new Map<string, Set<number>>();

  sessions.forEach((session, sessionIndex) => {
    const keys = new Set<string>();
    const artists = new Set<string>();
    let longestRun = 0;
    let runArtist: string | undefined;
    let runLength = 0;

    const flushRun = (): void => {
      if (runArtist !== undefined && runLength >= 2) {
        runs.push({ artist: runArtist, length: runLength, sessionStartMs: session.startMs });
      }
    };

    for (const segment of session.segments) {
      keys.add(trackKey(segment));
      artists.add(artistOf(segment));

      if (segment.artist !== undefined && segment.artist === runArtist) {
        runLength += 1;
      } else {
        flushRun();
        runArtist = segment.artist;
        runLength = 1;
      }
      if (runLength > longestRun) longestRun = runLength;
    }
    flushRun();

    features.push({
      startMs: session.startMs,
      endMs: session.endMs,
      wallMs: session.endMs - session.startMs,
      listenedMs: session.segments.reduce((sum, segment) => sum + segment.listenedMs, 0),
      segments: session.segments.length,
      distinctTracks: keys.size,
      distinctArtists: artists.size,
      repeats: session.segments.length - keys.size,
      skipRate: rate(session.segments, 'skipped'),
      completionRate: rate(session.segments, 'completed'),
      unknownRate: rate(session.segments, 'unknown'),
      longestArtistRun: longestRun,
    });

    const playsThisSession = new Map<string, PlaySegment[]>();
    for (const segment of session.segments) {
      const key = trackKey(segment);
      const list = playsThisSession.get(key) ?? [];
      list.push(segment);
      playsThisSession.set(key, list);

      const track = tracks.get(key) ?? {
        key,
        plays: 0,
        sessions: 0,
        withinSessionRepeats: 0,
        listenedMs: 0,
        skippedPlays: 0,
      };
      track.plays += 1;
      track.listenedMs += segment.listenedMs;
      if (segment.outcome === 'skipped') track.skippedPlays += 1;
      if (segment.uri !== undefined) track.uri = segment.uri;
      if (segment.name !== undefined) track.name = segment.name;
      if (segment.artist !== undefined) track.artist = segment.artist;
      tracks.set(key, track);

      const seen = sessionsByTrack.get(key) ?? new Set<number>();
      seen.add(sessionIndex);
      sessionsByTrack.set(key, seen);
    }

    for (const [key, plays] of playsThisSession) {
      const track = tracks.get(key);
      if (!track) continue;
      track.withinSessionRepeats += plays.length - 1;
      for (let index = 1; index < plays.length; index += 1) {
        const gap = plays[index].startMs - plays[index - 1].endMs;
        if (track.minGapMs === undefined || gap < track.minGapMs) track.minGapMs = gap;
      }
    }
  });

  for (const [key, track] of tracks) {
    track.sessions = sessionsByTrack.get(key)?.size ?? 0;
  }

  return {
    sessions: features,
    repeats: [...tracks.values()]
      .filter((track) => track.plays > 1)
      .sort((a, b) => b.plays - a.plays || b.listenedMs - a.listenedMs),
    artistRuns: runs.sort((a, b) => b.length - a.length),
  };
}

/** Same identity rule as segmentation: the URI alone is not safe. */
export function trackKey(segment: PlaySegment): string {
  return [segment.uri ?? '', segment.name ?? '', segment.artist ?? ''].join('|');
}

function artistOf(segment: PlaySegment): string {
  return segment.artist ?? 'unknown';
}

function rate(segments: PlaySegment[], outcome: PlaySegment['outcome']): number {
  if (segments.length === 0) return 0;
  const count = segments.filter((segment) => segment.outcome === outcome).length;
  return round(count / segments.length);
}
