import type { RawPlayback, TimelineEvent } from './model.ts';

export type SegmentOutcome = 'completed' | 'skipped' | 'unknown';

/** Boundary: the next play started (including a repeat), or the inferred session ended. */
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
  /** Conflicting same-URI identity without enough consistent playback to resolve it. */
  identityAmbiguous?: true;
  outcome: SegmentOutcome;
  /**
   * `next_track` is a new play, not evidence that the listener skipped.
   * `session_end` is a timeline break or the end of the available observations.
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
  /** Required fraction of the duration for distinct position coverage and final position. */
  completionRatio?: number;
  /** Upper bound on the allowed difference between position and wall time. */
  continuityToleranceMs?: number;
}

const MINUTE = 60_000;
const IDENTITY_CONFIRMATION_MS = 1_000;
const REPLAY_JITTER_MS = 1_500;
const DURATION_MATCH_MS = 2;

const DEFAULTS = {
  // Calibrated against the 2026-12-01 captures, where real breaks between
  // listening bouts were 10-25 minutes; 30 minutes merged the whole afternoon.
  maxSilenceMs: 15 * MINUTE,
  skipThresholdMs: 30_000,
  completionRatio: 0.9,
  continuityToleranceMs: 10_000,
} satisfies Required<SessionizeOptions>;

interface PositionRange {
  start: number;
  end: number;
}

interface WorkingSegment {
  uri?: string;
  name?: string;
  artist?: string;
  album?: string;
  albumId?: string;
  durationMs?: number;
  keys: Set<string>;
  startMs: number;
  endMs: number;
  listenedMs: number;
  coveredRanges: PositionRange[];
  corroboratedMs: number;
  identityConflict?: true;
  startPositionMs?: number;
  endPositionMs?: number;
  lastPositionMs?: number;
  lastPositionAtMs?: number;
  positionAdvanced: boolean;
  lastPlaying?: boolean;
  hasPlayed: boolean;
}

interface WorkingSession {
  session: ListeningSession;
  segment: WorkingSegment;
  lastTimedAtMs: number;
}

interface ResolvedTrack {
  key: string;
  uri?: string;
  name?: string;
  artist?: string;
  album?: string;
  albumId?: string;
  durationMs?: number;
}

/**
 * Rebuilds listening sessions and play segments from the event timeline.
 * Files are merged; measured progress can explain a long gap between events.
 * Attribution starts with `(uri, name, artist)` rather than trusting a
 * potentially stale URI on its own.
 */
export function sessionize(
  timeline: TimelineEvent[],
  options: SessionizeOptions = {},
): ListeningSession[] {
  const config = { ...DEFAULTS, ...options };
  const sessions: ListeningSession[] = [];
  let active: WorkingSession | undefined;

  for (const event of timeline) {
    const track = resolveTrack(event);
    const playback = resolvePlayback(event);
    if (track === null && playback?.is_playing === undefined) continue;

    const sameTrack = active !== undefined && track !== null &&
      sameSegment(active.segment, track, event, playback, config.continuityToleranceMs);
    if (
      active?.segment.hasPlayed && !sameTrack &&
      track?.uri !== undefined && track.uri === active.segment.uri &&
      event.type === 'metadata_changed' && playback?.is_playing === undefined
    ) {
      // One conflicting label snapshot shouldn't divide an attributed play
      // before a playback state corroborates the identity change.
      continue;
    }

    const credit = active !== undefined && (sameTrack || (track === null && playback?.is_playing === false))
      ? playbackProgress(active.segment, event, playback, config.continuityToleranceMs)
      : 0;
    const timed = !sameTrack || playback?.is_playing !== undefined || credit > 0;

    // The same anchor and continuity rule govern both listening credit and gaps.
    // Untimed metadata that leaves the track unchanged cannot reset the gap clock.
    if (active && timed && event.atMs - active.lastTimedAtMs - credit > config.maxSilenceMs) {
      appendFinished(active, config, 'session_end');
      sessions.push(active.session);
      active = undefined;
    }

    if (active === undefined) {
      if (track === null) continue;
      active = {
        session: {
          startMs: event.atMs,
          endMs: event.atMs,
          segments: [],
          sourceFiles: [event.file],
        },
        segment: startSegment(event, track, playback),
        lastTimedAtMs: event.atMs,
      };
      continue;
    }

    const { session, segment } = active;
    if (track === null) {
      if (credit > 0) {
        accumulate(segment, event, playback, credit, false);
      } else {
        // A state event without attributable progress still ends the known interval.
        clearPositionAnchor(segment);
        delete segment.lastPlaying;
      }
    } else if (sameTrack && !isReplay(segment, event, playback, config.completionRatio)) {
      segment.keys.add(track.key);
      if (track.albumId !== undefined) segment.albumId = track.albumId;
      if (segment.album === undefined && track.album !== undefined) segment.album = track.album;
      if (segment.durationMs === undefined && track.durationMs !== undefined) {
        segment.durationMs = track.durationMs;
      }
      accumulate(segment, event, playback, credit, true);
    } else {
      const conflicting = !sameTrack && segment.uri !== undefined && segment.uri === track.uri;
      if (conflicting) segment.identityConflict = true;
      appendFinished(active, config, 'next_track');
      active.segment = startSegment(event, track, playback);
      if (conflicting) active.segment.identityConflict = true;
    }

    if (!session.sourceFiles.includes(event.file)) session.sourceFiles.push(event.file);
    session.endMs = event.atMs;
    if (timed) active.lastTimedAtMs = event.atMs;
  }

  if (active) {
    appendFinished(active, config, 'session_end');
    sessions.push(active.session);
  }

  return sessions.filter((candidate) => candidate.segments.length > 0);
}

function appendFinished(
  active: WorkingSession,
  config: Required<SessionizeOptions>,
  endedBy: SegmentEnd,
): void {
  const finished = finishSegment(active.segment, config, endedBy);
  if (finished !== null) active.session.segments.push(finished);
}

function startSegment(
  event: TimelineEvent,
  track: ResolvedTrack,
  playback: RawPlayback | undefined,
): WorkingSegment {
  const segment: WorkingSegment = {
    keys: new Set([track.key]),
    startMs: event.atMs,
    endMs: event.atMs,
    listenedMs: 0,
    coveredRanges: [],
    corroboratedMs: 0,
    positionAdvanced: false,
    lastPlaying: playback?.is_playing,
    hasPlayed: playback?.is_playing === true,
  };
  if (track.uri !== undefined) segment.uri = track.uri;
  if (track.name !== undefined) segment.name = track.name;
  if (track.artist !== undefined) segment.artist = track.artist;
  if (track.album !== undefined) segment.album = track.album;
  if (track.albumId !== undefined) segment.albumId = track.albumId;
  if (track.durationMs !== undefined) segment.durationMs = track.durationMs;
  if (playback?.position_ms !== undefined) {
    segment.lastPositionMs = playback.position_ms;
    segment.lastPositionAtMs = event.atMs;
    segment.startPositionMs = playback.position_ms;
    segment.endPositionMs = playback.position_ms;
  }
  return segment;
}

function sameSegment(
  segment: WorkingSegment,
  track: ResolvedTrack,
  event: TimelineEvent,
  playback: RawPlayback | undefined,
  tolerance: number,
): boolean {
  const albumMatch = segment.albumId !== undefined && segment.albumId === track.albumId;
  const durationMatch = segment.durationMs !== undefined && track.durationMs !== undefined &&
    Math.abs(segment.durationMs - track.durationMs) <= DURATION_MATCH_MS;
  if (segment.keys.has(track.key)) {
    if (albumMatch || segment.albumId === undefined || track.albumId === undefined) return true;
    // At track start the album ID can settle without the recording changing.
    return segment.album !== undefined && segment.album === track.album && durationMatch &&
      playback?.is_playing === true && playbackProgress(segment, event, playback, tolerance) > 0;
  }

  // Fold superficial label variants only with independent album, duration and position evidence.
  return (
    segment.uri !== undefined && segment.uri === track.uri && albumMatch && durationMatch &&
    segment.name !== undefined && track.name !== undefined &&
    normalizeLabel(segment.name) === normalizeLabel(track.name) &&
    segment.artist !== undefined && track.artist !== undefined &&
    normalizeLabel(segment.artist) === normalizeLabel(track.artist) &&
    playback?.is_playing === true && playbackProgress(segment, event, playback, tolerance) > 0
  );
}

function normalizeLabel(label: string): string {
  return label.toLowerCase().replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
}

function playbackProgress(
  segment: WorkingSegment,
  event: TimelineEvent,
  playback: RawPlayback | undefined,
  toleranceCap: number,
): number {
  if (
    segment.lastPlaying !== true || playback?.position_ms === undefined ||
    segment.lastPositionMs === undefined || segment.lastPositionAtMs === undefined
  ) return 0;

  const elapsed = event.atMs - segment.lastPositionAtMs;
  const positionDelta = playback.position_ms - segment.lastPositionMs;
  const tolerance = Math.min(toleranceCap, Math.max(250, elapsed * 0.02));
  if (positionDelta <= 0 || elapsed <= 0 || Math.abs(positionDelta - elapsed) > tolerance) return 0;
  return Math.min(positionDelta, elapsed);
}

function isReplay(
  segment: WorkingSegment,
  event: TimelineEvent,
  playback: RawPlayback | undefined,
  completionRatio: number,
): boolean {
  const before = segment.lastPositionMs;
  const after = playback?.position_ms;
  const duration = segment.durationMs;
  if (
    segment.lastPlaying !== true || playback?.is_playing !== true ||
    before === undefined || after === undefined || segment.lastPositionAtMs === undefined ||
    duration === undefined || duration <= 0 ||
    before < duration * completionRatio || after > Math.min(2_000, duration * 0.1) ||
    before <= after || !segment.positionAdvanced
  ) return false;

  const elapsed = event.atMs - segment.lastPositionAtMs;
  const remaining = duration - before;
  // Require a near-start position and timing consistent with a wrap, not any backward seek.
  return elapsed > 0 && remaining >= 0 && Math.abs(elapsed - remaining - after) <= REPLAY_JITTER_MS;
}

function accumulate(
  segment: WorkingSegment,
  event: TimelineEvent,
  playback: RawPlayback | undefined,
  credit: number,
  identified: boolean,
): void {
  const position = playback?.position_ms;
  const playing = playback?.is_playing;

  // Only an explicit state event or corroborated position can move the anchor.
  // A metadata-only reset can arrive before the state that confirms a repeat.
  if (position !== undefined && (playing !== undefined || credit > 0)) {
    if (credit > 0) {
      segment.listenedMs += credit;
      if (identified) segment.corroboratedMs += credit;
      addCoveredRange(segment.coveredRanges, position - credit, position);
    }
    segment.positionAdvanced = credit > 0 ||
      (position === segment.lastPositionMs && segment.positionAdvanced);
    segment.lastPositionMs = position;
    segment.lastPositionAtMs = event.atMs;
    segment.endPositionMs = position;
    if (segment.startPositionMs === undefined) segment.startPositionMs = position;
  } else if (playing !== undefined && playing !== segment.lastPlaying) {
    clearPositionAnchor(segment);
  }

  if (playing !== undefined) segment.lastPlaying = playing;
  if (playing === true) segment.hasPlayed = true;
  segment.endMs = event.atMs;
}

function clearPositionAnchor(segment: WorkingSegment): void {
  delete segment.lastPositionMs;
  delete segment.lastPositionAtMs;
  segment.positionAdvanced = false;
}

/** Adds progress to the union of covered track positions, not another play of the same range. */
function addCoveredRange(ranges: PositionRange[], start: number, end: number): void {
  let first = ranges.length;
  while (first > 0 && ranges[first - 1].end >= start) first -= 1;
  let last = first;
  while (last < ranges.length && ranges[last].start <= end) {
    start = Math.min(start, ranges[last].start);
    end = Math.max(end, ranges[last].end);
    last += 1;
  }
  ranges.splice(first, last - first, { start, end });
}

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
  if (segment.identityConflict && segment.corroboratedMs < IDENTITY_CONFIRMATION_MS) {
    finished.identityAmbiguous = true;
  }
  return finished;
}

function classify(
  segment: WorkingSegment,
  config: Required<SessionizeOptions>,
): SegmentOutcome {
  const { durationMs, endPositionMs, listenedMs } = segment;
  if (durationMs !== undefined && endPositionMs !== undefined && durationMs > 0) {
    const threshold = durationMs * config.completionRatio;
    if (endPositionMs >= threshold && distinctCoverage(segment.coveredRanges, durationMs) >= threshold) {
      return 'completed';
    }
  }
  return listenedMs < config.skipThresholdMs ? 'skipped' : 'unknown';
}

function distinctCoverage(ranges: PositionRange[], duration: number): number {
  return ranges.reduce(
    (covered, { start, end }) => covered + Math.max(0, Math.min(end, duration) - Math.max(start, 0)),
    0,
  );
}

const BLANK = /^\s*$/;

/** Typed track metadata, falling back to preserved extras for older captures. */
export function resolveTrack(event: TimelineEvent): ResolvedTrack | null {
  const typed = event.track;
  const raw = event.raw ?? {};

  const uri = text(typed?.uri) ?? text(raw['id']);
  const name = text(typed?.name) ?? text(raw['track']);
  const artist = text(typed?.artist) ?? text(raw['artist']);
  if (!uri && !name) return null;

  const duration = number(typed?.duration_ms) ?? number(raw['length']) ?? number(raw['duration']);
  const album = text(typed?.album) ?? text(raw['album']);
  const albumId = text(raw['albumId']);

  const track: ResolvedTrack = { key: [uri ?? '', name ?? '', artist ?? ''].join('|') };
  if (uri) track.uri = uri;
  if (name) track.name = name;
  if (artist) track.artist = artist;
  if (album) track.album = album;
  if (albumId) track.albumId = albumId;
  if (duration !== undefined && duration > 0) track.durationMs = duration;
  return track;
}

/** Typed `playback`, or the raw extras for pre-v0.2.1 captures. */
export function resolvePlayback(event: TimelineEvent): RawPlayback | undefined {
  const typed = event.playback;
  const raw = event.raw ?? {};

  const isPlaying = typed?.is_playing ?? boolean(raw['playing']) ?? boolean(raw['playstate']);
  const position = number(typed?.position_ms) ?? number(raw['playbackPosition']);
  const playback: RawPlayback = {};
  if (isPlaying !== undefined) playback.is_playing = isPlaying;
  if (position !== undefined && position >= 0) playback.position_ms = position;
  return playback.is_playing === undefined && playback.position_ms === undefined ? undefined : playback;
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
