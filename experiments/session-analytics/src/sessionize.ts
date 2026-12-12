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
  /** A real early move-on with less listening than this counts as skipped. */
  skipThresholdMs?: number;
  /** Supported listening covering this fraction of the duration counts as completed. */
  completionRatio?: number;
  /** Cap on position/wall divergence that still counts as continuous playback. */
  continuityToleranceMs?: number;
}

const MINUTE = 60_000;

// Conservative clock tolerance for one interval, shared with the cross-capture
// reconstructor. It is relative to the span with a small jitter floor and an
// absolute cap, so a short seek or faster-than-wall playback is not credited.
export const MAX_CONTINUITY_TOLERANCE_MS = 10_000;
export const MIN_CONTINUITY_TOLERANCE_MS = 250;
export const CONTINUITY_TOLERANCE_RATIO = 0.2;

/** Relative, bounded clock tolerance for one interval (matches reconstruct). */
export function continuityToleranceMs(
  deltaWallMs: number,
  maxMs = MAX_CONTINUITY_TOLERANCE_MS,
): number {
  return Math.min(
    maxMs,
    Math.max(MIN_CONTINUITY_TOLERANCE_MS, deltaWallMs * CONTINUITY_TOLERANCE_RATIO),
  );
}

const DEFAULTS = {
  // Calibrated against the 2026-12-01 captures, where real breaks between
  // listening bouts were 10-25 minutes; 30 minutes merged the whole afternoon
  // into one session.
  maxSilenceMs: 15 * MINUTE,
  skipThresholdMs: 30_000,
  completionRatio: 0.9,
  continuityToleranceMs: MAX_CONTINUITY_TOLERANCE_MS,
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
  /** Source file and receipt-clock flag of the previous observation. */
  lastFile?: string;
  lastUsedReceivedAt?: boolean;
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
 * the URI alone is not safe identity. Such a conflicting identity is also not
 * a track of its own: when the next identity-bearing broadcast resolves the
 * same name under a new URI, the conflict is a mixed transition and is dropped
 * so the incoming track starts once, with both parts from one broadcast. An
 * identity is never stitched together from one event's URI and another event's
 * name.
 */
export function sessionize(
  timeline: TimelineEvent[],
  options: SessionizeOptions = {},
): ListeningSession[] {
  const config = { ...DEFAULTS, ...options };
  const sessions: ListeningSession[] = [];
  const tracks = timeline.map((event) => resolveTrack(event));
  const mixed = mixedTransitionIndexes(timeline, tracks, config);

  let session: ListeningSession | null = null;
  let segment: WorkingSegment | null = null;
  let previous: TimelineEvent | null = null;

  for (let index = 0; index < timeline.length; index += 1) {
    const event = timeline[index];
    const track = tracks[index];
    if (track === null || mixed.has(index)) continue;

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

/**
 * Finds identity runs that are rapid-skip artifacts rather than tracks.
 *
 * A mixed transition keeps the outgoing track's URI but carries the incoming
 * track's metadata. The release-pair case reuses the same song name, so the
 * conflict can be invisible in `(uri, name)` and only show up in album,
 * duration or artist. Runs are therefore grouped by the full identity one
 * broadcast can supply, and a run is dropped only when its URI repeats the
 * previous run's URI, at least one metadata field differs from the previous
 * run and exactly matches the following run, and that following run resolves
 * the same metadata under a different URI. Genuine identity changes do not
 * converge this way and keep their own segment.
 */
function mixedTransitionIndexes(
  timeline: TimelineEvent[],
  tracks: (ResolvedTrack | null)[],
  config: Required<SessionizeOptions>,
): Set<number> {
  const nextIdentity: number[] = new Array(timeline.length).fill(-1);
  let next = -1;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    nextIdentity[index] = next;
    if (tracks[index] !== null) next = index;
  }

  const mixed = new Set<number>();
  let previousIndex = -1;
  let index = 0;
  while (index < timeline.length) {
    if (tracks[index] === null) {
      index += 1;
      continue;
    }

    const identity = trackIdentity(tracks[index]!);
    const run: number[] = [];
    let cursor: number = index;
    while (cursor !== -1 && trackIdentity(tracks[cursor]!) === identity) {
      run.push(cursor);
      cursor = nextIdentity[cursor];
    }

    const track = tracks[index]!;
    const previous = previousIndex === -1 ? null : tracks[previousIndex]!;
    const following = cursor === -1 ? null : tracks[cursor]!;
    if (
      previous !== null &&
      following !== null &&
      isMixedTransition(previous, track, following) &&
      !isBreak(timeline[previousIndex], timeline[index], config) &&
      !isBreak(timeline[run[run.length - 1]], timeline[cursor], config)
    ) {
      for (const runIndex of run) mixed.add(runIndex);
    }

    previousIndex = run[run.length - 1];
    index = cursor === -1 ? timeline.length : cursor;
  }

  return mixed;
}

/**
 * The full identity one broadcast can supply. Fields the broadcast omitted are
 * absent in the fingerprint rather than filled from another event.
 */
function trackIdentity(track: ResolvedTrack): string {
  return JSON.stringify([
    track.uri ?? null,
    track.name ?? null,
    track.artist ?? null,
    track.album ?? null,
    track.durationMs ?? null,
  ]);
}

/**
 * True only for the shape Spotify produces when it pairs the incoming track's
 * metadata with the outgoing URI: the previous track's URI is repeated, some
 * metadata moved to the following track, and the following broadcast supplies
 * that metadata under a new URI. Same-name release pairs are handled through
 * album, duration or artist. A known title or artist disagreement vetoes the
 * match; absent fields are unknown and never counted as a difference.
 */
function isMixedTransition(
  previous: ResolvedTrack,
  conflicting: ResolvedTrack,
  following: ResolvedTrack,
): boolean {
  if (
    previous.uri === undefined ||
    conflicting.uri === undefined ||
    following.uri === undefined ||
    previous.uri !== conflicting.uri ||
    conflicting.uri === following.uri
  ) {
    return false;
  }

  // A shared album or duration cannot override evidence of a different track.
  if (
    knownMismatch(conflicting.name, following.name) ||
    knownMismatch(conflicting.artist, following.artist)
  ) {
    return false;
  }

  return (
    differsAndMatches(previous.name, conflicting.name, following.name) ||
    differsAndMatches(previous.artist, conflicting.artist, following.artist) ||
    differsAndMatches(previous.album, conflicting.album, following.album) ||
    differsAndMatches(previous.durationMs, conflicting.durationMs, following.durationMs)
  );
}

function knownMismatch(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a !== b;
}

/**
 * The conflicting broadcast moved away from the previous identity on a field
 * the following broadcast confirms exactly. Missing values cannot qualify.
 */
function differsAndMatches<T>(
  previous: T | undefined,
  conflicting: T | undefined,
  following: T | undefined,
): boolean {
  return (
    previous !== undefined &&
    conflicting !== undefined &&
    following !== undefined &&
    conflicting !== previous &&
    conflicting === following
  );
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
    lastFile: event.file,
    lastUsedReceivedAt: event.usedReceivedAt,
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
    const lastPositionMs = segment.lastPositionMs;
    const lastAtMs = segment.lastAtMs;
    if (lastPositionMs !== undefined && lastAtMs !== undefined) {
      const deltaWall = event.atMs - lastAtMs;
      const deltaPosition = position - lastPositionMs;
      // A forward interval is only credited when it is supported: same source,
      // posted clocks, the previous observation was playing and the current
      // state is known (playing or paused), and the position advanced within
      // the bounded relative tolerance. A seek, a cross-source gap, a
      // receipt-clock fallback, or faster-than-wall playback is not listening
      // time. A backward jump adds nothing itself; re-listening after the seek
      // is genuinely heard time in the same segment.
      const supported =
        playing !== undefined &&
        segment.lastPlaying === true &&
        segment.lastFile === event.file &&
        segment.lastUsedReceivedAt === false &&
        !event.usedReceivedAt &&
        deltaWall > 0 &&
        deltaPosition > 0;

      if (supported) {
        const tolerance = continuityToleranceMs(deltaWall, config.continuityToleranceMs);
        if (Math.abs(deltaPosition - deltaWall) <= tolerance) {
          // Never credit more than the wall time that actually passed.
          segment.listenedMs += Math.min(deltaPosition, deltaWall);
        }
      }
    }

    segment.lastPositionMs = position;
    segment.endPositionMs = position;
    if (segment.startPositionMs === undefined) segment.startPositionMs = position;
  } else {
    // Missing position: drop the anchor so a later observation cannot span it.
    segment.lastPositionMs = undefined;
  }

  if (playing !== undefined) {
    segment.lastPlaying = playing;
  } else {
    // Missing playback state: drop the anchor so the next interval cannot be
    // credited across the unknown state.
    segment.lastPlaying = undefined;
  }
  if (playing === true) segment.hasPlayed = true;
  segment.lastAtMs = event.atMs;
  segment.lastFile = event.file;
  segment.lastUsedReceivedAt = event.usedReceivedAt;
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
    outcome: classify(segment, config, endedBy),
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
  endedBy: SegmentEnd,
): SegmentOutcome {
  const { durationMs, listenedMs } = segment;
  // Completion is supported listening coverage, not a near-end position that a
  // seek or a single late snapshot could reach.
  if (
    durationMs !== undefined &&
    durationMs > 0 &&
    listenedMs >= durationMs * config.completionRatio
  ) {
    return 'completed';
  }
  // Only a real early move-on is a skip. Zero evidence and censored endings
  // (listening stopped) are unknown, never a verdict.
  if (endedBy === 'next_track' && listenedMs > 0 && listenedMs < config.skipThresholdMs) {
    return 'skipped';
  }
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

  // A position advance can only explain the gap when both events describe the
  // same track: a track change resets position, so a forward jump across
  // different tracks says nothing about elapsed listening.
  const beforeTrack = resolveTrack(previous);
  const afterTrack = resolveTrack(next);
  if (!beforeTrack || !afterTrack || beforeTrack.key !== afterTrack.key) return true;

  const before = resolvePlayback(previous);
  const after = resolvePlayback(next);
  const beforePosition = before?.position_ms;
  const afterPosition = after?.position_ms;

  if (
    previous.file !== next.file ||
    previous.usedReceivedAt ||
    next.usedReceivedAt ||
    before?.is_playing !== true ||
    after?.is_playing !== true ||
    beforePosition === undefined ||
    afterPosition === undefined ||
    afterPosition <= beforePosition
  ) {
    return true;
  }

  const deltaPosition = afterPosition - beforePosition;
  const tolerance = continuityToleranceMs(elapsed, config.continuityToleranceMs);
  if (Math.abs(deltaPosition - elapsed) > tolerance) return true;

  const progress = Math.min(deltaPosition, elapsed);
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
