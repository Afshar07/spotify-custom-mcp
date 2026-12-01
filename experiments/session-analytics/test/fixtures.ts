import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RawEnd, RawEvent, RawHeader, RawRecord } from '../src/model.ts';

/** A fixed, plausible epoch so fixtures read deterministically. */
export const T0 = 1_792_000_000_000;

export function header(startedAtMs: number, sessionId = 'S'): RawHeader {
  return {
    kind: 'session_header',
    schema: 'spotify.playback-event',
    schema_version: 1,
    session_id: sessionId,
    started_at_ms: startedAtMs,
    zone_id: 'UTC',
    app: { version_name: '0.2.3', version_code: 6 },
    device: { manufacturer: 'Test', model: 'Fixture', android_release: '16', sdk_int: 36 },
    assumptions: { track_duration_unit: 'ms', playback_position_unit: 'ms' },
  };
}

export interface EvOptions {
  type?: string;
  uri?: string;
  name?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  playing?: boolean;
  positionMs?: number;
  /** Delivery delay; ignored by the analyzer, present to prove that. */
  receivedOffsetMs?: number;
  raw?: Record<string, string>;
}

export function ev(seq: number, postedAtMs: number, options: EvOptions = {}): RawEvent {
  const event: RawEvent = {
    kind: 'playback_event',
    session_id: 'S',
    seq,
    type: options.type ?? 'playback_state_changed',
    received_at_ms: postedAtMs + (options.receivedOffsetMs ?? 100),
    posted_at_ms: postedAtMs,
  };

  if (
    options.uri !== undefined ||
    options.name !== undefined ||
    options.artist !== undefined ||
    options.album !== undefined ||
    options.durationMs !== undefined
  ) {
    const track: NonNullable<RawEvent['track']> = {};
    if (options.uri !== undefined) track.uri = options.uri;
    if (options.name !== undefined) track.name = options.name;
    if (options.artist !== undefined) track.artist = options.artist;
    if (options.album !== undefined) track.album = options.album;
    if (options.durationMs !== undefined) track.duration_ms = options.durationMs;
    event.track = track;
  }

  if (options.playing !== undefined || options.positionMs !== undefined) {
    const playback: NonNullable<RawEvent['playback']> = {};
    if (options.playing !== undefined) playback.is_playing = options.playing;
    if (options.positionMs !== undefined) playback.position_ms = options.positionMs;
    event.playback = playback;
  }

  if (options.raw !== undefined) event.raw = options.raw;
  return event;
}

export function end(endedAtMs: number, eventCount: number, sessionId = 'S'): RawEnd {
  return {
    kind: 'session_end',
    session_id: sessionId,
    ended_at_ms: endedAtMs,
    event_count: eventCount,
    reason: 'activity_destroyed',
  };
}

export function lines(records: RawRecord[]): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'session-analytics-'));
}

export function writeCapture(
  directory: string,
  file: string,
  startedAtMs: number,
  events: RawEvent[],
  options: { sessionId?: string; end?: RawEnd } = {},
): string {
  const sessionId = options.sessionId ?? 'S';
  const records: RawRecord[] = [header(startedAtMs, sessionId), ...events];
  if (options.end) records.push(options.end);
  const path = join(directory, file);
  writeFileSync(path, lines(records), 'utf8');
  return path;
}

/** A capture whose events are already constructed, for pure sessionize tests. */
export function captureOf(startedAtMs: number, events: RawEvent[], file = 'fixture.ndjson') {
  return { file, header: header(startedAtMs), events, end: undefined };
}
