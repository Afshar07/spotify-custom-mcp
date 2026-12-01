import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type {
  Capture,
  LoadResult,
  RawEnd,
  RawEvent,
  RawHeader,
  RawRecord,
  TimelineEvent,
} from './model.ts';

/**
 * Sticky broadcasts are replayed when the observer registers its receiver, and
 * they can be minutes old (25.6 minutes in one measured case). Anything posted
 * before this margin ahead of the session start is a replay, not new listening.
 */
export const STICKY_TOLERANCE_MS = 5_000;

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

  const records: RawRecord[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '') continue;
    try {
      records.push(JSON.parse(line) as RawRecord);
    } catch (error) {
      return `${file}: line ${index + 1} is not valid JSON (${(error as Error).message})`;
    }
  }

  const header = records.find((record) => record.kind === 'session_header') as
    | RawHeader
    | undefined;
  if (!header) return `${file}: no session_header`;

  const events = records.filter((record): record is RawEvent => record.kind === 'playback_event');
  const end = records.find((record): record is RawEnd => record.kind === 'session_end');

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
 * plus its posted time, so two genuinely different broadcasts cannot collapse.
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

      const key = [
        atMs,
        event.type,
        event.track?.uri ?? '',
        event.track?.name ?? '',
        event.playback?.is_playing ?? '',
        event.playback?.position_ms ?? '',
      ].join('|');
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
