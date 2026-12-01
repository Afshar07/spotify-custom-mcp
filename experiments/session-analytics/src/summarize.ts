import type { ListeningSession, SegmentOutcome } from './sessionize.ts';

export interface OutcomeCounts {
  completed: number;
  skipped: number;
  unknown: number;
}

export interface TrackSummary {
  key: string;
  uri?: string;
  name?: string;
  artist?: string;
  plays: number;
  listenedMs: number;
  outcomes: OutcomeCounts;
}

export interface ArtistSummary {
  artist: string;
  segments: number;
  listenedMs: number;
}

export interface SessionSummary {
  startMs: number;
  endMs: number;
  segments: number;
  listenedMs: number;
  outcomes: OutcomeCounts;
  sourceFiles: string[];
}

export interface Summary {
  sessions: number;
  segments: number;
  listenedMs: number;
  outcomes: OutcomeCounts;
  sessionList: SessionSummary[];
  tracks: TrackSummary[];
  artists: ArtistSummary[];
}

/** Aggregates sessions into per-session, per-track and per-artist numbers. */
export function summarize(sessions: ListeningSession[]): Summary {
  const total: Summary = {
    sessions: sessions.length,
    segments: 0,
    listenedMs: 0,
    outcomes: { completed: 0, skipped: 0, unknown: 0 },
    sessionList: [],
    tracks: [],
    artists: [],
  };

  const tracks = new Map<string, TrackSummary>();
  const artists = new Map<string, ArtistSummary>();

  for (const session of sessions) {
    const sessionOutcomes: OutcomeCounts = { completed: 0, skipped: 0, unknown: 0 };
    let sessionListened = 0;

    for (const segment of session.segments) {
      total.segments += 1;
      total.listenedMs += segment.listenedMs;
      total.outcomes[segment.outcome] += 1;
      sessionOutcomes[segment.outcome] += 1;
      sessionListened += segment.listenedMs;

      const key = [segment.uri ?? '', segment.name ?? '', segment.artist ?? ''].join('|');
      const track = tracks.get(key) ?? {
        key,
        plays: 0,
        listenedMs: 0,
        outcomes: { completed: 0, skipped: 0, unknown: 0 },
      };
      track.plays += 1;
      track.listenedMs += segment.listenedMs;
      track.outcomes[segment.outcome] += 1;
      if (segment.uri !== undefined) track.uri = segment.uri;
      if (segment.name !== undefined) track.name = segment.name;
      if (segment.artist !== undefined) track.artist = segment.artist;
      tracks.set(key, track);

      const artistName = segment.artist ?? 'unknown';
      const artist = artists.get(artistName) ?? { artist: artistName, segments: 0, listenedMs: 0 };
      artist.segments += 1;
      artist.listenedMs += segment.listenedMs;
      artists.set(artistName, artist);
    }

    total.sessionList.push({
      startMs: session.startMs,
      endMs: session.endMs,
      segments: session.segments.length,
      listenedMs: sessionListened,
      outcomes: sessionOutcomes,
      sourceFiles: [...session.sourceFiles],
    });
  }

  total.tracks = [...tracks.values()].sort((a, b) => b.listenedMs - a.listenedMs);
  total.artists = [...artists.values()].sort((a, b) => b.listenedMs - a.listenedMs);
  return total;
}

export type { SegmentOutcome };
