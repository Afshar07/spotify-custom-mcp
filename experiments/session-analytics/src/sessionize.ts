import type { RawPlayback, TimelineEvent } from './model.ts';

export type SegmentOutcome = 'completed' | 'skipped' | 'unknown';

/** Why a segment ended: the next track started, or listening stopped. */
export type SegmentEnd = 'next_track' | 'session_end';

export interface PlaySegment {
  uri?: string;
  name?: string;
  artist?: string;
  album?: string;
  startMs: number;
  endMs: number;
  /** Known listening time inside the segment, never more than wall time. */
  listenedMs: number;
  startPositionMs?: number;
  endPositionMs?: number;
  durationMs?: number;
  outcome: SegmentOutcome;
  /**
   * `next_track` means the user moved on; `session_end` means playback simply
   * stopped. The same partial listen is negative in the first case and neutral
   * in the second, so scoring needs the distinction.
   */
  endedBy: SegmentEnd;
}

export interface ListeningSession {
  startMs: number;
  endMs: number;
  segments: PlaySegment[];
  sourceFiles: string[];
}

export interface SessionizeOptions {
  /** Silence above this starts a new listening session. */
  maxSilenceMs?: number;
  /** A segment with less listening than this counts as skipped. */
  skipThresholdMs?: number;
  /** Reaching this fraction of the track duration counts as completed. */
  completionRatio?: number;
  /** Position and wall time may differ by this much and still be continuous. */
  continuityToleranceMs?: number;
}

const MINUTE = 60_000;

const DEFAULTS = {
  // Calibrated against the 2026-12-01 captures, where real breaks between
  // listening bouts were 10-25 minutes; 30 minutes merged the whole afternoon
  // into one session.
  maxSilenceMs: 15 * MINUTE,
  skipThresholdMs: 30_000,
  completionRatio: 0.9,
  continuityToleranceMs: 10_000,
} satisfies Required<SessionizeOptions>;

interface WorkingSegment {
  uri?: string;
  name?: string;
  artist?: string;
  album?: string;
  key: string;
  startMs: number;
  endMs: number;
  listenedMs: number;
  startPositionMs?: number;
  endPositionMs?: number;
  durationMs?: number;
  lastPositionMs?: number;
  lastAtMs?: number;
  lastPlaying?: boolean;
  /** A segment only counts once playback was actually observed playing. */
  hasPlayed: boolean;
}

interface ResolvedTrack {
  key: string;
  uri?: string;
  name?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
}

/**
 * Rebuilds listening sessions and play segments from the event timeline.
 *
 * The unit is a *listening session*, not a file: captures are merged, and a
 * session is split on real silence (wall time not accounted for by playback
 * progress), not on event absence — a cached observer defers delivery by about
 * two minutes, and a killed process can leave a much longer gap while the user
 * kept listening.
 *
 * Attribution keys on `(uri, name, artist)`. Spotify has been observed pairing
 * an incoming track's metadata with the outgoing `id` during a rapid skip, so
 * the URI alone is not safe identity.
 */
export function sessionize(
  timeline: TimelineEvent[],
  options: SessionizeOptions = {},
): ListeningSession[] {
  const config = { ...DEFAULTS, ...options };
  const sessions: ListeningSession[] = [];

  let session: ListeningSession | null = null;
  let segment: WorkingSegment | null = null;
  let previous: TimelineEvent | null = null;

  for (const event of timeline) {
    const track = resolveTrack(event);
    if (!track) continue;

    const playback = resolvePlayback(event);

    if (session !== null && previous !== null && isBreak(previous, event, config)) {
      const finished = segment === null ? null : finishSegment(segment, config, 'session_end');
      if (finished !== null) session.segments.push(finished);
      sessions.push(session);
      session = null;
      segment = null;
    }

    if (session === null) {
      session = {
        startMs: event.atMs,
        endMs: event.atMs,
        segments: [],
        sourceFiles: [event.file],
      };
      segment = startSegment(event, track, playback);
    } else if (segment === null || segment.key !== track.key) {
      const finished = segment === null ? null : finishSegment(segment, config, 'next_track');
      if (finished !== null) session.segments.push(finished);
      segment = startSegment(event, track, playback);
      if (!session.sourceFiles.includes(event.file)) session.sourceFiles.push(event.file);
    } else {
      accumulate(segment, event, playback, config);
    }

    session.endMs = event.atMs;
    previous = event;
  }

  if (session !== null) {
    const finished = segment === null ? null : finishSegment(segment, config, 'session_end');
    if (finished !== null) session.segments.push(finished);
    sessions.push(session);
  }

  return sessions.filter((candidate) => candidate.segments.length > 0);
}

function startSegment(
  event: TimelineEvent,
  track: ResolvedTrack,
  playback: RawPlayback | undefined,
): WorkingSegment {
  const segment: WorkingSegment = {
    key: track.key,
    startMs: event.atMs,
    endMs: event.atMs,
    listenedMs: 0,
    lastAtMs: event.atMs,
    lastPlaying: playback?.is_playing,
    lastPositionMs: playback?.position_ms,
    hasPlayed: playback?.is_playing === true,
  };
  if (track.uri !== undefined) segment.uri = track.uri;
  if (track.name !== undefined) segment.name = track.name;
  if (track.artist !== undefined) segment.artist = track.artist;
  if (track.album !== undefined) segment.album = track.album;
  if (track.durationMs !== undefined) segment.durationMs = track.durationMs;
  if (playback?.position_ms !== undefined) {
    segment.startPositionMs = playback.position_ms;
    segment.endPositionMs = playback.position_ms;
  }
  return segment;
}

function accumulate(
  segment: WorkingSegment,
  event: TimelineEvent,
  playback: RawPlayback | undefined,
  config: Required<SessionizeOptions>,
): void {
  const position = playback?.position_ms;
  const playing = playback?.is_playing;

  if (position !== undefined) {
    if (
      segment.lastPositionMs !== undefined &&
      segment.lastAtMs !== undefined &&
      segment.lastPlaying === true &&
      playing !== false
    ) {
      const deltaWall = event.atMs - segment.lastAtMs;
      const deltaPosition = position - segment.lastPositionMs;
      if (deltaWall > 0 && deltaPosition > 0) {
        const continuous = Math.abs(deltaPosition - deltaWall) <= config.continuityToleranceMs;
        // Never credit more than the wall time that actually passed.
        segment.listenedMs += continuous
          ? deltaPosition
          : Math.min(deltaPosition, deltaWall);
      }
    }

    segment.lastPositionMs = position;
    segment.endPositionMs = position;
    if (segment.startPositionMs === undefined) segment.startPositionMs = position;
  }

  if (playing !== undefined) segment.lastPlaying = playing;
  if (playing === true) segment.hasPlayed = true;
  segment.lastAtMs = event.atMs;
  segment.endMs = event.atMs;
}

/**
 * Returns null for a segment that was never observed playing — a paused
 * snapshot replayed at launch is not a play, and must not be counted (nor
 * classified as "completed" because the pause happened near the end).
 */
function finishSegment(
  segment: WorkingSegment,
  config: Required<SessionizeOptions>,
  endedBy: SegmentEnd,
): PlaySegment | null {
  if (!segment.hasPlayed) return null;

  const finished: PlaySegment = {
    startMs: segment.startMs,
    endMs: segment.endMs,
    listenedMs: Math.round(segment.listenedMs),
    outcome: classify(segment, config),
    endedBy,
  };
  if (segment.uri !== undefined) finished.uri = segment.uri;
  if (segment.name !== undefined) finished.name = segment.name;
  if (segment.artist !== undefined) finished.artist = segment.artist;
  if (segment.album !== undefined) finished.album = segment.album;
  if (segment.startPositionMs !== undefined) finished.startPositionMs = segment.startPositionMs;
  if (segment.endPositionMs !== undefined) finished.endPositionMs = segment.endPositionMs;
  if (segment.durationMs !== undefined) finished.durationMs = segment.durationMs;
  return finished;
}

function classify(
  segment: WorkingSegment,
  config: Required<SessionizeOptions>,
): SegmentOutcome {
  const { durationMs, endPositionMs, listenedMs } = segment;
  if (
    durationMs !== undefined &&
    endPositionMs !== undefined &&
    durationMs > 0 &&
    endPositionMs >= durationMs * config.completionRatio
  ) {
    return 'completed';
  }
  if (listenedMs < config.skipThresholdMs) return 'skipped';
  return 'unknown';
}

/**
 * True when the time between two events cannot be explained by playback
 * progress, and that unexplained time exceeds the silence threshold.
 */
function isBreak(
  previous: TimelineEvent,
  next: TimelineEvent,
  config: Required<SessionizeOptions>,
): boolean {
  const elapsed = next.atMs - previous.atMs;
  if (elapsed <= config.maxSilenceMs) return false;

  const before = resolvePlayback(previous);
  const after = resolvePlayback(next);
  let progress = 0;

  if (
    before?.is_playing === true &&
    after?.is_playing === true &&
    before.position_ms !== undefined &&
    after.position_ms !== undefined &&
    after.position_ms > before.position_ms
  ) {
    progress = after.position_ms - before.position_ms;
  }

  return elapsed - progress > config.maxSilenceMs;
}

const BLANK = /^\s*$/;

/**
 * Typed `track`, or — for captures written before v0.2.1 — the same values from
 * `raw`, which the observer has always preserved verbatim.
 */
export function resolveTrack(event: TimelineEvent): ResolvedTrack | null {
  const typed = event.track;
  const raw = event.raw ?? {};

  const uri = text(typed?.uri) ?? text(raw['id']);
  const name = text(typed?.name) ?? text(raw['track']);
  const artist = text(typed?.artist) ?? text(raw['artist']);
  if (!uri && !name) return null;

  const durationMs =
    number(typed?.duration_ms) ?? number(raw['length']) ?? number(raw['duration']);
  const album = text(typed?.album) ?? text(raw['album']);

  const track: ResolvedTrack = { key: [uri ?? '', name ?? '', artist ?? ''].join('|') };
  if (uri) track.uri = uri;
  if (name) track.name = name;
  if (artist) track.artist = artist;
  if (album) track.album = album;
  if (durationMs !== undefined) track.durationMs = durationMs;
  return track;
}

/** Typed `playback`, or the raw extras for pre-v0.2.1 captures. */
export function resolvePlayback(event: TimelineEvent): RawPlayback | undefined {
  const typed = event.playback;
  const raw = event.raw ?? {};

  const isPlaying = typed?.is_playing ?? boolean(raw['playing']) ?? boolean(raw['playstate']);
  const position = number(typed?.position_ms) ?? number(raw['playbackPosition']);

  if (isPlaying === undefined && position === undefined) return undefined;
  const playback: RawPlayback = {};
  if (isPlaying !== undefined) playback.is_playing = isPlaying;
  if (position !== undefined) playback.position_ms = position;
  return playback;
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string' || BLANK.test(value)) return undefined;
  return value;
}

function number(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function boolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}
