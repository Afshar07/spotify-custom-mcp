import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type {
  Capture,
  LoadResult,
  RawEnd,
  RawEvent,
  RawHeader,
  TimelineEvent,
} from './model.ts';

/**
 * Sticky broadcasts are replayed when the observer registers its receiver, and
 * they can be minutes old (25.6 minutes in one measured case). Anything posted
 * before this margin ahead of the session start is a replay, not new listening.
 */
export const STICKY_TOLERANCE_MS = 5_000;

/** JSON rows and optional snapshots must be objects, not null or arrays. */
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 &&
    (value as number) <= 8_640_000_000_000_000;
}

/** ISO labels are optional in older/minimal captures, but must agree if present. */
function matchesTimestamp(label: unknown, atMs: unknown): boolean {
  return label === undefined || (
    typeof label === 'string' &&
    /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(label) &&
    Date.parse(label) === atMs
  );
}

/** Checks only consumed snapshot fields; additive fields remain uninterpreted. */
function snapshotProblem(record: Record<string, unknown>): string | undefined {
  if (record.track !== undefined) {
    if (!isObject(record.track)) return 'track';
    for (const key of ['uri', 'name', 'artist', 'album']) {
      if (record.track[key] !== undefined && typeof record.track[key] !== 'string') {
        return `track.${key}`;
      }
    }
    if (record.track.duration_ms !== undefined && !Number.isSafeInteger(record.track.duration_ms)) {
      return 'track.duration_ms';
    }
  }
  if (record.playback !== undefined) {
    if (!isObject(record.playback)) return 'playback';
    if (record.playback.is_playing !== undefined && typeof record.playback.is_playing !== 'boolean') {
      return 'playback.is_playing';
    }
    if (record.playback.position_ms !== undefined && !Number.isSafeInteger(record.playback.position_ms)) {
      return 'playback.position_ms';
    }
  }
  if (record.raw !== undefined && (
    !isObject(record.raw) || Object.values(record.raw).some((value) => typeof value !== 'string')
  )) return 'raw';
  return undefined;
}

/** Reads every `.ndjson` capture in a directory, sorted by file name. */
export function readCaptures(directory: string): LoadResult {
  const problems: string[] = [];
  const captures: Capture[] = [];

  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.ndjson'))
    .sort();

  for (const file of files) {
    const result = readCapture(join(directory, file), file);
    if (typeof result === 'string') {
      problems.push(result);
    } else {
      captures.push(result);
    }
  }

  return { captures, problems };
}

/** Parses one file. Returns a problem string instead of throwing. */
export function readCapture(path: string, file = path): Capture | string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return `${file}: unreadable (${(error as Error).message})`;
  }

  const records: { record: unknown; line: number }[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '') continue;
    try {
      records.push({ record: JSON.parse(line) as unknown, line: index + 1 });
    } catch (error) {
      return `${file}: line ${index + 1} is not valid JSON (${(error as Error).message})`;
    }
  }

  let header: RawHeader | undefined;
  const events: RawEvent[] = [];
  let end: RawEnd | undefined;
  let latestReceivedAt = 0;
  for (const { record, line } of records) {
    const problem = (message: string): string => `${file}: line ${line} ${message}`;
    if (!isObject(record)) return problem('must be a JSON object');
    if (!isNonemptyString(record.kind)) return problem('invalid kind');
    if (!header && record.kind !== 'session_header') {
      return problem('no session_header at start');
    }
    if (!['session_header', 'playback_event', 'session_end'].includes(record.kind)) continue;
    if (record.kind === 'session_header' && header) return problem('duplicate session_header');
    if (end) return problem('record after session_end');

    /** Header schema is required; older event/footer variants may omit it. */
    if ((record.kind === 'session_header' || record.schema !== undefined) &&
        record.schema !== 'spotify.playback-event') return problem('invalid schema');
    if ((record.kind === 'session_header' || record.schema_version !== undefined) &&
        record.schema_version !== 1) return problem('invalid schema_version');
    if (!isNonemptyString(record.session_id) ||
        (header && record.session_id !== header.session_id)) return problem('invalid session_id');

    if (record.kind === 'session_header') {
      if (!isTimestamp(record.started_at_ms)) return problem('invalid started_at_ms');
      if (!matchesTimestamp(record.started_at, record.started_at_ms)) return problem('invalid started_at');
      header = record as unknown as RawHeader;
      latestReceivedAt = header.started_at_ms;
    } else if (record.kind === 'playback_event') {
      if (record.seq !== events.length + 1) return problem(`invalid seq (expected ${events.length + 1})`);
      if (!isNonemptyString(record.type)) return problem('invalid type');
      if (!isTimestamp(record.received_at_ms) || record.received_at_ms < header!.started_at_ms) {
        return problem('invalid received_at_ms');
      }
      if (!matchesTimestamp(record.received_at, record.received_at_ms)) return problem('invalid received_at');
      if (record.posted_at_ms !== undefined && !isTimestamp(record.posted_at_ms)) {
        return problem('invalid posted_at_ms');
      }
      if (record.delivery_latency_ms !== undefined && !Number.isSafeInteger(record.delivery_latency_ms)) {
        return problem('invalid delivery_latency_ms');
      }
      const field = snapshotProblem(record);
      if (field) return problem(`invalid ${field}`);
      latestReceivedAt = Math.max(latestReceivedAt, record.received_at_ms);
      events.push(record as unknown as RawEvent);
    } else {
      if (!isTimestamp(record.ended_at_ms) || record.ended_at_ms < latestReceivedAt) {
        return problem('invalid ended_at_ms');
      }
      if (!matchesTimestamp(record.ended_at, record.ended_at_ms)) return problem('invalid ended_at');
      if (record.event_count !== events.length) {
        return problem(`invalid event_count (expected ${events.length})`);
      }
      if (!isNonemptyString(record.reason)) return problem('invalid reason');
      end = record as unknown as RawEnd;
    }
  }
  if (!header) return `${file}: line 1 no session_header`;

  return { file, header, events, end };
}

/** Counts of records removed while building the timeline. */
export interface TimelineStats {
  droppedSticky: number;
  droppedDuplicates: number;
}

export interface TimelineOptions {
  stickyToleranceMs?: number;
  stats?: TimelineStats;
}

/**
 * Merges captures into one timeline ordered by `posted_at_ms`, dropping sticky
 * replays and duplicate records.
 *
 * Duplicates happen when two observer instances recorded the same broadcast, or
 * when the same file was captured twice. The dedupe key is the record's content
 * plus its posted time, including identity fields needed to detect conflicts.
 */
export function toTimeline(captures: Capture[], options: TimelineOptions = {}): TimelineEvent[] {
  const toleranceMs = options.stickyToleranceMs ?? STICKY_TOLERANCE_MS;
  const stats = options.stats;
  const events: TimelineEvent[] = [];
  const seen = new Set<string>();

  for (const capture of captures) {
    const oldestLegitimate = capture.header.started_at_ms - toleranceMs;

    for (const event of capture.events) {
      const usedReceivedAt = event.posted_at_ms === undefined;
      const atMs = event.posted_at_ms ?? event.received_at_ms;

      if (atMs < oldestLegitimate) {
        if (stats) stats.droppedSticky += 1;
        continue;
      }

      const key = JSON.stringify([
        atMs,
        event.type,
        event.track?.uri ?? event.raw?.['id'],
        event.track?.name ?? event.raw?.['track'],
        event.track?.artist ?? event.raw?.['artist'],
        event.track?.album ?? event.raw?.['album'],
        event.raw?.['albumId'],
        event.track?.duration_ms ?? Number(event.raw?.['length'] ?? event.raw?.['duration']),
        String(event.playback?.is_playing ?? event.raw?.['playing'] ?? event.raw?.['playstate'] ?? ''),
        event.playback?.position_ms ?? Number(event.raw?.['playbackPosition']),
      ]);
      if (seen.has(key)) {
        if (stats) stats.droppedDuplicates += 1;
        continue;
      }
      seen.add(key);

      const placed: TimelineEvent = {
        file: capture.file,
        sessionId: capture.header.session_id,
        seq: event.seq,
        type: event.type,
        atMs,
        usedReceivedAt,
        raw: event.raw ?? {},
      };
      if (event.track) placed.track = event.track;
      if (event.playback) placed.playback = event.playback;
      events.push(placed);
    }
  }

  events.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
  return events;
}
