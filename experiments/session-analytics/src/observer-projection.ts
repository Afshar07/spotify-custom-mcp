import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { reconstruct } from './reconstruct.ts';
import { resolvePlayback, resolveTrack } from './sessionize.ts';
import type { Capture, RawEnd, RawPlayback, RawTrack, TimelineEvent } from './model.ts';

/**
 * Projects verified Observer NDJSON captures onto the private
 * `listening_analytics` ingestion payloads:
 *
 * - `captures[i]` is the `jsonb` argument for `ingest_capture(c)`: one
 *   `source_files` provenance row plus one `observer_sessions` and its
 *   `observer_events`, keyed exactly as the columns those functions populate.
 * - `runs[i]` is the `jsonb` argument for `publish_observer_run(doc)` at each of
 *   the 5 / 15 / 30 minute inactivity windows, mapped from the existing
 *   deterministic `reconstruct` result.
 *
 * The projection is offline and writes nothing. It validates each file against
 * the strict v1 contract (`schema_version` 1), the `<owner>/<session_id>-<sha256>.ndjson`
 * object name (a single UUID owner folder, a `yyyyMMddTHHmmssZ-<hex>` session
 * stem, and a SHA-256 matching the bytes), and header/end/event consistency,
 * failing closed on any conflict. Exact source hashes are deduplicated so
 * reordered or repeated inputs produce byte-identical output. Errors never
 * include the object path or owner identifier, and no raw event fields are
 * emitted.
 */

const SCHEMA = 'spotify.playback-event';
const VERSION = 1;
const SCOPE = 'observer_snapshot' as const;
const INACTIVITY = [5, 15, 30] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^(\d{8}T\d{6}Z-[0-9a-f]{4})-([0-9a-f]{64})\.ndjson$/;

export type ObserverCaptureProjection = {
  path: string;
  sha: string;
  session: Record<string, unknown>;
  events: Record<string, unknown>[];
};

export type ObserverRunProjection = {
  runId: string;
  version: string;
  hashes: string[];
  scope: 'observer_snapshot';
  minutes: 5 | 15 | 30;
  sessions: Record<string, unknown>[];
  members: Record<string, unknown>[];
  plays: Record<string, unknown>[];
  links: Record<string, unknown>[];
  supported: Record<string, unknown>[];
  uncertain: Record<string, unknown>[];
};

export type ObserverProjection = {
  captures: ObserverCaptureProjection[];
  runs: ObserverRunProjection[];
};

/** Validated header, keeping the ISO source strings the SQL payload needs. */
interface Header {
  session_id: string;
  schema_version: number;
  started_at: string;
  started_at_ms: number;
  zone_id?: string;
  app?: { version_name?: string; version_code?: number };
  device?: { manufacturer?: string; model?: string; android_release?: string; sdk_int?: number };
  spotify?: { version_name?: string; version_code?: number };
  assumptions?: { track_duration_unit?: string; playback_position_unit?: string };
}

/** Validated playback event, keeping `received_at` and the raw string extras. */
interface Event {
  seq: number;
  type: string;
  received_at: string;
  received_at_ms: number;
  posted_at_ms?: number;
  delivery_latency_ms?: number;
  track?: RawTrack;
  playback?: RawPlayback;
  raw?: Record<string, string>;
}

interface End {
  ended_at: string;
  ended_at_ms: number;
  event_count: number;
  reason: string;
}

interface ParsedCapture {
  path: string;
  sha: string;
  owner: string;
  header: Header;
  events: { record: Event; sourceLine: number }[];
  end?: End;
}

const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

const isoFromMs = (ms: number): string => new Date(ms).toISOString();

/** UTC offset in minutes from an ISO-8601-with-offset string; `Z` is zero. */
function offsetMinutes(iso: string): number | undefined {
  if (/Z$/i.test(iso)) return 0;
  const match = /([+-])(\d{2}):?(\d{2})$/.exec(iso);
  if (!match) return undefined;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

/** Fails closed with a fixed reason; never echoes the path or owner. */
function fail(reason: string): never {
  throw new Error(`observer projection rejected: ${reason}`);
}

function asObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail('malformed record');
  return v as Record<string, unknown>;
}

function reqString(v: Record<string, unknown>, key: string): string {
  const x = v[key];
  if (typeof x !== 'string' || x.length === 0) {
    console.warn('observer_projection_diagnostic', JSON.stringify({ stage: 'validate_field', field: key, receivedType: x === null ? 'null' : typeof x }));
    fail('invalid record field');
  }
  return x;
}

function reqPositiveInt(v: Record<string, unknown>, key: string): number {
  const x = v[key];
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x <= 0) {
    console.warn('observer_projection_diagnostic', JSON.stringify({ stage: 'validate_field', field: key, receivedType: x === null ? 'null' : typeof x }));
    fail('invalid record field');
  }
  return x;
}

function optString(v: Record<string, unknown>, key: string): string | undefined {
  const x = v[key];
  if (x === undefined) return undefined;
  if (typeof x !== 'string' || x.length === 0) {
    console.warn('observer_projection_diagnostic', JSON.stringify({ stage: 'validate_field', field: key, receivedType: x === null ? 'null' : typeof x }));
    fail('invalid record field');
  }
  return x;
}

function optInt(v: Record<string, unknown>, key: string, min: number): number | undefined {
  const x = v[key];
  if (x === undefined) return undefined;
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < min) {
    console.warn('observer_projection_diagnostic', JSON.stringify({ stage: 'validate_field', field: key, receivedType: x === null ? 'null' : typeof x }));
    fail('invalid record field');
  }
  return x;
}

function optBoolean(v: Record<string, unknown>, key: string): boolean | undefined {
  const x = v[key];
  if (x === undefined) return undefined;
  if (typeof x !== 'boolean') {
    console.warn('observer_projection_diagnostic', JSON.stringify({ stage: 'validate_field', field: key, receivedType: x === null ? 'null' : typeof x }));
    fail('invalid record field');
  }
  return x;
}

/** The offset ISO string must denote the exact instant its `_ms` records. */
function requireEpochMatch(iso: string, ms: number): void {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed) || parsed !== ms) fail('timestamp mismatch');
}

/** Rejects any record not on the strict `spotify.playback-event` v1 contract. */
function requireSchema(v: Record<string, unknown>): void {
  if (v.schema !== SCHEMA) fail('unknown schema');
  if (v.schema_version !== VERSION) fail('unsupported schema version');
}

/** Splits `<owner>/<session_id>-<sha256>.ndjson` into its parts. */
function parseFilename(path: string): { owner: string; sessionId: string; sha: string } {
  const parts = path.split('/');
  if (parts.length !== 2 || !UUID.test(parts[0])) fail('invalid object name');
  const match = NAME.exec(parts[1]);
  if (!match) fail('invalid object name');
  return { owner: parts[0].toLowerCase(), sessionId: match[1], sha: match[2] };
}

function parseTrack(v: unknown): RawTrack | undefined {
  if (v === undefined) return undefined;
  const o = asObject(v);
  const track: RawTrack = {};
  const uri = optString(o, 'uri');
  const name = optString(o, 'name');
  const artist = optString(o, 'artist');
  // Spotify may provide an empty optional album name; represent it as absent.
  const album = o.album === '' ? undefined : optString(o, 'album');
  const duration = optInt(o, 'duration_ms', 1);
  if (uri !== undefined) track.uri = uri;
  if (name !== undefined) track.name = name;
  if (artist !== undefined) track.artist = artist;
  if (album !== undefined) track.album = album;
  if (duration !== undefined) track.duration_ms = duration;
  return track;
}

function parsePlayback(v: unknown): RawPlayback | undefined {
  if (v === undefined) return undefined;
  const o = asObject(v);
  const playback: RawPlayback = {};
  const playing = optBoolean(o, 'is_playing');
  const position = optInt(o, 'position_ms', 0);
  if (playing !== undefined) playback.is_playing = playing;
  if (position !== undefined) playback.position_ms = position;
  return playback;
}

function parseRaw(v: unknown): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  const o = asObject(v);
  const raw: Record<string, string> = {};
  for (const [key, value] of Object.entries(o)) {
    if (typeof value !== 'string') fail('invalid record field');
    raw[key] = value;
  }
  return raw;
}

function parseHeader(v: Record<string, unknown>): Header {
  requireSchema(v);
  const startedAt = reqString(v, 'started_at');
  const startedAtMs = reqPositiveInt(v, 'started_at_ms');
  requireEpochMatch(startedAt, startedAtMs);
  const header: Header = {
    session_id: reqString(v, 'session_id'),
    schema_version: VERSION,
    started_at: startedAt,
    started_at_ms: startedAtMs,
  };
  const zoneId = optString(v, 'zone_id');
  if (zoneId !== undefined) header.zone_id = zoneId;
  if (v.app !== undefined) {
    const app = asObject(v.app);
    const versionName = optString(app, 'version_name');
    const versionCode = optInt(app, 'version_code', 0);
    header.app = {
      ...(versionName !== undefined ? { version_name: versionName } : {}),
      ...(versionCode !== undefined ? { version_code: versionCode } : {}),
    };
  }
  if (v.device !== undefined) {
    const device = asObject(v.device);
    const manufacturer = optString(device, 'manufacturer');
    const model = optString(device, 'model');
    const androidRelease = optString(device, 'android_release');
    const sdkInt = optInt(device, 'sdk_int', 0);
    header.device = {
      ...(manufacturer !== undefined ? { manufacturer } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(androidRelease !== undefined ? { android_release: androidRelease } : {}),
      ...(sdkInt !== undefined ? { sdk_int: sdkInt } : {}),
    };
  }
  if (v.spotify !== undefined) {
    const spotify = asObject(v.spotify);
    const versionName = optString(spotify, 'version_name');
    const versionCode = optInt(spotify, 'version_code', 0);
    header.spotify = {
      ...(versionName !== undefined ? { version_name: versionName } : {}),
      ...(versionCode !== undefined ? { version_code: versionCode } : {}),
    };
  }
  if (v.assumptions !== undefined) {
    const assumptions = asObject(v.assumptions);
    const durationUnit = optString(assumptions, 'track_duration_unit');
    const positionUnit = optString(assumptions, 'playback_position_unit');
    header.assumptions = {
      ...(durationUnit !== undefined ? { track_duration_unit: durationUnit } : {}),
      ...(positionUnit !== undefined ? { playback_position_unit: positionUnit } : {}),
    };
  }
  return header;
}

function parseEvent(v: Record<string, unknown>, sessionId: string): Event {
  requireSchema(v);
  if (v.session_id !== sessionId) fail('session identity mismatch');
  const receivedAt = reqString(v, 'received_at');
  const receivedAtMs = reqPositiveInt(v, 'received_at_ms');
  requireEpochMatch(receivedAt, receivedAtMs);
  const event: Event = {
    seq: reqPositiveInt(v, 'seq'),
    type: reqString(v, 'type'),
    received_at: receivedAt,
    received_at_ms: receivedAtMs,
  };
  const posted = optInt(v, 'posted_at_ms', 1);
  if (posted !== undefined) event.posted_at_ms = posted;
  const latency = optInt(v, 'delivery_latency_ms', Number.MIN_SAFE_INTEGER);
  if (latency !== undefined) event.delivery_latency_ms = latency;
  const track = parseTrack(v.track);
  if (track !== undefined) event.track = track;
  const playback = parsePlayback(v.playback);
  if (playback !== undefined) event.playback = playback;
  const raw = parseRaw(v.raw);
  if (raw !== undefined) event.raw = raw;
  return event;
}

function parseEnd(v: Record<string, unknown>, sessionId: string): End {
  requireSchema(v);
  if (v.session_id !== sessionId) fail('session identity mismatch');
  const endedAt = reqString(v, 'ended_at');
  const endedAtMs = reqPositiveInt(v, 'ended_at_ms');
  requireEpochMatch(endedAt, endedAtMs);
  const count = v.event_count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) fail('invalid record field');
  return {
    ended_at: endedAt,
    ended_at_ms: endedAtMs,
    event_count: count,
    reason: reqString(v, 'reason'),
  };
}

/** Validates and parses one NDJSON object into a verified capture. */
function parseCapture(path: string, bytes: Uint8Array): ParsedCapture {
  const sha = sha256(bytes);
  const { owner, sessionId, sha: fileSha } = parseFilename(path);
  if (fileSha !== sha) fail('object name sha256 mismatch');

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('invalid utf-8');
  }

  const rawLines = text.split('\n');
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
  if (rawLines.length === 0) fail('empty capture');

  const objects: { line: number; value: Record<string, unknown> }[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i].trim();
    if (line === '') fail('malformed record');
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      fail('malformed record');
    }
    objects.push({ line: i + 1, value: asObject(parsed) });
  }

  if (objects[0].value.kind !== 'session_header') fail('missing session_header');
  const header = parseHeader(objects[0].value);
  if (header.session_id !== sessionId) fail('session identity mismatch');

  const events: { record: Event; sourceLine: number }[] = [];
  let end: End | undefined;
  for (let i = 1; i < objects.length; i += 1) {
    const { line, value } = objects[i];
    if (value.kind === 'playback_event') {
      events.push({ record: parseEvent(value, sessionId), sourceLine: line });
    } else if (value.kind === 'session_end') {
      if (end !== undefined) fail('duplicate session_end');
      if (i !== objects.length - 1) fail('session_end not last');
      end = parseEnd(value, sessionId);
    } else {
      fail('unknown record kind');
    }
  }

  for (let i = 0; i < events.length; i += 1) {
    if (events[i].record.seq !== i + 1) fail('event sequence not contiguous');
  }
  if (end && end.event_count !== events.length) fail('session_end count mismatch');

  return { path, sha, owner, header, events, ...(end ? { end } : {}) };
}

function toSession(p: ParsedCapture): Record<string, unknown> {
  const h = p.header;
  const offset = offsetMinutes(h.started_at);
  return {
    session_id: h.session_id,
    contract_version: h.schema_version,
    started_at: h.started_at,
    started_at_source: h.started_at,
    ...(h.zone_id !== undefined ? { zone_id: h.zone_id } : {}),
    ...(offset !== undefined ? { start_offset_minutes: offset } : {}),
    ...(p.end
      ? {
          ended_at: p.end.ended_at,
          ended_at_source: p.end.ended_at,
          end_reason: p.end.reason,
          declared_event_count: p.end.event_count,
        }
      : {}),
    ...(h.app?.version_name !== undefined ? { observer_version: h.app.version_name } : {}),
    ...(h.app?.version_code !== undefined ? { observer_build: h.app.version_code } : {}),
    ...(h.spotify?.version_name !== undefined ? { spotify_version: h.spotify.version_name } : {}),
    ...(h.spotify?.version_code !== undefined ? { spotify_build: h.spotify.version_code } : {}),
    ...(h.device?.manufacturer !== undefined ? { device_manufacturer: h.device.manufacturer } : {}),
    ...(h.device?.model !== undefined ? { device_model: h.device.model } : {}),
    ...(h.device?.android_release !== undefined ? { android_release: h.device.android_release } : {}),
    ...(h.device?.sdk_int !== undefined ? { android_sdk: h.device.sdk_int } : {}),
    ...(h.assumptions?.track_duration_unit !== undefined ? { duration_unit: h.assumptions.track_duration_unit } : {}),
    ...(h.assumptions?.playback_position_unit !== undefined
      ? { position_unit: h.assumptions.playback_position_unit }
      : {}),
  };
}

/**
 * Maps one event onto `observer_events`, resolving typed fields with the raw
 * extras fallback exactly as reconstruction does, so captures that carry track
 * identity only in `raw` still project. Numeric values are guarded to safe
 * integers and never emitted as NaN, Infinity, or out-of-range values.
 */
function toEvent(e: Event, sourceLine: number, sessionId: string): Record<string, unknown> {
  const timeline: TimelineEvent = {
    file: sessionId,
    sessionId,
    seq: e.seq,
    type: e.type,
    atMs: e.posted_at_ms ?? e.received_at_ms,
    usedReceivedAt: e.posted_at_ms === undefined,
    ...(e.track ? { track: e.track } : {}),
    ...(e.playback ? { playback: e.playback } : {}),
    raw: e.raw ?? {},
  };
  const track = resolveTrack(timeline);
  const playback = resolvePlayback(timeline);

  const out: Record<string, unknown> = {
    seq: e.seq,
    source_line: sourceLine,
    event_type: e.type,
    received_at: e.received_at,
    received_at_source: e.received_at,
  };
  if (e.posted_at_ms !== undefined) {
    out.posted_at = isoFromMs(e.posted_at_ms);
    out.posted_at_source_ms = e.posted_at_ms;
  }
  if (e.delivery_latency_ms !== undefined) out.delivery_latency_ms = e.delivery_latency_ms;
  if (track) {
    if (track.uri) out.spotify_uri = track.uri;
    if (track.name) out.item_name = track.name;
    if (track.artist) out.creator_name = track.artist;
    if (track.album) out.collection_name = track.album;
    if (track.durationMs !== undefined && Number.isSafeInteger(track.durationMs) && track.durationMs > 0) {
      out.item_duration_ms = track.durationMs;
    }
  }
  const albumUri = e.raw?.albumId;
  if (albumUri) out.album_uri = albumUri;
  if (playback) {
    if (playback.is_playing !== undefined) out.is_playing = playback.is_playing;
    if (
      playback.position_ms !== undefined &&
      Number.isSafeInteger(playback.position_ms) &&
      playback.position_ms >= 0
    ) {
      out.position_ms = playback.position_ms;
    }
  }
  return out;
}

function toCapture(p: ParsedCapture): ObserverCaptureProjection {
  return {
    path: p.path,
    sha: p.sha,
    session: toSession(p),
    events: p.events.map(({ record, sourceLine }) => toEvent(record, sourceLine, p.header.session_id)),
  };
}

/** Rebuilds the analyzer-facing capture, dropping fields the model does not read. */
function toModelCapture(p: ParsedCapture): Capture {
  const header = {
    kind: 'session_header' as const,
    session_id: p.header.session_id,
    schema: SCHEMA,
    schema_version: p.header.schema_version,
    started_at_ms: p.header.started_at_ms,
    ...(p.header.zone_id !== undefined ? { zone_id: p.header.zone_id } : {}),
    ...(p.header.app ? { app: p.header.app } : {}),
    ...(p.header.device ? { device: p.header.device } : {}),
    ...(p.header.assumptions ? { assumptions: p.header.assumptions } : {}),
  };
  const events = p.events.map(({ record }) => ({
    kind: 'playback_event' as const,
    session_id: p.header.session_id,
    seq: record.seq,
    type: record.type,
    received_at_ms: record.received_at_ms,
    ...(record.posted_at_ms !== undefined ? { posted_at_ms: record.posted_at_ms } : {}),
    ...(record.delivery_latency_ms !== undefined ? { delivery_latency_ms: record.delivery_latency_ms } : {}),
    ...(record.track ? { track: record.track } : {}),
    ...(record.playback ? { playback: record.playback } : {}),
    ...(record.raw ? { raw: record.raw } : {}),
  }));
  const end: RawEnd | undefined = p.end
    ? {
        kind: 'session_end',
        session_id: p.header.session_id,
        ended_at_ms: p.end.ended_at_ms,
        event_count: p.end.event_count,
        reason: p.end.reason,
      }
    : undefined;
  return { file: p.path, header, events, ...(end ? { end } : {}) };
}

function toRun(
  result: ReturnType<typeof reconstruct>,
  hashes: string[],
  minutes: 5 | 15 | 30,
): ObserverRunProjection {
  let ordinal = 0;
  const sessions: Record<string, unknown>[] = [];
  const members: Record<string, unknown>[] = [];
  const plays: Record<string, unknown>[] = [];
  const links: Record<string, unknown>[] = [];
  const supported: Record<string, unknown>[] = [];

  for (const s of result.sessions) {
    sessions.push({
      listening_session_id: s.id,
      started_at: isoFromMs(s.startedAtMs),
      last_active_at: isoFromMs(s.lastActiveAtMs),
      ...(s.startTimezone ? { timezone_id: s.startTimezone } : {}),
    });
    for (const captureId of s.captureIds) {
      members.push({ listening_session_id: s.id, capture_id: captureId });
    }
    for (const p of s.plays) {
      ordinal += 1;
      plays.push({
        source_record_number: ordinal,
        started_at: isoFromMs(p.startMs),
        ended_at: isoFromMs(p.endMs),
        listened_ms: p.estimatedListenedMs,
        content_type: p.contentType,
        ...(p.spotifyUri !== undefined ? { spotify_uri: p.spotifyUri } : {}),
        listening_session_id: s.id,
        stable_play_id: p.id,
        net_position_change_ms: p.netPositionChangeMs,
        ...(p.resumedFromPlayId !== undefined ? { resumed_from_stable_play_id: p.resumedFromPlayId } : {}),
        ...(p.uncertainPreviousPlayId !== undefined
          ? { uncertain_previous_stable_play_id: p.uncertainPreviousPlayId }
          : {}),
      });
      for (const ref of p.observations) {
        links.push({ stable_play_id: p.id, capture_id: ref.captureId, seq: ref.seq });
      }
      for (const span of p.spans) {
        supported.push({
          stable_play_id: p.id,
          capture_id: span.from.captureId,
          from_seq: span.from.seq,
          to_seq: span.to.seq,
          estimated_ms: span.estimatedMs,
        });
      }
    }
  }

  const uncertain = result.uncertainIntervals.map((u) => ({
    from_capture_id: u.from.captureId,
    from_seq: u.from.seq,
    to_capture_id: u.to.captureId,
    to_seq: u.to.seq,
    wall_ms: u.wallMs,
    reason: u.reason,
  }));

  return {
    runId: result.runId,
    version: result.version,
    hashes,
    scope: SCOPE,
    minutes,
    sessions,
    members,
    plays,
    links,
    supported,
    uncertain,
  };
}

/**
 * Projects verified Observer captures onto the `ingest_capture` and
 * `publish_observer_run` payloads for every inactivity window.
 *
 * Each input file must be a full object path `<owner>/<session_id>-<sha256>.ndjson`
 * from a single owner, whose `<session_id>` matches the header and whose
 * `<sha256>` matches the SHA-256 of `bytes`. Exact hash duplicates are
 * collapsed; two distinct hashes claiming the same `session_id` are rejected as
 * conflicting variants. A non-empty input is required.
 */
/** Only fixed validation reasons are safe to log; never log raw records or exception stacks. */
export function safeObserverProjectionReason(error: unknown): string {
  const known = [
    "observer projection rejected: malformed record",
    "observer projection rejected: invalid record field",
    "observer projection rejected: timestamp mismatch",
    "observer projection rejected: unknown schema",
    "observer projection rejected: unsupported schema version",
    "observer projection rejected: invalid object name",
    "observer projection rejected: session identity mismatch",
    "observer projection rejected: object name sha256 mismatch",
    "observer projection rejected: invalid utf-8",
    "observer projection rejected: empty capture",
    "observer projection rejected: missing session_header",
    "observer projection rejected: duplicate session_end",
    "observer projection rejected: session_end not last",
    "observer projection rejected: unknown record kind",
    "observer projection rejected: event sequence not contiguous",
    "observer projection rejected: session_end count mismatch",
    "observer projection rejected: empty input",
    "observer projection rejected: multiple owners",
    "observer projection rejected: conflicting capture variants",
    "Invalid Observer receipt timestamp",
    "Choose a 5, 15, or 30 minute inactivity window",
    "Invalid source SHA-256",
    "Cannot start a play without a session"
  ];
  const message = error instanceof Error ? error.message : '';
  return known.includes(message) ? message : 'unclassified projection exception';
}

export function projectObserver(
  files: readonly { path: string; bytes: Uint8Array }[],
): ObserverProjection {
  if (files.length === 0) fail('empty input');

  const bySha = new Map<string, ParsedCapture>();
  const shaBySession = new Map<string, string>();
  let owner: string | undefined;

  for (const file of files) {
    let parsed: ParsedCapture;
    try {
      parsed = parseCapture(file.path, file.bytes);
    } catch (error) {
      const digest = /([a-f0-9]{64})\.ndjson$/.exec(file.path)?.[1]?.slice(0, 12) ?? 'unknown';
      console.warn('observer_projection_diagnostic', JSON.stringify({
        stage: 'parse_capture', captureDigestPrefix: digest, reason: safeObserverProjectionReason(error),
      }));
      throw error;
    }
    if (owner === undefined) owner = parsed.owner;
    else if (owner !== parsed.owner) fail('multiple owners');
    if (bySha.has(parsed.sha)) continue;
    const existing = shaBySession.get(parsed.header.session_id);
    if (existing !== undefined && existing !== parsed.sha) {
      fail('conflicting capture variants');
    }
    shaBySession.set(parsed.header.session_id, parsed.sha);
    bySha.set(parsed.sha, parsed);
  }

  const shas = [...bySha.keys()].sort();
  const captures = shas.map((sha) => toCapture(bySha.get(sha)!));
  const sources = shas.map((sha) => ({ sha256: sha, capture: toModelCapture(bySha.get(sha)!) }));

  const runs = INACTIVITY.map((minutes) => toRun(reconstruct(sources, minutes), shas, minutes));

  return { captures, runs };
}
